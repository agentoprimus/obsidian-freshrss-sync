import { App, PluginSettingTab, Setting } from 'obsidian';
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
	fileNameTemplate: string;
	noteTemplateFile: string;
	tagPrefix: string;
	syncOnStartup: boolean;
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
	fileNameTemplate: DEFAULT_FILENAME_TEMPLATE,
	noteTemplateFile: '',
	tagPrefix: '',
	syncOnStartup: false,
	auth: null,
	synced: {},
};

export class FreshRSSSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: FreshRSSSyncPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const s = this.plugin.settings;
		const save = async () => this.plugin.saveSettings();
		containerEl.empty();

		new Setting(containerEl).setName('Connection').setHeading();
		containerEl.createEl('p', {
			text: 'In FreshRSS, allow API access (Settings > Authentication) and set an API password (Settings > Profile). ' +
				'The API password is stored in this plugin\'s data file in your vault. The plugin only talks to the server you enter.',
			cls: 'setting-item-description',
		});
		new Setting(containerEl).setName('Server URL').setDesc('The address you open FreshRSS at, e.g. https://rss.example.com or https://example.com/FreshRSS/p.')
			.addText((t) => t.setPlaceholder('https://rss.example.com').setValue(s.serverUrl).onChange(async (v) => {
				s.serverUrl = normalizeServerUrl(v).replace(/\/api\/greader\.php$/i, '').replace(/\/i$/i, ''); s.auth = null; await save();
			}));
		new Setting(containerEl).setName('Username').addText((t) => t.setValue(s.username).onChange(async (v) => { s.username = v.trim(); s.auth = null; await save(); }));
		new Setting(containerEl).setName('API password').setDesc('Not your login password: the separate API password from your FreshRSS profile.')
			.addText((t) => { t.inputEl.type = 'password'; t.setValue(s.apiPassword).onChange(async (v) => { s.apiPassword = v; s.auth = null; await save(); }); });
		new Setting(containerEl).setName('Test connection').setDesc('Also lists your labels.')
			.addButton((b) => b.setButtonText('Test').onClick(() => this.plugin.testConnection()));

		new Setting(containerEl).setName('What to sync').setHeading();
		new Setting(containerEl).setName('Starred articles').addToggle((t) => t.setValue(s.syncStarred).onChange(async (v) => { s.syncStarred = v; await save(); }));
		new Setting(containerEl).setName('Unstar after syncing').setDesc('Removes the star in FreshRSS once the article has a note, so starring becomes a one-tap "send to Obsidian".')
			.addToggle((t) => t.setValue(s.unstarAfterSync).onChange(async (v) => { s.unstarAfterSync = v; await save(); }));
		new Setting(containerEl).setName('Articles with these labels').setDesc('Comma-separated FreshRSS labels (or folder names). Example: a label "Obsidian" you add to articles you want as notes. Case-sensitive.')
			.addText((t) => t.setPlaceholder('Obsidian, Research').setValue(s.labels).onChange(async (v) => { s.labels = v; await save(); }));
		new Setting(containerEl).setName('Only articles from the last N days').setDesc('0 = no limit.')
			.addText((t) => t.setValue(String(s.sinceDays)).onChange(async (v) => { s.sinceDays = Math.max(0, parseInt(v) || 0); await save(); }));
		new Setting(containerEl).setName('Folder').setDesc('Created if missing. Can use variables, e.g. FreshRSS/{{feed_title}} or FreshRSS/{{published_year}}.')
			.addText((t) => t.setValue(s.folder).onChange(async (v) => { s.folder = v.trim(); await save(); }));
		new Setting(containerEl).setName('When an article changes in FreshRSS')
			.setDesc('"Keep my note" never overwrites a note once created (your edits are safe). "Update the note" rewrites it when the article or its labels change.')
			.addDropdown((d) => d.addOptions({ 'create-once': 'Keep my note', update: 'Update the note' })
				.setValue(s.updateMode).onChange(async (v) => { s.updateMode = v as UpdateMode; await save(); }));
		new Setting(containerEl).setName('Sync when Obsidian starts').addToggle((t) => t.setValue(s.syncOnStartup).onChange(async (v) => { s.syncOnStartup = v; await save(); }));

		new Setting(containerEl).setName('Notes').setHeading();
		new Setting(containerEl).setName('File name template').setDesc('Variables like {{title}}, {{published_date}}, {{feed_title}}, {{id}}. Unsafe characters are removed.')
			.addText((t) => t.setValue(s.fileNameTemplate).onChange(async (v) => { s.fileNameTemplate = v || DEFAULT_FILENAME_TEMPLATE; await save(); }));
		new Setting(containerEl).setName('Note template file').setDesc('Optional: path to a note in your vault used as the template. Leave empty for the built-in template.')
			.addText((t) => t.setPlaceholder('Templates/FreshRSS.md').setValue(s.noteTemplateFile).onChange(async (v) => { s.noteTemplateFile = v.trim(); await save(); }));
		new Setting(containerEl).setName('Tag prefix').setDesc('Optional, e.g. "rss/" turns label "news" into #rss/news.')
			.addText((t) => t.setValue(s.tagPrefix).onChange(async (v) => { s.tagPrefix = v.trim(); await save(); }));
		const details = containerEl.createEl('details');
		details.createEl('summary', { text: 'Template variables and the built-in template' });
		details.createEl('p', { text: 'Variables: title, title_yaml, url, url_yaml, domain, feed_title, feed_title_yaml, feed_url, author, author_yaml, labels, labels_yaml, tags, tags_yaml, first_label, is_starred, published_date, published_year, published_month, crawled_date, content, content_html, id, item_id, synced_date. Use the *_yaml variants inside front matter.' });
		details.createEl('pre', { text: DEFAULT_NOTE_TEMPLATE });

		new Setting(containerEl).setName('Maintenance').setHeading();
		new Setting(containerEl).setName('Forget synced articles')
			.setDesc(`The plugin remembers ${Object.keys(s.synced).length} synced articles. Forgetting them makes the next sync treat every article as new (existing notes with the same name get an id suffix instead of being overwritten).`)
			.addButton((b) => b.setButtonText('Forget').setWarning().onClick(async () => { s.synced = {}; await save(); this.display(); }));
	}
}
