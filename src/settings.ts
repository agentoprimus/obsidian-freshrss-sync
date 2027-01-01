import { App, PluginSettingTab, Setting, SettingDefinitionItem, requireApiVersion } from 'obsidian';
import type FreshRSSSyncPlugin from './main';
import type { SyncedRecord, UpdateMode } from './core/sync';
import { DEFAULT_FILENAME_TEMPLATE, DEFAULT_NOTE_TEMPLATE } from './core/note';
import { normalizeServerUrl } from './core/text';

export interface PluginSettings {
	serverUrl: string;
	username: string;
	apiPassword: string;
	syncStarred: boolean;
	unstarAfterSync: boolean;
	labels: string; // comma-separated FreshRSS labels/folders to sync
	sinceDays: number;
	folder: string;
	updateMode: UpdateMode;
	savePictures: boolean;
	fileNameTemplate: string;
	noteTemplateFile: string;
	tagPrefix: string;
	syncOnStartup: boolean;
	autoSyncMinutes: number; // 0 = off
	auth: string | null;
	synced: Record<string, SyncedRecord>;
}

export const DEFAULT_SETTINGS: PluginSettings = {
	serverUrl: '',
	username: '',
	apiPassword: '',
	syncStarred: true,
	unstarAfterSync: false,
	labels: '',
	sinceDays: 0,
	folder: 'FreshRSS',
	updateMode: 'create-once',
	savePictures: false,
	fileNameTemplate: DEFAULT_FILENAME_TEMPLATE,
	noteTemplateFile: '',
	tagPrefix: '',
	syncOnStartup: false,
	autoSyncMinutes: 0,
	auth: null,
	synced: {},
};

// render may return the Setting (chainable); its return value is ignored.
type Row = { name: string; desc?: string; render: (setting: Setting) => unknown };
type Section = { heading: string; rows: Row[] };

export class FreshRSSSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: FreshRSSSyncPlugin) {
		super(app, plugin);
	}

	/** One definition of every setting, used by both the settings search API (Obsidian 1.13+) and display() (older versions). */
	private sections(): Section[] {
		const s = this.plugin.settings;
		const save = async () => { this.plugin.settingsTyped = Date.now(); await this.plugin.saveSettings(); };
		const forgetDesc = () => `The plugin remembers ${Object.keys(s.synced).length} synced articles. After this, the next sync checks every article again: notes you deleted are created again, and notes you edited stay as they are.`;
		return [
			{ heading: 'Connection', rows: [
				{ name: 'API access', desc: 'In FreshRSS, allow API access (Settings > Authentication) and set an API password (Settings > Profile). ' +
					'The API password is stored in this plugin\'s data file in your vault. The plugin only talks to the server you enter (with "Save pictures in the vault", also to the websites the pictures are on).', render: () => {} },
				{ name: 'Server URL', desc: 'The address you open FreshRSS at, e.g. https://rss.example.com or https://example.com/FreshRSS/p.', render: (st) => st
					.addText((t) => t.setPlaceholder('https://rss.example.com').setValue(s.serverUrl).onChange(async (v) => {
						s.serverUrl = normalizeServerUrl(v).replace(/\/api\/greader\.php$/i, '').replace(/\/i$/i, ''); s.auth = null; await save();
					})) },
				{ name: 'Username', render: (st) => st.addText((t) => t.setValue(s.username).onChange(async (v) => { s.username = v.trim(); s.auth = null; await save(); })) },
				{ name: 'API password', desc: 'Not your login password: the separate API password from your FreshRSS profile.', render: (st) => st
					.addText((t) => { t.inputEl.type = 'password'; t.setValue(s.apiPassword).onChange(async (v) => { s.apiPassword = v; s.auth = null; await save(); }); }) },
				{ name: 'Test connection', desc: 'Also lists your labels.', render: (st) => st
					.addButton((b) => b.setButtonText('Test').onClick(() => this.plugin.testConnection())) },
			] },
			{ heading: 'What to sync', rows: [
				{ name: 'Starred articles', render: (st) => st.addToggle((t) => t.setValue(s.syncStarred).onChange(async (v) => { s.syncStarred = v; await save(); })) },
				{ name: 'Unstar after syncing', desc: 'Removes the star in FreshRSS once the article has a note, so starring becomes a one-tap "send to Obsidian".', render: (st) => st
					.addToggle((t) => t.setValue(s.unstarAfterSync).onChange(async (v) => { s.unstarAfterSync = v; await save(); })) },
				{ name: 'Articles with these labels', desc: 'Comma-separated FreshRSS labels (or folder names). Example: a label "Obsidian" you add to articles you want as notes. Case-sensitive.', render: (st) => st
					.addText((t) => t.setPlaceholder('Obsidian, Research').setValue(s.labels).onChange(async (v) => { s.labels = v; await save(); })) },
				{ name: 'Only articles from the last N days', desc: '0 = no limit.', render: (st) => st
					.addText((t) => t.setValue(String(s.sinceDays)).onChange(async (v) => { s.sinceDays = Math.max(0, parseInt(v) || 0); await save(); })) },
				{ name: 'Folder', desc: 'Created if missing. Can use variables, e.g. FreshRSS/{{feed_title}} or FreshRSS/{{published_year}}.', render: (st) => st
					.addText((t) => t.setValue(s.folder).onChange(async (v) => { s.folder = v.trim(); await save(); })) },
				{ name: 'When an article changes in FreshRSS', desc: '"Keep my note" does not change a note after it is created. "Update the note" rewrites it when the article, its labels or your template change, and keeps what you wrote below it. If you edited anything else in the note, it is left alone. Notes you delete are not created again.', render: (st) => st
					.addDropdown((d) => d.addOptions({ 'create-once': 'Keep my note', update: 'Update the note' })
						.setValue(s.updateMode).onChange(async (v) => { s.updateMode = v as UpdateMode; await save(); })) },
				{ name: 'Save pictures in the vault', desc: 'Saves the pictures in new and updated notes as files, so they are there offline and after the website is gone. They go where Obsidian puts your attachments. The plugin loads them from the websites they are on. What cannot be loaded keeps its web address; if a site does not answer, the plugin tries again later.', render: (st) => st
					.addToggle((t) => t.setValue(s.savePictures).onChange(async (v) => { s.savePictures = v; await save(); })) },
				{ name: 'Sync when Obsidian starts', render: (st) => st.addToggle((t) => t.setValue(s.syncOnStartup).onChange(async (v) => { s.syncOnStartup = v; await save(); })) },
				{ name: 'Sync every N minutes', desc: 'Syncs in the background while Obsidian is open. 0 = off, minimum 5. A notice appears only when notes were added or changed.', render: (st) => st
					.addText((t) => t.setPlaceholder('0').setValue(String(s.autoSyncMinutes)).onChange(async (v) => {
						const n = Math.max(0, parseInt(v) || 0);
						s.autoSyncMinutes = n > 0 && n < 5 ? 5 : n;
						await save();
						this.plugin.scheduleAutoSync();
					})) },
			] },
			{ heading: 'Notes', rows: [
				{ name: 'File name template', desc: 'Variables like {{title}}, {{published_date}}, {{feed_title}}, {{id}}. Unsafe characters are removed.', render: (st) => st
					.addText((t) => t.setValue(s.fileNameTemplate).onChange(async (v) => { s.fileNameTemplate = v || DEFAULT_FILENAME_TEMPLATE; await save(); })) },
				{ name: 'Note template file', desc: 'Optional: path to a note in your vault used as the template. Leave empty for the built-in template. Keep freshrss_id: "{{id}}" (with the quotes) in its front matter, so the plugin can find notes you move.', render: (st) => st
					.addText((t) => t.setPlaceholder('Templates/FreshRSS.md').setValue(s.noteTemplateFile).onChange(async (v) => { s.noteTemplateFile = v.trim(); await save(); })) },
				{ name: 'Tag prefix', desc: 'Optional, e.g. "rss/" turns label "news" into #rss/news.', render: (st) => st
					.addText((t) => t.setValue(s.tagPrefix).onChange(async (v) => { s.tagPrefix = v.trim(); await save(); })) },
				{ name: 'Template variables', desc: 'Variables you can use in the note template, and the built-in template.', render: (st) => {
					const details = st.descEl.createEl('details');
					details.createEl('summary', { text: 'Show' });
					details.createEl('p', { text: 'Variables: title, title_yaml, url, url_yaml, domain, feed_title, feed_title_yaml, feed_url, author, author_yaml, labels, labels_yaml, tags, tags_yaml, first_label, is_starred, published_date, published_year, published_month, crawled_date, content, content_html, id, item_id, synced_date. Use the *_yaml variants inside front matter.' });
					details.createEl('pre', { text: DEFAULT_NOTE_TEMPLATE });
				} },
			] },
			{ heading: 'Maintenance', rows: [
				{ name: 'Check everything again', desc: forgetDesc(), render: (st) => st
					.addButton((b) => {
						b.setButtonText('Start over');
						if (requireApiVersion('1.13.0')) b.setDestructive(); else b.setWarning();
						b.onClick(async () => { await this.plugin.startOver(); st.setDesc(forgetDesc()); });
					}) },
			] },
		];
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return this.sections().map((sec) => ({
			type: 'group' as const,
			heading: sec.heading,
			items: sec.rows.map((r) => ({ name: r.name, desc: r.desc, render: (st: Setting) => { r.render(st); } })),
		}));
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		for (const sec of this.sections()) {
			new Setting(containerEl).setName(sec.heading).setHeading();
			for (const r of sec.rows) {
				const st = new Setting(containerEl).setName(r.name);
				if (r.desc) st.setDesc(r.desc);
				r.render(st);
			}
		}
	}
}
