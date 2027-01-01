import { htmlToMarkdown, normalizePath, Notice, Plugin, requestUrl, TFile, TFolder } from 'obsidian';
import { FreshRSSClient, FreshRSSError, LabelError, labelStream, shortId, STARRED } from './core/api';
import { isStillOurs, mergeItems, parseList, ownsNote, syncItems, type SyncedRecord, type VaultPort } from './core/sync';
import { hashText } from './core/text';
import { picturePort } from './picture-port';
import type { HttpFn } from './core/types';
import { DEFAULT_SETTINGS, FreshRSSSettingTab, type PluginSettings } from './settings';

export default class FreshRSSSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	private running = false;
	private unloaded = false;
	private atStart: Record<string, SyncedRecord> = {}; // the records when the running sync started
	private autoSyncTimer: number | null = null;
	private later = 0; // a background sync put off while settings are typed
	private insist = { path: '', at: 0 }; // "Discard my edits" was refused for this note; a second time in a row means the user is sure
	settingsTyped = 0; // when a setting was last changed in the settings tab
	private lastQuietError = ''; // background syncs show the same error once, not every interval

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new FreshRSSSettingTab(this.app, this));
		this.addCommand({ id: 'sync', name: 'Sync articles', callback: () => this.sync() });
		this.addRibbonIcon('rss', 'Sync FreshRSS articles', () => this.sync());
		this.addCommand({ id: 'unstar-current', name: 'Unstar this article in FreshRSS', checkCallback: (checking) => this.itemCommand(checking, [], [STARRED], 'unstarred') });
		this.addCommand({ id: 'mark-read-current', name: 'Mark this article as read in FreshRSS', checkCallback: (checking) => this.itemCommand(checking, ['user/-/state/com.google/read'], [], 'marked as read') });
		this.addCommand({ id: 'discard-edits-current', name: 'Discard my edits and update this note from FreshRSS', checkCallback: (checking) => {
			const id = this.activeItemId();
			const f = this.app.workspace.getActiveFile();
			if (!id || !f || !this.settings.serverUrl || this.running) return false;
			if (!checking) void this.sync(false, { id, path: f.path });
			return true;
		} });
		if (this.settings.syncOnStartup) {
			this.app.workspace.onLayoutReady(() => { void this.sync(true); });
		}
		// Keep track of notes the user moves, renames or deletes, so a sync never recreates them at the old path.
		// Folders too: a moved folder moves the paths of all synced notes inside it.
		this.registerEvent(this.app.vault.on('rename', (f, oldPath) => {
			let changed = false;
			for (const r of Object.values(this.settings.synced)) {
				if (r.path === oldPath) { r.path = f.path; changed = true; }
				else if (r.path.startsWith(oldPath + '/')) { r.path = f.path + r.path.slice(oldPath.length); changed = true; }
				if (r.was === oldPath || r.was?.startsWith(oldPath + '/')) { r.was = f.path + r.was.slice(oldPath.length); changed = true; }
			}
			if (changed) void this.saveSettings();
		}));
		this.registerEvent(this.app.vault.on('delete', (f) => {
			let changed = false;
			for (const r of Object.values(this.settings.synced)) {
				if (r.path && (r.path === f.path || r.path.startsWith(f.path + '/'))) { r.path = ''; changed = true; }
			}
			if (changed) void this.saveSettings();
		}));
		this.scheduleAutoSync();
	}

	onunload() {
		if (this.running) void this.saveSettings(); // the records so far
		window.clearTimeout(this.later);
		this.unloaded = true; // a running sync stops at the next link and no longer saves over newer settings
	}

	/** data.json was changed from outside, usually by a sync tool: take over the settings and records of the other device. */
	async onExternalSettingsChange() {
		const data = (await this.loadData()) as Partial<PluginSettings> | null;
		if (!data) return;
		const { synced, ...rest } = data;
		Object.assign(this.settings, rest);
		const mine = this.settings.synced; // same object on purpose: a running sync and the settings tab hold on to it
		if (!this.running) for (const k of Object.keys(mine)) delete mine[k];
		// During a sync, keep only the records this sync has written itself.
		for (const [k, v] of Object.entries(synced ?? {})) if (!this.running || mine[k] === this.atStart[k]) mine[k] = v;
		this.scheduleAutoSync();
	}

	/** "Check everything again": deleted notes are created again, untouched notes are refreshed, edited ones stay as they are. */
	async startOver() {
		const synced = this.settings.synced;
		for (const [k, r] of Object.entries(synced)) {
			if (!r.path || !(this.app.vault.getAbstractFileByPath(r.path) instanceof TFile)) delete synced[k];
			else synced[k] = { ...r, signature: '', kept: undefined };
		}
		await this.saveSettings();
	}

	/** (Re)start the periodic background sync; 0 minutes = off. */
	scheduleAutoSync() {
		if (this.autoSyncTimer !== null) window.clearInterval(this.autoSyncTimer);
		this.autoSyncTimer = null;
		const min = this.settings.autoSyncMinutes;
		if (!(min > 0)) window.clearTimeout(this.later);
		if (min > 0) {
			this.autoSyncTimer = window.setInterval(() => { if (!this.running) void this.sync(true); }, Math.min(min, 30_000) * 60_000); // longer timers overflow
			this.registerInterval(this.autoSyncTimer);
		}
	}

	async loadSettings() {
		const data = (await this.loadData()) as Partial<PluginSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
		this.settings.synced ??= {};
		// Versions before 0.4.0 did not notice moves, so a later note could get the same path: the path is the newest record's.
		const last = new Map(Object.entries(this.settings.synced).map(([k, r]) => [r.path, k]));
		for (const [k, r] of Object.entries(this.settings.synced)) if (r.path && last.get(r.path) !== k) r.path = '';
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	private http: HttpFn = async (req) => {
		let timer = 0;
		const timeout = new Promise<never>((_, reject) => {
			timer = window.setTimeout(() => reject(new FreshRSSError('The server did not answer in time.')), 120_000);
		});
		const res = await Promise.race([
			requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, contentType: req.contentType, throw: false })
				.catch((e: unknown) => { throw new FreshRSSError(`Could not reach the server (${(e as Error).message}).`); }),
			timeout,
		]).finally(() => window.clearTimeout(timer));
		return { status: res.status, text: res.text };
	};

	private client(): FreshRSSClient {
		const s = this.settings;
		return new FreshRSSClient(this.http, { serverUrl: s.serverUrl, username: s.username, apiPassword: s.apiPassword }, s.auth,
			async (a) => { this.settings.auth = a; if (!this.unloaded) await this.saveSettings(); });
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
		let index: Map<string, TFile[]> | null = null; // built once per sync
		const file = (p: string) => {
			const f = vault.getAbstractFileByPath(normalizePath(p));
			if (!(f instanceof TFile)) throw new Error(`"${p}" is not a note`);
			return f;
		};
		return {
			ensureFolder: async (p) => {
				const path = normalizePath(p || '/');
				if (path === '/' || vault.getAbstractFileByPath(path)) return path === '/' ? '' : path;
				let cur = '';
				for (const seg of path.split('/')) {
					const next = cur ? `${cur}/${seg}` : seg;
					if (vault.getAbstractFileByPath(next)) { cur = next; continue; }
					// On macOS and Windows "Links" and "links" are the same folder: use the one that is there.
					const parent = cur ? vault.getAbstractFileByPath(cur) : vault.getRoot();
					const twin = parent instanceof TFolder && (await vault.adapter.exists(next))
						? parent.children.find((c) => c instanceof TFolder && c.name.toLowerCase() === seg.toLowerCase()) : undefined;
					if (twin) { cur = twin.path; continue; }
					await vault.createFolder(next);
					cur = next;
				}
				return cur;
			},
			isNote: (p) => vault.getAbstractFileByPath(normalizePath(p)) instanceof TFile,
			// The second check finds names that differ only in case on macOS and Windows.
			exists: async (p) => !!vault.getAbstractFileByPath(normalizePath(p)) || vault.adapter.exists(normalizePath(p)),
			findNote: async (id, urls) => {
				if (!index) {
					index = new Map();
					for (const f of vault.getMarkdownFiles()) {
						const v: unknown = this.app.metadataCache.getFileCache(f)?.frontmatter?.freshrss_id;
						if (v === undefined || v === null) continue;
						// Without quotes, an id like 0006629750e47303 is read as a number and damaged: look at the text itself.
						const id = typeof v === 'string' ? v : /^freshrss_id:[ \t]*(\S+)/m.exec(await vault.cachedRead(f))?.[1] ?? '';
						index.set(id, [...(index.get(id) ?? []), f]);
					}
				}
				for (const f of index.get(id) ?? []) if (ownsNote(await vault.cachedRead(f), id, urls)) return f.path;
				return null;
			},
			read: async (p) => {
				const f = vault.getAbstractFileByPath(normalizePath(p));
				return f instanceof TFile ? vault.read(f) : '';
			},
			create: async (p, text) => { await vault.create(normalizePath(p), text); },
			replace: async (p, text, expectedHash) => {
				let ok = false;
				await vault.process(file(p), (cur) => { ok = hashText(cur) === expectedHash; return ok ? text : cur; });
				return ok;
			},
		};
	}

	/** The user's template; '' = built-in. A missing or empty file stops the sync: rewriting every note with another template would be worse. */
	private async noteTemplate(): Promise<string> {
		const p = this.settings.noteTemplateFile;
		if (!p) return '';
		const f = this.app.vault.getAbstractFileByPath(normalizePath(p.endsWith('.md') ? p : p + '.md'));
		const text = f instanceof TFile ? await this.app.vault.read(f) : '';
		if (!text.trim()) throw new FreshRSSError(`template note "${p}" is missing or empty, so nothing was synced. Correct the path in the settings, or clear it to use the built-in template.`);
		return text;
	}

	/** Full item id of the active note: from synced records (front matter only holds the short id). */
	private activeItemId(): string | null {
		const f = this.app.workspace.getActiveFile();
		if (!f) return null;
		const fm: unknown = this.app.metadataCache.getFileCache(f)?.frontmatter?.freshrss_id;
		// Without quotes the id is read as a number and may be damaged, so then only the records count.
		const short = typeof fm === 'string' ? fm : Object.entries(this.settings.synced).find(([, r]) => r.path === f.path)?.[0] ?? '';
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
		if (this.unloaded || Date.now() - this.lastCheckpoint < 30000) return;
		this.lastCheckpoint = Date.now();
		await this.saveSettings();
	}

	async sync(quiet = false, discard?: { id: string; path: string }) {
		if (this.running) { if (!quiet) new Notice('FreshRSS: a sync is already running.'); return; }
		// Not while settings are being typed: a half-typed address must not get the password, and a half-typed folder no notes.
		if (this.unloaded) return;
		const wait = quiet ? this.settingsTyped + 60_000 - Date.now() : 0;
		if (wait > 0) { window.clearTimeout(this.later); this.later = window.setTimeout(() => { void this.sync(true); }, wait); return; }
		const s = this.settings;
		const streams = [...(s.syncStarred ? [STARRED] : []), ...parseList(s.labels).map(labelStream)];
		if (!streams.length && !discard) { if (!quiet) new Notice('FreshRSS: nothing to sync. Turn on starred articles or enter labels in the settings.'); return; }
		this.running = true;
		this.lastCheckpoint = Date.now();
		this.atStart = { ...s.synced };
		const notice = quiet ? null : new Notice('FreshRSS: syncing…', 0);
		try {
			const client = this.client();
			const noteTemplate = await this.noteTemplate();
			const sinceSec = s.sinceDays > 0 ? Math.floor(Date.now() / 1000) - s.sinceDays * 86400 : undefined;
			const lists = [], labelErrors: string[] = [];
			if (discard) lists.push([await client.getItem(discard.id)]);
			else for (const st of streams) {
				try { lists.push(await client.streamItems(st, { sinceSec, onPage: (n) => notice?.setMessage(`FreshRSS: fetched ${n} articles…`) })); } catch (e) {
					if (!(e instanceof LabelError)) throw e;
					labelErrors.push(e.message); // go on with the other lists
				}
			}
			const port = this.vaultPort();
			const r = await syncItems(mergeItems(lists), {
				folder: s.folder, updateMode: s.updateMode, fileNameTemplate: s.fileNameTemplate, noteTemplate, tagPrefix: s.tagPrefix, savePictures: s.savePictures,
			}, s.synced, port, htmlToMarkdown, () => this.checkpoint(), () => this.unloaded, discard?.path, !!discard && this.insist.path === discard.path && Date.now() - this.insist.at < 60_000, s.savePictures ? picturePort(this.app) : undefined, s.serverUrl);
			if (discard) this.insist = { path: r.errors.some((e) => e.includes('run the command again')) ? discard.path : '', at: Date.now() };
			if (this.unloaded) { notice?.hide(); return; }
			await this.saveSettings(); // before unstarring: the records are then the only trace of which articles have a note
			let unstarred = 0;
			if (s.syncStarred && s.unstarAfterSync && !discard) {
				for (const it of lists[0] ?? []) {
					if (this.unloaded) break;
					const key = shortId(it.id), rec = s.synced[key];
					if (!rec?.path || !port.isNote(rec.path) || r.failed.includes(key)) continue; // failed items, and stars on deleted notes, stay
					if (!isStillOurs(await port.read(rec.path), rec, noteTemplate, key)) continue;
					try { await client.editTag(it.id, [], [STARRED]); unstarred++; } catch (e) { r.errors.push(`unstar ${it.title ?? it.id}: ${(e as Error).message}`); }
				}
			}
			r.errors.push(...labelErrors);
			const msg = `FreshRSS: ${r.created} new, ${r.updated} updated, ${r.skipped} unchanged` + (unstarred ? `, ${unstarred} unstarred` : '') + (r.kept ? `, ${r.kept} changed in FreshRSS but left alone because the note has (or may have) your edits` : '') + (r.pictures ? `, ${r.pictures} pictures saved` : '') + (r.picturesFailed ? `, ${r.picturesFailed} pictures not available` : '') + (r.errors.length ? `, ${r.errors.length} failed (see console)` : '.') + (labelErrors[0] ? ` ${labelErrors[0]}` : '');
			r.errors.forEach((e) => console.error('[freshrss-sync]', e));
			notice?.hide();
			if (!quiet || r.created || r.updated || r.kept || (r.errors.length && r.errors.join('\n') !== this.lastQuietError)) new Notice(discard && r.errors[0] ? `FreshRSS: ${r.errors[0]}` : msg, 8000);
			this.lastQuietError = r.errors.join('\n');
		} catch (e) {
			notice?.hide();
			const m = e instanceof FreshRSSError ? e.message : 'unexpected error, see console';
			console.error('[freshrss-sync]', e);
			if (!quiet || m !== this.lastQuietError) new Notice('FreshRSS: ' + m, 10000);
			if (quiet) this.lastQuietError = m;
		} finally {
			if (!this.unloaded) await this.saveSettings(); // also after errors: keeps the records of notes already written
			this.running = false;
		}
	}
}
