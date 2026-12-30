// Sync engine, independent of Obsidian: decides which items become/update notes.
import type { GReaderItem } from './types';
import { shortId } from './api';
import { itemFingerprint, itemLabels, itemVariables, noteFileName, noteText, type HtmlToMarkdown } from './note';
import { hashText, renderTemplate, sameText, sanitizeFileName } from './text';

export type UpdateMode = 'create-once' | 'update';

export interface SyncSettings {
	folder: string; // may contain variables, e.g. "RSS/{{feed_title}}"
	updateMode: UpdateMode;
	fileNameTemplate: string;
	noteTemplate: string;
	tagPrefix: string;
}

/** What the plugin remembers per synced item (kept in plugin data). Fields marked optional are missing in records written before 0.4.0. */
export interface SyncedRecord {
	path: string; // '' after the user deleted the note: never recreated
	was?: string; // where the note was when a sync did not find it: it may still arrive from another device
	fp: string; // fingerprint of the item when the note was last written
	signature?: string; // fp + output settings: changes when either changes
	hash?: string; // hash of the text we last wrote; a different text on disk means the user edited the note
	kept?: string; // signature of the change we did not apply because the user edited the note
	text?: boolean; // the note has the article text
}

export interface VaultPort {
	ensureFolder(path: string): Promise<string>; // returns the folder's real path (its case can differ on macOS and Windows)
	exists(path: string): Promise<boolean>; // is the name taken? (on macOS and Windows also when only the case differs)
	isNote(path: string): boolean; // exactly this path is a file in the vault
	create(path: string, text: string): Promise<void>;
	/** Replace the text only if the current text still has this hash; false = it changed in the meantime. */
	replace(path: string, text: string, expectedHash: string): Promise<boolean>;
	read(path: string): Promise<string>;
	/** Path of a note anywhere in the vault with this freshrss_id. Its url must be one of urls, if it has one. */
	findNote?(id: string, urls: string[]): Promise<string | null>;
}

export interface SyncResult {
	created: number;
	updated: number;
	skipped: number;
	kept: number; // changed in FreshRSS, but the user edited the note
	errors: string[];
	failed: string[]; // short ids of the articles in errors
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

/** Short stable hash (djb2) of the settings that change a note's text. */
export function outputKey(s: Pick<SyncSettings, 'noteTemplate' | 'tagPrefix'>): string {
	const str = `${s.noteTemplate}\u0000${s.tagPrefix}`;
	let h = 5381;
	for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
	return h.toString(36);
}

/** Values the url property of this item's note can have. */
export function itemUrls(it: GReaderItem): string[] {
	return [...(it.canonical ?? []), ...(it.alternate ?? [])].map((l) => l.href).filter(Boolean);
}

/** Our note for this article? Looks only at the front matter. Ids are times in microseconds, so clashes are very unlikely. */
export function ownsNote(text: string, id: string, urls: string[], needUrl = false): boolean {
	if (!hasId(text, id)) return false;
	const u = /^url:[ \t]*(\S.*?)[ \t]*$/m.exec(frontMatter(text))?.[1];
	if (!needUrl) return true;
	if (u === undefined) return false;
	return urls.some((x) => u.replace(/^(["'])(.*)\1$/, '$2') === x || u === JSON.stringify(x));
}

const frontMatter = (text: string) => /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';

/** Does the note's front matter carry this article's id? */
export function hasId(text: string, id: string): boolean {
	return /^freshrss_id:[ \t]*["']?([^"'\s]+)["']?[ \t]*$/m.exec(frontMatter(text))?.[1] === String(id);
}

/** Do notes from this template carry the id? ('' = built-in: yes.) Without it, the recorded path is all we have to know a note by. */
const writesId = (template: string) => !template || /^freshrss_id:/m.test(frontMatter(template));

/** Is the file at the record's path still this article's note, and not another file that took its name? */
export function isStillOurs(text: string, rec: SyncedRecord, noteTemplate: string, id: string): boolean {
	return (!!rec.hash && hashText(text) === rec.hash) || hasId(text, id) || !writesId(noteTemplate);
}

const writesText = (template: string) => !template || /\{\{\s*content/.test(template);

/** Could replacing the note lose article text the server no longer has? Unknown for notes of older versions: then the user may insist. */
function textAtRisk(prev: SyncedRecord | undefined, noteTemplate: string, anyway: boolean): boolean {
	if (!writesText(noteTemplate)) return !!prev?.text && !anyway; // the text is from an earlier template
	return prev?.text ?? !anyway;
}
const INSIST = ' To replace it anyway, run the command again within a minute.';

/** A note that is gone gives up its path, so that the next file with that name is not taken for it. */
export function forgetLostPaths(synced: Record<string, SyncedRecord>, noteTemplate: string, isNote: (path: string) => boolean): void {
	if (writesId(noteTemplate)) for (const [k, r] of Object.entries(synced)) if (r.path && !isNote(r.path)) synced[k] = { ...r, path: '', was: r.path };
}

/** A note belongs to one article. `key` has just been found to own this one, so an older record that still points there is out of date. */
function claimer(synced: Record<string, SyncedRecord>): (path: string, key: string) => void {
	const owner = new Map(Object.entries(synced).filter(([, r]) => r.path).map(([k, r]) => [r.path, k]));
	return (path, key) => {
		const k = owner.get(path), r = k === undefined ? undefined : synced[k];
		if (k !== undefined && k !== key && r?.path === path) synced[k] = { ...r, path: '', was: undefined };
		owner.set(path, key);
	};
}

/** Back at its old place (it arrived late from another device)? Its text is what we wrote, or it carries this article's id. */
async function backAgain(prev: SyncedRecord, vault: VaultPort, ours: (text: string) => boolean): Promise<string | null> {
	if (!prev.was || !vault.isNote(prev.was)) return null;
	const text = await vault.read(prev.was);
	return ours(text) || (!!prev.hash && hashText(text) === prev.hash) ? prev.was : null;
}

const CHECKPOINT_EVERY = 25;
const MARK = '\u0001';

export async function syncItems(
	items: GReaderItem[],
	settings: SyncSettings,
	synced: Record<string, SyncedRecord>,
	vault: VaultPort,
	htmlToMd: HtmlToMarkdown,
	onCheckpoint?: () => Promise<void>, // called every 25 changes, so an interrupted sync keeps its records
	cancelled?: () => boolean, // the plugin was switched off
	discardEditsIn?: string, // the user asked to replace this note, edits included; items must hold only its article
	discardAnyway = false // also if we cannot tell whether article text is lost
): Promise<SyncResult> {
	const r: SyncResult = { created: 0, updated: 0, skipped: 0, kept: 0, errors: [], failed: [] };
	const templated = settings.folder.includes('{{');
	const force = discardEditsIn !== undefined;
	const keep = settings.updateMode === 'create-once';
	const fixedFolder = templated || force ? '' : await vault.ensureFolder(settings.folder);
	const outKey = outputKey(settings);
	let changed = 0;
	forgetLostPaths(synced, settings.noteTemplate, (p) => vault.isNote(p));
	const claim = claimer(synced);
	const checkpoint = async () => { if (onCheckpoint && ++changed % CHECKPOINT_EVERY === 0) await onCheckpoint(); };
	for (const it of items) {
		if (cancelled?.()) break;
		try {
			const key = shortId(it.id), urls = itemUrls(it);
			let prev: SyncedRecord | undefined = synced[key];
			if (force) {
				// Only a note that certainly belongs to this article: the one we recorded, or one with the same id and url.
				const text = await vault.read(discardEditsIn);
				if (!(prev?.path === discardEditsIn && isStillOurs(text, prev, settings.noteTemplate, key)) && !ownsNote(text, key, urls, true)) {
					throw new Error('this note does not belong to that article, so it was not changed');
				}
				prev = { ...prev, path: discardEditsIn, fp: '' };
			}
			if (prev && (!prev.path || !vault.isNote(prev.path))) {
				// Deleted or moved, maybe while Obsidian was closed (or the note has not arrived from another device yet).
				const found = await backAgain(prev, vault, (t) => ownsNote(t, key, urls)) ?? await vault.findNote?.(key, urls);
				if (!found) { r.skipped++; continue; }
				prev = synced[key] = { ...prev, path: found, was: undefined };
				claim(found, key);
			}
			if (prev && keep && !force) { r.skipped++; continue; } // keeps the user's edits, needs no reading
			const fp = itemFingerprint(it), sig = `${fp}|${outKey}`;
			let current = '', edited = false;
			if (prev) {
				if (!force && !prev.kept && prev.signature === sig && prev.hash) { r.skipped++; continue; }
				current = await vault.read(prev.path);
				edited = !!prev.hash && hashText(current) !== prev.hash;
				if (!force && prev.kept === sig && (edited || !prev.hash)) { r.skipped++; continue; } // left alone before
			}
			const vars = itemVariables(it, htmlToMd, settings.tagPrefix); // converts the HTML: only for notes we may write
			if (!vars.content && (force ? textAtRisk(prev, settings.noteTemplate, discardAnyway) : prev?.text)) {
				if (force) throw new Error('FreshRSS has no text for this article, and text in the note could be lost, so the note was not changed.' + (prev?.text && writesText(settings.noteTemplate) ? '' : INSIST));
				r.skipped++;
				continue;
			}
			let path = prev?.path ?? '';
			if (!prev) {
				const found = await vault.findNote?.(key, urls); // e.g. after "Start over": the note may have been moved or renamed
				if (found) { path = found; prev = { path, fp: '' }; claim(path, key); }
				else {
					if (cancelled?.()) break;
					const folder = templated ? await vault.ensureFolder(itemFolder(settings.folder, vars)) : fixedFolder;
					// Never overwrite a file we don't know. Adopt it if it is our note for this article (after an interrupted
					// sync or "Start over"), otherwise pick a free name (another article with the same title).
					const want = joinPath(folder, noteFileName(vars, settings.fileNameTemplate));
					path = want;
					for (let n = 1; await vault.exists(path); n++) {
						if (ownsNote(await vault.read(path), key, urls)) { prev = { path, fp: '' }; claim(path, key); break; }
						path = want.replace(/\.md$/, n === 1 ? ` (${key}).md` : ` (${key}-${n}).md`);
					}
				}
				if (prev && keep) {
					synced[key] = { path, fp };
					r.skipped++;
					await checkpoint();
					continue;
				}
				if (prev) current = await vault.read(path);
			}
			// The text as we would write it, apart from the sync date. Starring is not a change (see "Unstar after syncing"), so either state counts.
			const matches = (...starred: string[]) => starred.some((s) =>
				sameText(current, noteText({ ...vars, is_starred: s, synced_date: MARK }, settings.noteTemplate), MARK));
			// Written before 0.4.0 and labelled since: with those labels left out, the old fingerprint and text both match.
			const beforeLabels = () => !edited && itemLabels(it).some((_, i, all) => {
				const less = { ...it, categories: (it.categories ?? []).filter((c) => !all.slice(all.length - 1 - i).some((l) => c.endsWith('/label/' + l))) };
				if (itemFingerprint(less) !== prev?.fp) return false;
				const old = itemVariables(less, htmlToMd, settings.tagPrefix);
				return ['true', 'false'].some((s) => sameText(current, noteText({ ...old, is_starred: s, synced_date: MARK }, settings.noteTemplate), MARK));
			});
			if (prev && (!prev.hash || edited) && !force && !matches('true', 'false') && !beforeLabels()) {
				// The user edited this note, or we can't tell (written by a version before 0.4.0, or just found again): never overwrite it.
				// What we would write now is recognised above: an interrupted sync, or a note from another device.
				if (edited ? prev.signature !== sig : prev.fp !== fp) r.kept++; else r.skipped++;
				synced[key] = { ...prev, path, kept: sig };
				continue;
			}
			if (cancelled?.()) break;
			const text = noteText(vars, settings.noteTemplate);
			const record: SyncedRecord = { path, fp, signature: sig, hash: hashText(text), text: !!vars.content };
			if (!prev) {
				await vault.create(path, text);
				r.created++;
			} else if (!force && matches('true', 'false')) { // nothing to write
				record.hash = hashText(current);
				r.skipped++;
			} else if (await vault.replace(path, text, hashText(current))) {
				r.updated++;
			} else { // edited while we were working
				synced[key] = { ...prev, path, kept: sig };
				r.kept++;
				continue;
			}
			synced[key] = record;
			await checkpoint();
		} catch (err) {
			r.errors.push(`${it.title ?? it.id}: ${(err as Error).message}`);
			r.failed.push(shortId(it.id));
		}
	}
	return r;
}
