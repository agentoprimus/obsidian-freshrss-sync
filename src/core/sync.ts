// Sync engine, independent of Obsidian: decides which items become/update notes.
import type { GReaderItem } from './types';
import { shortId } from './api';
import { itemFingerprint, itemVariables, noteFileName, noteText, type HtmlToMarkdown } from './note';
import { renderTemplate, sanitizeFileName } from './text';

export type UpdateMode = 'create-once' | 'update';

export interface SyncSettings {
	folder: string; // may contain variables, e.g. "RSS/{{feed_title}}"
	updateMode: UpdateMode;
	fileNameTemplate: string;
	noteTemplate: string;
	tagPrefix: string;
}

/** What the plugin remembers per synced item (kept in plugin data). */
export interface SyncedRecord {
	path: string;
	fp: string; // fingerprint of the item when the note was last written
}

export interface VaultPort {
	ensureFolder(path: string): Promise<void>;
	exists(path: string): Promise<boolean>;
	write(path: string, text: string): Promise<void>; // create or overwrite
	read?(path: string): Promise<string>; // to recognise a note this plugin wrote earlier
}

export interface SyncResult {
	created: number;
	updated: number;
	skipped: number;
	errors: string[];
}

/** Parse a comma-separated list from settings (labels keep their case: FreshRSS labels are case-sensitive). */
export function parseList(s: string): string[] {
	return s.split(',').map((t) => t.trim()).filter(Boolean);
}

/** Merge items from several streams (starred + labels), dropping duplicates by id, newest first. */
export function mergeItems(lists: GReaderItem[][]): GReaderItem[] {
	const seen = new Map<string, GReaderItem>();
	for (const list of lists) for (const it of list) if (!seen.has(it.id)) seen.set(it.id, it);
	return [...seen.values()].sort((a, b) => Number(b.crawlTimeMsec ?? 0) - Number(a.crawlTimeMsec ?? 0));
}

export function itemFolder(folderTemplate: string, vars: Record<string, string>): string {
	if (!folderTemplate.includes('{{')) return folderTemplate;
	return folderTemplate.split('/')
		.map((seg) => (seg.includes('{{') ? renderTemplate(seg, vars).trim() : seg))
		.filter((seg) => seg !== '')
		.map((seg) => sanitizeFileName(seg, 80))
		.join('/');
}

function joinPath(folder: string, name: string): string {
	const f = folder.replace(/^\/+|\/+$/g, '');
	return f ? `${f}/${name}` : name;
}

/** True if the note's front matter says it belongs to this article (the default template writes freshrss_id). */
export function ownsNote(text: string, id: string): boolean {
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
	const m = /^freshrss_id:[ \t]*["']?([^"'\s]+)["']?[ \t]*$/m.exec(fm);
	return m?.[1] === id;
}

const CHECKPOINT_EVERY = 25;

export async function syncItems(
	items: GReaderItem[],
	settings: SyncSettings,
	synced: Record<string, SyncedRecord>,
	vault: VaultPort,
	htmlToMd: HtmlToMarkdown,
	onCheckpoint?: () => Promise<void> // called every 25 changes, so an interrupted sync keeps its records
): Promise<SyncResult> {
	const r: SyncResult = { created: 0, updated: 0, skipped: 0, errors: [] };
	const templated = settings.folder.includes('{{');
	if (!templated) await vault.ensureFolder(settings.folder);
	let changed = 0;
	for (const it of items) {
		try {
			const key = shortId(it.id);
			let prev = synced[key];
			const fp = itemFingerprint(it);
			if (prev && (settings.updateMode === 'create-once' || prev.fp === fp)) {
				r.skipped++; // keeps the user's edits; a deleted note is not recreated
				continue;
			}
			const vars = itemVariables(it, htmlToMd, settings.tagPrefix); // converts the HTML: only for notes we may write
			const folder = templated ? itemFolder(settings.folder, vars) : settings.folder;
			if (templated && !prev) await vault.ensureFolder(folder);
			let path = prev?.path ?? '';
			if (!prev) {
				// Never overwrite a file we don't know. Adopt it if it is our note for this article (after an interrupted
				// sync or "Forget"), otherwise pick a free name (another article with the same title).
				const want = joinPath(folder, noteFileName(vars, settings.fileNameTemplate));
				path = want;
				for (let n = 1; await vault.exists(path); n++) {
					if (vault.read && ownsNote(await vault.read(path), key)) {
						prev = { path, fp: '' };
						break;
					}
					path = want.replace(/\.md$/, n === 1 ? ` (${key}).md` : ` (${key}-${n}).md`);
				}
				if (prev && settings.updateMode === 'create-once') {
					synced[key] = { path, fp };
					r.skipped++;
					if (onCheckpoint && ++changed % CHECKPOINT_EVERY === 0) await onCheckpoint();
					continue;
				}
			}
			await vault.write(path, noteText(vars, settings.noteTemplate));
			synced[key] = { path, fp };
			if (prev) r.updated++; else r.created++;
			if (onCheckpoint && ++changed % CHECKPOINT_EVERY === 0) await onCheckpoint();
		} catch (err) {
			r.errors.push(`${it.title ?? it.id}: ${(err as Error).message}`);
		}
	}
	return r;
}
