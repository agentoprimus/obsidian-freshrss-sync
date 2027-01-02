// Sync engine, independent of Obsidian: decides which items become/update notes.
import type { GReaderItem } from './types';
import { shortId } from './api';
import { itemFingerprint, itemLabels, itemVariables, noteFileName, noteText, type HtmlToMarkdown } from './note';
import { findPictures, PictureSaver, sameEitherWay, isDue, type Pending, type PicturePort } from './pictures';
import { checkTail, joinOwn, splitOwn } from './own';
import { hashText, renderTemplate, sameText, sanitizeFileName } from './text';

export type UpdateMode = 'create-once' | 'update';

export interface SyncSettings {
	folder: string; // may contain variables, e.g. "RSS/{{feed_title}}"
	updateMode: UpdateMode;
	fileNameTemplate: string;
	noteTemplate: string;
	tagPrefix: string;
	savePictures?: boolean; // save the pictures of the notes in the vault
}

/** What the plugin remembers per synced item (kept in plugin data). Fields marked optional are missing in records written before 0.4.0. */
export interface SyncedRecord {
	path: string; // '' after the user deleted the note: never recreated
	was?: string; // where the note was when a sync did not find it: it may still arrive from another device
	fp: string; // fingerprint of the item when the note was last written
	signature?: string; // fp + output settings: changes when either changes
	hash?: string; // hash of the text we last wrote; a different text on disk means the user edited the note
	pics?: Pending; // pictures are missing that may come later
	kept?: string; // signature of the change we did not apply because the user edited the note
	unclear?: string; // hash of the whole note when we could not tell whose the text below ours is (goes with `kept`)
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
	pictures?: number; // saved in the vault
	picturesFailed?: number;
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
export function outputKey(s: Pick<SyncSettings, 'noteTemplate' | 'tagPrefix' | 'savePictures'>): string {
	const str = `${s.noteTemplate}\u0000${s.tagPrefix}${s.savePictures ? '\u0000pictures' : ''}`; // nothing added when off: existing notes keep their signature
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
	return (!!rec.hash && !!splitOwn(text, rec.hash)) || hasId(text, id) || !writesId(noteTemplate);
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
	return ours(text) || (!!prev.hash && !!splitOwn(text, prev.hash)) ? prev.was : null;
}

const CHECKPOINT_EVERY = 25;
const MARK = '\u0001';

/** Pictures that could not be loaded earlier: another try, unless the user has edited the note. null = the plugin was switched off. */
async function latePictures(rec: SyncedRecord, vault: VaultPort, pictures: PictureSaver, article: string | null, cancelled?: () => boolean): Promise<SyncedRecord | null> {
	const full = await vault.read(rec.path), own = splitOwn(full, rec.hash ?? '');
	if (!own) return { ...rec, pics: undefined };
	const old = own.ours;
	const text = await pictures.localize(old, rec.path, article);
	if (cancelled?.()) return null;
	stillThere(vault, rec.path);
	if (text !== old && !(await vault.replace(rec.path, joinOwn(text, own.tail), hashText(full)))) return splitOwn(await vault.read(rec.path), rec.hash ?? '') ? rec : { ...rec, pics: undefined }; // text added below meanwhile: again next time
	const now: SyncedRecord = { ...rec, hash: hashText(text), pics: pictures.pending(rec.pics) };
	return now;
}

function stillThere(vault: VaultPort, path: string): void {
	if (!vault.isNote(path)) throw new Error('the note was moved or deleted while its pictures were loaded; the next sync goes on');
}

export async function syncItems(
	items: GReaderItem[],
	settings: SyncSettings,
	synced: Record<string, SyncedRecord>,
	vault: VaultPort,
	htmlToMd: HtmlToMarkdown,
	onCheckpoint?: () => Promise<void>, // called every 25 changes, so an interrupted sync keeps its records
	cancelled?: () => boolean, // the plugin was switched off
	discardEditsIn?: string, // the user asked to replace this note, edits included; items must hold only its article
	discardAnyway = false, // also if we cannot tell whether article text is lost
	picturePort?: PicturePort,
	trusted = '' // the server's address
): Promise<SyncResult> {
	const r: SyncResult = { created: 0, updated: 0, skipped: 0, kept: 0, errors: [], failed: [] };
	const pictures = settings.savePictures && picturePort ? new PictureSaver(picturePort, trusted, cancelled) : null;
	const seen = new Set<string>();
	const sameNote = (a: string, b: string, date = '') => (pictures ? sameText(sameEitherWay(a), sameEitherWay(b), date) : sameText(a, b, date));
	/** "Keep my note", and the record was lost, for example because the app was closed during a sync: pictures may still be missing. */
	const asFound = async (path: string, vars: Record<string, string>): Promise<Partial<SyncedRecord>> => {
		const text = pictures ? await vault.read(path) : '';
		return findPictures(text).length && sameNote(text, noteText({ ...vars, synced_date: MARK }, settings.noteTemplate), MARK) ? { hash: hashText(text), pics: [0, 0] } : {};
	};
	const known = (t: string) => (pictures ? pictures.known(t) : t); // with the pictures that are here already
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
			seen.add(key);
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
			if (prev?.hash && pictures && !force && isDue(prev.pics)) {
				const now = await latePictures(prev, vault, pictures, '', cancelled);
				if (!now) break;
				prev = synced[key] = now;
			}
			if (prev && keep && !force) { r.skipped++; continue; } // keeps the user's edits, needs no reading
			const fp = itemFingerprint(it), sig = `${fp}|${outKey}`;
			let current = '', edited = false, whole = '', tail = '', unclear = false;
			if (prev) {
				if (!force && !prev.kept && prev.signature === sig && prev.hash) { r.skipped++; continue; }
				current = whole = await vault.read(prev.path);
				if (prev.hash) {
					const own = splitOwn(whole, prev.hash);
					edited = !own;
					if (own && !force) ({ ours: current, tail } = own); // what the user added below our part stays there
				}
				if (!force && prev.kept === sig && (edited || !prev.hash || prev.unclear === hashText(whole))) { r.skipped++; continue; } // left alone before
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
					synced[key] = { path, fp, ...await asFound(path, vars) };
					seen.delete(key); // missing pictures: in the last pass
					r.skipped++;
					await checkpoint();
					continue;
				}
				if (prev) current = whole = await vault.read(path);
			}
			let adopted = false;
			if (prev && !force) {
				const now = noteText(vars, settings.noteTemplate);
				if (tail) {
					const own = checkTail({ ours: current, tail }, now);
					if (own) ({ ours: current, tail } = own); else { current = whole; tail = ''; edited = unclear = true; }
				}
				if (edited || !prev.hash) {
					// Another device has written what we would write now, and the user added something below it.
					const own = splitOwn(whole, hashText(known(now)));
					if (own?.tail.trim()) { ({ ours: current, tail } = own); edited = unclear = false; adopted = true; }
				}
			}
			// The text as we would write it, apart from the sync date. Starring is not a change (see "Unstar after syncing"), so either state counts.
			const matches = (same: typeof sameText = sameNote) => ['true', 'false'].some((s) =>
				same(current, noteText({ ...vars, is_starred: s, synced_date: MARK }, settings.noteTemplate), MARK));
			// Written before 0.4.0 and labelled since: with those labels left out, the old fingerprint and text both match.
			const beforeLabels = () => !edited && itemLabels(it).some((_, i, all) => {
				const less = { ...it, categories: (it.categories ?? []).filter((c) => !all.slice(all.length - 1 - i).some((l) => c.endsWith('/label/' + l))) };
				if (itemFingerprint(less) !== prev?.fp) return false;
				const old = itemVariables(less, htmlToMd, settings.tagPrefix);
				return ['true', 'false'].some((s) => sameText(current, noteText({ ...old, is_starred: s, synced_date: MARK }, settings.noteTemplate), MARK));
			});
			if (prev && (!prev.hash || edited) && !force && !adopted && !matches() && !beforeLabels()) {
				// The user edited this note, or we can't tell (written by a version before 0.4.0, or just found again): never overwrite it.
				// What we would write now is recognised above: an interrupted sync, or a note from another device.
				if (prev.kept !== sig && (edited ? prev.signature !== sig : prev.fp !== fp)) r.kept++; else r.skipped++;
				synced[key] = { ...prev, path, kept: sig, unclear: unclear ? hashText(whole) : undefined };
				continue;
			}
			if (cancelled?.()) break;
			let pics = prev?.pics;
			if (pictures && prev) { // before anything is written
				await pictures.localize(noteText(vars, settings.noteTemplate), path);
				if (cancelled?.()) break;
				stillThere(vault, path);
				pics = pictures.pending();
			}
			const text = known(noteText(vars, settings.noteTemplate));
			const record: SyncedRecord = { path, fp, signature: sig, hash: hashText(text), text: !!vars.content, ...(pics ? { pics } : {}) };
			if (!prev) {
				await vault.create(path, text);
				if (pictures) {
					// Only now, because Obsidian can place attachments next to a note only when the note is there.
					synced[key] = { ...record, pics: [0, 0] }; // interrupted: the next sync goes on
					const full = await pictures.localize(text, path);
					if (cancelled?.()) { r.created++; break; }
					stillThere(vault, path);
					if (full === text || await vault.replace(path, full, hashText(text))) { record.hash = hashText(full); record.pics = pictures.pending(); }
					else if (splitOwn(await vault.read(path), record.hash ?? '')) record.pics = [0, 0]; // text added below meanwhile: the next sync goes on
					else record.kept = sig; // the user was faster
				}
				r.created++;
			} else if (!force && matches((a, b, d) => sameText(a, known(b), d))) { // nothing to write
				record.hash = hashText(current);
				r.skipped++;
			} else if (await vault.replace(path, joinOwn(text, tail), hashText(whole))) {
				r.updated++;
			} else { // edited while we were working
				synced[key] = { ...prev, path, kept: sig, unclear: undefined };
				r.kept++; r.failed.push(key); // without its star the article would leave the list, and the update would never come
				continue;
			}
			synced[key] = record;
			await checkpoint();
		} catch (err) {
			r.errors.push(`${it.title ?? it.id}: ${(err as Error).message}`);
			r.failed.push(shortId(it.id));
		}
	}
	// Pictures of notes whose article was not in the list this time, for example because it is no longer starred.
	if (pictures && !force) for (const id of Object.keys(synced)) {
		if (cancelled?.()) break;
		const rec = synced[id];
		if (!rec || seen.has(id) || !rec.hash || !rec.path || !isDue(rec.pics) || !vault.isNote(rec.path)) continue;
		try {
			const now = await latePictures(rec, vault, pictures, '', cancelled);
			if (now && synced[id] === rec) synced[id] = now; // not over a newer record from another device
		} catch (err) { r.errors.push(`${rec.path}: ${(err as Error).message}`); }
	}
	r.pictures = pictures?.saved;
	r.picturesFailed = pictures?.failed;
	return r;
}
