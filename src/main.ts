import { htmlToMarkdown, normalizePath, Notice, Plugin, requestUrl, TFile } from 'obsidian';
import { FreshRSSClient, FreshRSSError, labelStream, shortId, STARRED } from './core/api';
import { mergeItems, parseList, syncItems, type VaultPort } from './core/sync';
import type { HttpFn } from './core/types';
import { openDuplicateFinder } from './dupes-modal';
import { DEFAULT_SETTINGS, FreshRSSSettingTab, type PluginSettings } from './settings';

export default class FreshRSSSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	private running = false;
	private autoSyncTimer: number | null = null;
	private lastQuietError = ''; // background syncs show the same error once, not every interval

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new FreshRSSSettingTab(this.app, this));
		this.addCommand({ id: 'sync', name: 'Sync articles', callback: () => this.sync() });
		this.addCommand({ id: 'find-duplicates', name: 'Find duplicate notes', callback: () => openDuplicateFinder(this.app, this.settings.synced) });
		this.addRibbonIcon('rss', 'Sync FreshRSS articles', () => this.sync());
		this.addCommand({ id: 'unstar-current', name: 'Unstar this article in FreshRSS', checkCallback: (checking) => this.itemCommand(checking, [], [STARRED], 'unstarred') });
		this.addCommand({ id: 'mark-read-current', name: 'Mark this article as read in FreshRSS', checkCallback: (checking) => this.itemCommand(checking, ['user/-/state/com.google/read'], [], 'marked as read') });
		if (this.settings.syncOnStartup) {
			this.app.workspace.onLayoutReady(() => { void this.sync(true); });
		}
		this.scheduleAutoSync();
	}

	/** (Re)start the periodic background sync; 0 minutes = off. */
	scheduleAutoSync() {
		if (this.autoSyncTimer !== null) window.clearInterval(this.autoSyncTimer);
		this.autoSyncTimer = null;
		const min = this.settings.autoSyncMinutes;
		if (min > 0) {
			this.autoSyncTimer = window.setInterval(() => { if (!this.running) void this.sync(true); }, min * 60_000);
			this.registerInterval(this.autoSyncTimer);
		}
	}

	async loadSettings() {
		const data = (await this.loadData()) as Partial<PluginSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
		this.settings.synced ??= {};
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	private http: HttpFn = async (req) => {
		const res = await requestUrl({
			url: req.url, method: req.method, headers: req.headers, body: req.body, contentType: req.contentType, throw: false,
		});
		return { status: res.status, text: res.text };
	};

	private client(): FreshRSSClient {
		const s = this.settings;
		return new FreshRSSClient(this.http, { serverUrl: s.serverUrl, username: s.username, apiPassword: s.apiPassword }, s.auth,
			async (a) => { this.settings.auth = a; await this.saveSettings(); });
	}

	async testConnection() {
		try {
			const c = this.client();
			await c.login();
			const labels = await c.listLabels();
			const names = labels.map((l) => l.id).filter((l) => l !== 'Uncategorized');
			new Notice('FreshRSS: connected.' + (names.length ? ` Labels and folders: ${names.join(', ')}` : ''), 10000);
		} catch (e) {
			new Notice('FreshRSS: ' + (e as Error).message, 10000);
		}
	}

	private vaultPort(): VaultPort {
		const vault = this.app.vault;
		return {
			ensureFolder: async (p) => {
				const path = normalizePath(p || '/');
				if (path === '/' || vault.getAbstractFileByPath(path)) return;
				let cur = '';
				for (const seg of path.split('/')) {
					cur = cur ? `${cur}/${seg}` : seg;
					if (!vault.getAbstractFileByPath(cur)) await vault.createFolder(cur);
				}
			},
			exists: async (p) => !!vault.getAbstractFileByPath(normalizePath(p)),
			read: async (p) => {
				const f = vault.getAbstractFileByPath(normalizePath(p));
				return f instanceof TFile ? vault.cachedRead(f) : '';
			},
			write: async (p, text) => {
				const path = normalizePath(p);
				const f = vault.getAbstractFileByPath(path);
				if (f instanceof TFile) await vault.process(f, () => text);
				else await vault.create(path, text);
			},
		};
	}

	private async noteTemplate(): Promise<string> {
		const p = this.settings.noteTemplateFile;
		if (!p) return '';
		const f = this.app.vault.getAbstractFileByPath(normalizePath(p.endsWith('.md') ? p : p + '.md'));
		if (f instanceof TFile) return this.app.vault.read(f);
		new Notice(`FreshRSS: template file "${p}" not found, using the built-in template.`);
		return '';
	}

	/** Full item id of the active note: from synced records (front matter only holds the short id). */
	private activeItemId(): string | null {
		const f = this.app.workspace.getActiveFile();
		if (!f) return null;
		const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
		let short = typeof fm?.freshrss_id === 'string' || typeof fm?.freshrss_id === 'number' ? String(fm.freshrss_id) : '';
		if (!short) short = Object.entries(this.settings.synced).find(([, r]) => r.path === f.path)?.[0] ?? '';
		return /^[0-9a-f]+$/i.test(short) ? `tag:google.com,2005:reader/item/${short.padStart(16, '0')}` : null;
	}

	private itemCommand(checking: boolean, add: string[], remove: string[], label: string): boolean {
		const id = this.activeItemId();
		if (!id) return false;
		if (!checking) {
			this.client().editTag(id, add, remove)
				.then(() => new Notice(`FreshRSS: article ${label}.`))
				.catch((e: unknown) => new Notice('FreshRSS: ' + (e as Error).message, 10000));
		}
		return true;
	}

	/** Save progress during a long sync, at most every 30 s: Obsidian empties data.json before rewriting it, so if the app is
	 * killed at that moment the settings are lost. Frequent saves would make that likely. */
	private lastCheckpoint = 0;
	private async checkpoint() {
		if (Date.now() - this.lastCheckpoint < 30000) return;
		this.lastCheckpoint = Date.now();
		await this.saveSettings();
	}

	async sync(quiet = false) {
		if (this.running) { if (!quiet) new Notice('FreshRSS: a sync is already running.'); return; }
		const s = this.settings;
		const streams = [...(s.syncStarred ? [STARRED] : []), ...parseList(s.labels).map(labelStream)];
		if (!streams.length) { if (!quiet) new Notice('FreshRSS: nothing to sync. Turn on starred articles or enter labels in the settings.'); return; }
		this.running = true;
		this.lastCheckpoint = Date.now();
		const notice = quiet ? null : new Notice('FreshRSS: syncing…', 0);
		try {
			const client = this.client();
			const sinceSec = s.sinceDays > 0 ? Math.floor(Date.now() / 1000) - s.sinceDays * 86400 : undefined;
			const lists = [];
			for (const st of streams) lists.push(await client.streamItems(st, { sinceSec, onPage: (n) => notice?.setMessage(`FreshRSS: fetched ${n} articles…`) }));
			const r = await syncItems(mergeItems(lists), {
				folder: s.folder, updateMode: s.updateMode, fileNameTemplate: s.fileNameTemplate,
				noteTemplate: await this.noteTemplate(), tagPrefix: s.tagPrefix,
			}, s.synced, this.vaultPort(), htmlToMarkdown, () => this.checkpoint());
			await this.saveSettings();
			let unstarred = 0;
			if (s.syncStarred && s.unstarAfterSync) {
				for (const it of lists[0] ?? []) {
					if (!s.synced[shortId(it.id)]) continue; // only once the note exists (failed items keep their star)
					try { await client.editTag(it.id, [], [STARRED]); unstarred++; } catch (e) { r.errors.push(`unstar ${it.title ?? it.id}: ${(e as Error).message}`); }
				}
			}
			const msg = `FreshRSS: ${r.created} new, ${r.updated} updated, ${r.skipped} unchanged` + (unstarred ? `, ${unstarred} unstarred` : '') + (r.errors.length ? `, ${r.errors.length} failed (see console)` : '.');
			r.errors.forEach((e) => console.error('[freshrss-sync]', e));
			notice?.hide();
			if (!quiet || r.created || r.updated || r.errors.length) new Notice(msg, 8000);
			this.lastQuietError = '';
		} catch (e) {
			notice?.hide();
			const m = e instanceof FreshRSSError ? e.message : 'unexpected error, see console';
			console.error('[freshrss-sync]', e);
			if (!quiet || m !== this.lastQuietError) new Notice('FreshRSS: ' + m, 10000);
			if (quiet) this.lastQuietError = m;
		} finally {
			this.running = false;
		}
	}
}
