import { test } from 'node:test';
import assert from 'node:assert/strict';
import './faults';
import './faults-own';
import './unsaved';
import { checkTail, joinOwn, splitOwn } from '../src/core/own';
import { FreshRSSClient, FreshRSSError, labelStream, shortId, STARRED } from '../src/core/api';
import { cleanAuthor, itemLabels, itemVariables, noteFileName, noteText } from '../src/core/note';
import { hashText } from '../src/core/text';
import { itemFolder, mergeItems, ownsNote, parseList, syncItems, type SyncedRecord, type VaultPort } from '../src/core/sync';
import type { GReaderItem, HttpFn } from '../src/core/types';

const md = (h: string) => h.replace(/<[^>]+>/g, '');

const item = (over: Partial<GReaderItem> = {}): GReaderItem => ({
	id: 'tag:google.com,2005:reader/item/000662975f0473e3',
	crawlTimeMsec: '1797000000000',
	published: 1795422424,
	title: 'Hello: "world" #1',
	canonical: [{ href: 'https://www.example.com/post' }],
	categories: ['user/-/state/com.google/reading-list', STARRED, 'user/-/label/Uncategorized', 'user/-/label/Deep Work'],
	origin: { streamId: 'feed/1', htmlUrl: 'https://example.com/', title: 'Example Blog' },
	summary: { content: '<p>Hi</p>' },
	author: 'Ann',
	...over,
});

function memVault() {
	const files = new Map<string, string>();
	const folders = new Set<string>();
	const port: VaultPort = {
		ensureFolder: async (p) => { folders.add(p); return p; },
		exists: async (p) => files.has(p),
		isNote: (p) => files.has(p),
		read: async (p) => files.get(p) ?? '',
		create: async (p, t) => { assert.ok(!files.has(p), 'create over ' + p); files.set(p, t); },
		replace: async (p, t, h) => { if (hashText(files.get(p) as string) !== h) return false; files.set(p, t); return true; },
		findNote: async (id, urls) => [...files].find(([, t]) => ownsNote(t, id, urls))?.[0] ?? null,
	};
	return { files, folders, port };
}

const settings = { folder: 'FreshRSS', updateMode: 'create-once' as const, fileNameTemplate: '', noteTemplate: '', tagPrefix: '' };

/** An edit inside our part of the note: right after the properties. */
const inside = (t: string, words: string) => t.replace(/\n---\n/, (m) => `${m}${words}\n`);

test('shortId and labels', () => {
	assert.equal(shortId(item().id), '000662975f0473e3');
	assert.deepEqual(itemLabels(item()), ['Deep Work']);
	assert.equal(labelStream('Obsidian'), 'user/-/label/Obsidian');
});

test('variables are YAML-safe and complete', () => {
	const v = itemVariables(item(), md, 'rss/');
	assert.equal(v.title_yaml, '"Hello: \\"world\\" #1"');
	assert.equal(v.domain, 'example.com');
	assert.equal(v.feed_title, 'Example Blog');
	assert.equal(v.tags, '#rss/Deep-Work');
	assert.equal(v.labels_yaml, '["Deep Work"]');
	assert.equal(v.is_starred, 'true');
	assert.equal(v.published_date, '2026-11-23');
	assert.equal(v.content, 'Hi');
	assert.equal(v.content_html, '<p>Hi</p>');
	const note = noteText(v, '');
	assert.match(note, /^---\ntitle: "Hello/);
	assert.match(note, /freshrss_id: "000662975f0473e3"/);
	assert.equal(noteFileName(v, ''), 'Hello world 1.md');
});

test('content falls back from content to summary, url from canonical to alternate', () => {
	const v = itemVariables(item({ canonical: undefined, alternate: [{ href: 'https://b.org/x' }], content: { content: '<b>Full</b>' } }), md);
	assert.equal(v.url, 'https://b.org/x');
	assert.equal(v.content, 'Full');
});

test('mergeItems dedupes across streams', () => {
	const a = item(); const b = item({ id: 'tag:google.com,2005:reader/item/00000000000000ff', crawlTimeMsec: '1798000000000' });
	const m = mergeItems([[a], [a, b]]);
	assert.equal(m.length, 2);
	assert.equal(shortId(m[0].id), '00000000000000ff');
});

test('cleanAuthor keeps the name from RSS email form', () => {
	assert.equal(cleanAuthor('demo@example.com (Ada Demo)'), 'Ada Demo');
	assert.equal(cleanAuthor('Ann'), 'Ann');
	assert.equal(cleanAuthor(undefined), '');
});

test('parseList keeps case', () => {
	assert.deepEqual(parseList(' Obsidian, Deep Work ,,'), ['Obsidian', 'Deep Work']);
});

test('folder templates', () => {
	assert.equal(itemFolder('RSS/{{feed_title}}', itemVariables(item(), md)), 'RSS/Example Blog');
	assert.equal(itemFolder('RSS/{{first_label}}', itemVariables(item({ categories: [] }), md)), 'RSS');
});

test('sync creates, then keeps notes (create-once), then updates on change (update mode)', async () => {
	const { files, port } = memVault();
	const synced: Record<string, SyncedRecord> = {};
	let r = await syncItems([item()], settings, synced, port, md);
	assert.deepEqual([r.created, r.updated, r.skipped], [1, 0, 0]);
	assert.ok(files.has('FreshRSS/Hello world 1.md'));
	r = await syncItems([item({ title: 'Changed' })], settings, synced, port, md);
	assert.deepEqual([r.created, r.updated, r.skipped], [0, 0, 1]);
	r = await syncItems([item({ title: 'Changed' })], { ...settings, updateMode: 'update' }, synced, port, md);
	assert.equal(r.updated, 1);
	assert.ok(files.has('FreshRSS/Hello world 1.md')); // rewritten in place, file name kept
});

test('update mode: unchanged item is skipped, changed item rewritten in place', async () => {
	const { files, port } = memVault();
	const synced: Record<string, SyncedRecord> = {};
	const s = { ...settings, updateMode: 'update' as const };
	await syncItems([item()], s, synced, port, md);
	let r = await syncItems([item()], s, synced, port, md);
	assert.equal(r.skipped, 1);
	r = await syncItems([item({ categories: ['user/-/label/New'] })], s, synced, port, md);
	assert.equal(r.updated, 1);
	assert.match(files.get('FreshRSS/Hello world 1.md') as string, /labels: \["New"\]/);
});

test('same title from another item gets an id suffix', async () => {
	const { files, port } = memVault();
	const synced: Record<string, SyncedRecord> = {};
	await syncItems([item(), item({ id: 'tag:google.com,2005:reader/item/00000000000000aa' })], settings, synced, port, md);
	assert.ok(files.has('FreshRSS/Hello world 1 (00000000000000aa).md'));
});

test('client: login errors are explained', async () => {
	const http: HttpFn = async () => ({ status: 401, text: 'Unauthorized' });
	const c = new FreshRSSClient(http, { serverUrl: 'https://x', username: 'u', apiPassword: 'p' }, null, async () => {});
	await assert.rejects(c.login(), (e: Error) => e instanceof FreshRSSError && /API password/.test(e.message));
});

test('client: re-login once on 401, follows continuation', async () => {
	const calls: string[] = [];
	let logins = 0;
	const http: HttpFn = async (req) => {
		calls.push(req.url);
		if (req.url.endsWith('/accounts/ClientLogin')) { logins++; return { status: 200, text: `SID=x\nAuth=tok${logins}\n` }; }
		if (req.headers?.Authorization === 'GoogleLogin auth=stale') return { status: 401, text: '' };
		if (!req.url.includes('c=')) return { status: 200, text: JSON.stringify({ items: [item()], continuation: 'abc' }) };
		return { status: 200, text: JSON.stringify({ items: [item({ id: 'tag:google.com,2005:reader/item/01' })] }) };
	};
	const c = new FreshRSSClient(http, { serverUrl: 'https://x/', username: 'u', apiPassword: 'p' }, 'stale', async () => {});
	const items = await c.streamItems(labelStream('Deep Work'));
	assert.equal(items.length, 2);
	assert.equal(logins, 1);
	assert.ok(calls.some((u) => u.includes('/stream/contents/user/-/label/Deep%20Work?')));
});

// Live test against a real FreshRSS (skipped unless FRESHRSS_URL etc. are set).
const live = process.env.FRESHRSS_URL ? test : test.skip;
live('live: starred stream from a real FreshRSS', async () => {
	const http: HttpFn = async (req) => {
		const res = await fetch(req.url, { method: req.method, headers: { ...(req.headers ?? {}), ...(req.contentType ? { 'Content-Type': req.contentType } : {}) }, body: req.body });
		return { status: res.status, text: await res.text() };
	};
	const c = new FreshRSSClient(http, { serverUrl: process.env.FRESHRSS_URL as string, username: process.env.FRESHRSS_USER as string, apiPassword: process.env.FRESHRSS_PASS as string }, null, async () => {});
	const labels = await c.listLabels();
	assert.ok(Array.isArray(labels));
	const starred = await c.streamItems(STARRED);
	assert.ok(starred.length >= 1, 'star at least one article in the test server');
	const { files, port } = memVault();
	const r = await syncItems(starred, settings, {}, port, md);
	assert.equal(r.errors.length, 0);
	assert.equal(files.size, starred.length);
});

live('live: mark as read, label stream and "last N days" filter on a real FreshRSS', async () => {
	const http: HttpFn = async (req) => {
		const res = await fetch(req.url, { method: req.method, headers: { ...(req.headers ?? {}), ...(req.contentType ? { 'Content-Type': req.contentType } : {}) }, body: req.body });
		return { status: res.status, text: await res.text() };
	};
	const c = new FreshRSSClient(http, { serverUrl: process.env.FRESHRSS_URL as string, username: process.env.FRESHRSS_USER as string, apiPassword: process.env.FRESHRSS_PASS as string }, null, async () => {});
	const labelled = await c.streamItems(labelStream('Obsidian'));
	assert.ok(labelled.length >= 1, 'label at least one article "Obsidian" in the test server');
	const it = labelled[0] as GReaderItem;
	const READ = 'user/-/state/com.google/read';
	await c.editTag(it.id, [READ]);
	let again = (await c.streamItems(labelStream('Obsidian'))).find((x) => x.id === it.id);
	assert.ok(again?.categories?.includes(READ), 'marked as read');
	await c.editTag(it.id, [], [READ]);
	again = (await c.streamItems(labelStream('Obsidian'))).find((x) => x.id === it.id);
	assert.ok(!again?.categories?.includes(READ), 'unread again');
	const single = await c.getItem(it.id);
	assert.deepEqual([single.title, itemVariables(single, md).content === itemVariables(it, md).content], [it.title, true], 'one article by id');
	const future = await c.streamItems(labelStream('Obsidian'), { sinceSec: Math.floor(Date.now() / 1000) + 86400 });
	assert.equal(future.length, 0, 'nothing newer than tomorrow');
});


const many = (n: number) => Array.from({ length: n }, (_, i) => item({ id: 'tag:google.com,2005:reader/item/' + (i + 1).toString(16).padStart(16, '0'), title: 'Post ' + i }));

test('interrupted sync: progress is saved every 25 notes and the next sync makes no duplicates', async () => {
	const v = memVault(); const items = many(60);
	const port: VaultPort = v.port;
	let writes = 0; let saves = 0;
	const dying: VaultPort = { ...port, create: (p, t) => (++writes > 40 ? new Promise<void>(() => {}) : port.create(p, t)) };
	void syncItems(items, settings, {}, dying, md, async () => { saves++; });
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(v.files.size, 40);
	assert.equal(saves, 1);
	v.files.set('FreshRSS/Post 0.md', (v.files.get('FreshRSS/Post 0.md') ?? '') + '\nmy edit');
	const rec: Record<string, SyncedRecord> = {}; // worst case: no records at all
	const r = await syncItems(items, settings, rec, port, md);
	assert.deepEqual([r.created, r.skipped, v.files.size, Object.keys(rec).length], [20, 40, 60, 60]);
	assert.match(v.files.get('FreshRSS/Post 0.md') ?? '', /my edit$/);
});

test('files that are not this article\'s note are never overwritten', async () => {
	const v = memVault(); const it = item({ title: 'Post' });
	const port: VaultPort = v.port;
	v.files.set('FreshRSS/Post.md', 'mine\nfreshrss_id: "000662975f0473e3"'); // id outside front matter does not count
	v.files.set('FreshRSS/Post (000662975f0473e3).md', 'also mine');
	await syncItems([it], { ...settings, updateMode: 'update' }, {}, port, md);
	assert.equal(v.files.get('FreshRSS/Post (000662975f0473e3).md'), 'also mine');
	assert.equal(v.files.size, 3);
});

test('unchanged articles are not converted again', async () => {
	const v = memVault(); const rec: Record<string, SyncedRecord> = {}; let n = 0;
	const count = (h: string) => { n++; return md(h); };
	await syncItems(many(5), { ...settings, updateMode: 'update' }, rec, v.port, count);
	assert.equal(n, 5);
	await syncItems(many(5), { ...settings, updateMode: 'update' }, rec, v.port, count);
	assert.equal(n, 5);
});

const upd = { ...settings, updateMode: 'update' as const };
const P = 'FreshRSS/Hello world 1.md', K = '000662975f0473e3';
type Rec = Record<string, SyncedRecord>;
const label = (l: string, over: Partial<GReaderItem> = {}) => item({ categories: ['user/-/label/' + l], ...over });
const run = (v: ReturnType<typeof memVault>, s: Rec, its: GReaderItem[], st: Parameters<typeof syncItems>[1] = upd, discard?: string) =>
	syncItems(its, st, s, v.port, md, undefined, undefined, discard);

test('edited notes are never overwritten; undoing the edit or the discard command updates them', async () => {
	const v = memVault(), s: Rec = {};
	await run(v, s, [item()]);
	const orig = v.files.get(P)!;
	v.files.set(P, inside(orig, 'my edit'));
	let r = await run(v, s, [label('A')]);
	assert.deepEqual([r.kept, r.updated], [1, 0]);
	r = await run(v, s, [label('A')]);
	assert.deepEqual([r.kept, r.skipped], [0, 1]); // reported once
	v.files.set(P, orig);
	assert.equal((await run(v, s, [label('A')])).updated, 1);
	v.files.set(P, inside(v.files.get(P)!, 'edit 2'));
	v.files.set('Essay.md', `---\nfreshrss_id: "${K}"\n---\nmy essay`); // no url: not certainly this article's note
	assert.match((await run(v, s, [label('B')], upd, 'Essay.md')).errors[0], /does not belong/);
	assert.match((await run(v, s, [label('B', { summary: undefined })], upd, P)).errors[0], /could be lost/);
	assert.match(v.files.get(P)!, /\nedit 2\n/);
	assert.equal((await run(v, s, [label('B')], upd, P)).updated, 1);
	assert.doesNotMatch(v.files.get(P)!, /edit 2/);
});

test('upgrade from 0.3.x: untouched notes keep updating, also after unstarring; edited ones are left alone', async () => {
	const v = memVault(), s: Rec = {}, st = { ...upd, noteTemplate: '{{synced_date}} {{is_starred}} {{labels}} {{published_date}}' };
	const today = new Date().toISOString().slice(0, 10);
	await run(v, s, [item()], st);
	v.files.set(P, v.files.get(P)!.replace(today, '2025-01-02'));
	s[K] = { path: P, fp: s[K].fp };
	const un = item({ categories: ['user/-/label/Deep Work'] });
	assert.equal((await run(v, s, [un], st)).skipped, 1);
	assert.match(v.files.get(P)!, /^2025-01-02 true/); // not rewritten for the date or the star
	assert.equal((await run(v, s, [label('New')], st)).updated, 1);
	s[K] = { path: P, fp: s[K].fp };
	v.files.set(P, v.files.get(P)!.replace('2026-11-23', '2020-02-02')); // a corrected date is an edit
	await run(v, s, [label('New')], st);
	assert.equal((await run(v, s, [label('Newer')], st)).updated, 0);
	assert.match(v.files.get(P)!, /2020-02-02/);
});

test('upgrade from 0.3.x: a label added since the last sync reaches untouched notes only', async () => {
	for (const edit of ['', 'mine']) {
		const v = memVault(), s: Rec = {};
		await run(v, s, [label('A')]);
		s[K] = { path: P, fp: s[K].fp };
		v.files.set(P, v.files.get(P)! + edit);
		const r = await run(v, s, [item({ categories: ['user/-/label/A', 'user/-/label/B'] })]);
		assert.deepEqual([r.updated, r.kept], edit ? [0, 1] : [1, 0]);
	}
});

test('records lost by an interrupted sync: untouched notes are recognised and stay up to date', async () => {
	const v = memVault(), s: Rec = {};
	await run(v, s, [item()]);
	const before = { ...s[K] };
	await run(v, s, [label('A')]);
	s[K] = before;
	assert.deepEqual([(await run(v, s, [label('A')])).kept, (await run(v, s, [label('B')])).updated], [0, 1]);
});

test('moved notes are found, deleted notes stay deleted, an unquoted id in the text is understood', async () => {
	const v = memVault(), s: Rec = {}, other = item({ id: 'tag:google.com,2005:reader/item/00000000000000aa', title: 'Gone', canonical: [{ href: 'https://e.org/2' }] });
	await run(v, s, [item(), other]);
	v.files.set('Else/Mine.md', v.files.get(P)!); v.files.delete(P); v.files.delete('FreshRSS/Gone.md');
	const r = await run(v, s, [label('A'), { ...other, title: 'Gone 2' }]);
	assert.deepEqual([r.updated, r.created, v.files.size], [1, 0, 1]);
	assert.match(v.files.get('Else/Mine.md')!, /labels: \["A"\]/);
	assert.ok(ownsNote('---\nfreshrss_id: 0006629750e47303\n---\n', '0006629750e47303', []));
	assert.ok(!ownsNote('---\nfreshrss_id: "1"\nurl: https://mine\n---\n', '1', ['https://theirs'], true));
	const w = memVault(), nolink = item({ canonical: undefined });
	await run(w, {}, [nolink]);
	assert.deepEqual([(await run(w, {}, [nolink])).created, w.files.size], [0, 1]); // records lost, article without a link
});

test('client: more than 5,000 articles are all fetched; an answer that is not from the API is explained; one article by id', async () => {
	const creds = { serverUrl: 'https://x', username: 'u', apiPassword: 'p' };
	const c = new FreshRSSClient(async (q) => {
		const at = Number(new URL(q.url).searchParams.get('c') ?? 0);
		return { status: 200, text: JSON.stringify({ items: many(200).map((x) => ({ ...x, id: x.id + at })), continuation: at < 5800 ? String(at + 200) : undefined }) };
	}, creds, 'tok', async () => {});
	assert.equal((await c.streamItems(STARRED)).length, 6000);
	const bad = new FreshRSSClient(async () => ({ status: 200, text: '<html>login' }), creds, 'tok', async () => {});
	await assert.rejects(bad.streamItems(STARRED), /does not come from the FreshRSS API/);
	const one = new FreshRSSClient(async (q) => ({ status: 200, text: JSON.stringify({ items: q.body?.includes('item') ? [item()] : [] }) }), creds, 'tok', async () => {});
	assert.equal((await one.getItem(item().id)).title, item().title);
	await assert.rejects(one.getItem('tag:google.com,2005:reader/item/01'), /no longer exists/);
});

const answers = (f: (url: string, body: string) => [number, string]): { http: HttpFn; urls: string[] } => {
	const urls: string[] = [];
	return { urls, http: async (q) => { urls.push(q.url); const [status, text] = q.url.includes('ClientLogin') ? [200, 'Auth=u/new'] : f(q.url, `${q.headers?.Authorization} ${q.body ?? ''}`); return { status, text }; } };
};
const creds = { serverUrl: 'https://rss.example.com', username: 'u', apiPassword: 'p' };

test('review 12-30: a label with "/" is asked for as one label, and a web server that refuses it is explained', async () => {
	const a = answers(() => [200, '{"items":[]}']);
	await new FreshRSSClient(a.http, creds, 'tok', async () => {}).streamItems(labelStream('Tech/AI & more'));
	assert.match(a.urls[0] ?? '', /contents\/user\/-\/label\/Tech%2FAI%20%26%20more\?/);
	await assert.rejects(new FreshRSSClient(answers(() => [404, '']).http, creds, 'tok', async () => {}).streamItems(labelStream('Tech/AI')), /AllowEncodedSlashes/);
});

test('review 12-30: unstar logs in again when the session has expired', async () => {
	const sent: string[] = [];
	const a = answers((url, h) => { if (!h.includes('u/new')) return [401, '']; sent.push(url); return [200, url.endsWith('/token') ? 'T1' : 'OK']; });
	await new FreshRSSClient(a.http, creds, 'old', async () => {}).editTag('i', [], [STARRED]);
	assert.equal(sent.filter((u) => u.endsWith('/edit-tag')).length, 1);
});

test('review 12-30: a deleted note gives up its path, and text without a record is not dropped', async () => {
	const v = memVault(), s: Rec = {};
	await run(v, s, [item()]);
	const text = v.files.get(P)!;
	delete s[K].text;
	assert.match((await run(v, s, [item({ summary: undefined })], upd, P)).errors[0], /could be lost/);
	assert.equal(v.files.get(P), text);
	v.files.clear();
	const other = item({ id: 'tag:google.com,2005:reader/item/00000000000000aa', canonical: [{ href: 'https://e.org/2' }] });
	await run(v, s, [other, item()]); // same title, so the same file name
	assert.deepEqual([s[K].path, s['00000000000000aa'].path, v.files.size], ['', P, 1]);
	await run(v, s, [item({ title: 'New title' })]);
	assert.equal(s[K].path, ''); // the other article's note is not taken for this one's
});

// Pictures in the vault (the picture code itself is tested in the Linkwarden plugin, which has the same file)
import { pictureCode } from '../src/core/pictures';

const PIC = 'https://x.org/harbour.png', GONE = 'https://x.org/gone.png';
const picHtml = `<p>Hi <img src="${PIC}"> <img src="${GONE}"></p>`;
const picMd = (h: string) => h.replace(/<img src="([^"]*)">/g, '![p]($1)').replace(/<[^>]+>/g, '').trim();
function picPort(onSave?: () => void) {
	const names = new Map<string, string>(), loads: string[] = [], png = new Uint8Array(200);
	png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	return { names, loads, find: (c: string) => names.get(c) ?? null, load: async (u: string) => { loads.push(u); return u === PIC ? png.buffer : null; },
		save: async (n: string) => { onSave?.(); names.set(pictureCode(n) as string, n); return n; } };
}
const picSync = (version: number, savePictures: boolean, updateMode: 'update' | 'create-once', rec: Record<string, SyncedRecord>, v: ReturnType<typeof memVault>, p: ReturnType<typeof picPort>, stop?: () => boolean) =>
	syncItems([item({ summary: { content: picHtml + (version > 1 ? '<p>second version</p>' : '') } })], { ...settings, savePictures, updateMode }, rec, v.port, picMd, undefined, stop, undefined, false, p);
const firstNote = (f: Map<string, string>) => [...f.values()][0] as string;

test('pictures: saved, linked, kept through an update, also after they were moved', async () => {
	const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {};
	const r = await picSync(1, true, 'update', rec, v, p);
	assert.deepEqual([r.created, r.pictures, r.picturesFailed, r.errors.length], [1, 1, 1, 0]);
	const name = [...p.names.values()][0] as string, path = [...v.files.keys()][0] as string;
	assert.ok(firstNote(v.files).includes(`![p](${name}) ![p](${GONE})`), firstNote(v.files));
	assert.equal((await picSync(1, true, 'update', rec, v, p)).skipped, 1);
	assert.equal(p.loads.length, 2, 'nothing is loaded for an unchanged article');
	v.files.set(path, firstNote(v.files).replace(`](${name})`, `](<My files/${name}>)`));
	const r2 = await picSync(2, true, 'update', rec, v, p);
	assert.deepEqual([r2.updated, r2.kept], [1, 0]);
	assert.ok(firstNote(v.files).includes('second version') && firstNote(v.files).includes(name));
	assert.equal(p.loads.filter((u) => u === PIC).length, 1);
});

test('pictures: nothing is loaded when off, for edited notes, or for existing notes with "keep my note"', async () => {
	const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {};
	await picSync(1, false, 'update', rec, v, p);
	await picSync(2, true, 'create-once', rec, v, p);
	const path = [...v.files.keys()][0] as string, mine = inside(firstNote(v.files), 'my words');
	v.files.set(path, mine);
	assert.equal((await picSync(2, true, 'update', rec, v, p)).kept, 1);
	assert.deepEqual([p.loads.length, firstNote(v.files)], [0, mine]);
});

test('pictures: switched on for existing notes, off again, and records lost in between', async () => {
	const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {};
	await picSync(1, false, 'update', rec, v, p);
	assert.equal((await picSync(1, true, 'update', rec, v, p)).updated, 1);
	for (const k of Object.keys(rec)) delete rec[k];
	assert.equal((await picSync(1, true, 'update', rec, v, p)).kept, 0);
	assert.equal((await picSync(1, false, 'update', rec, v, p)).updated, 1);
	for (const k of Object.keys(rec)) delete rec[k];
	assert.equal((await picSync(1, true, 'update', rec, v, p)).updated, 1);
	assert.match(firstNote(v.files), /-pic[0-9a-z]{14}\.png/);
});

test('pictures: edited or stopped while they are loaded', async () => {
	for (const what of ['edit', 'stop']) {
		const v = memVault(), rec: Record<string, SyncedRecord> = {}; let stop = false, hit = 0;
		const p = picPort(() => { hit++; const [k, t] = [...v.files][0] as [string, string]; if (what === 'edit') v.files.set(k, inside(t, 'my words')); else stop = true; });
		assert.equal((await picSync(1, true, 'update', rec, v, p, () => stop)).created, 1);
		assert.equal(hit, 1);
		const r = await picSync(1, true, 'update', rec, v, p);
		if (what === 'edit') assert.ok(r.updated === 0 && firstNote(v.files).includes('\nmy words\n'));
		else assert.ok(r.pictures === 0 && /-pic/.test(firstNote(v.files)));
	}
});

test('pictures: a site that was down is asked again later, five times at most; a picture that is not there is not', async () => {
	for (const mode of ['update', 'create-once'] as const) {
		const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {}, now = Date.now; let down = true, asked = 0, hours = 0;
		const load = p.load; p.load = async (u: string) => { if (u === PIC) { asked++; if (down) throw new Error('down'); } return load(u); };
		Date.now = () => now() + hours * 3_600_000;
		try {
			await picSync(1, true, mode, rec, v, p);
			await picSync(1, true, mode, rec, v, p); assert.equal(asked, 1, 'not at once');
			for (let i = 0; i < 9; i++) { hours += 20; await picSync(1, true, mode, rec, v, p); }
			assert.equal(asked, 5);
			for (const k of Object.keys(rec)) rec[k]!.pics = [1, 0];
			down = false; const r = await picSync(1, true, mode, rec, v, p);
			assert.deepEqual([asked, r.pictures, p.loads.filter((u) => u === GONE).length <= 7], [6, 1, true]);
			assert.match(firstNote(v.files), /-pic[0-9a-z]{14}\.png/);
			assert.equal(Object.values(rec)[0]!.pics, undefined);
			const r2 = await picSync(1, true, mode, rec, v, p); assert.deepEqual([asked, r2.kept, r2.updated], [6, 0, 0]);
			if (mode === 'update') assert.equal((await picSync(2, true, mode, rec, v, p)).updated, 1);
		} finally { Date.now = now; }
	}
});

test('pictures: none for a template without the article text; an edited note is not touched by a late picture', async () => {
	const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {};
	const load = p.load; p.load = async () => { throw new Error('down'); };
	await picSync(1, true, 'create-once', rec, v, p);
	p.load = load; for (const k of Object.keys(rec)) rec[k]!.pics = [0, 0];
	const path = [...v.files.keys()][0] as string, mine = inside(firstNote(v.files), 'mine'); v.files.set(path, mine);
	await picSync(1, true, 'create-once', rec, v, p);
	assert.deepEqual([p.loads.length, firstNote(v.files)], [0, mine]);
	await syncItems([item({ summary: { content: picHtml } })], { ...settings, savePictures: true, noteTemplate: '{{title}}' }, {}, memVault().port, picMd, undefined, undefined, undefined, false, p);
	assert.equal(p.loads.length, 0);
});

test('review 2: late pictures also when the article is no longer in the list, and after the records were lost', async () => {
	for (const lost of [false, true]) {
		const v = memVault(), p = picPort(), rec: Record<string, SyncedRecord> = {}, load = p.load;
		p.load = async () => { throw new Error('down'); };
		await picSync(1, true, 'create-once', rec, v, p);
		p.load = load;
		if (lost) { for (const k of Object.keys(rec)) delete rec[k]; await picSync(1, true, 'create-once', rec, v, p); }
		else { for (const k of Object.keys(rec)) rec[k]!.pics = [1, 0]; await syncItems([], { ...settings, savePictures: true }, rec, v.port, picMd, undefined, undefined, undefined, false, p); }
		assert.match(firstNote(v.files), /-pic[0-9a-z]{14}\.png/, String(lost));
		assert.equal(v.files.size, 1);
	}
});

test('own text below a note: found by the hash of our part, put back after one empty line', () => {
	const ours = '---\nid: 1\n---\n# T\n\n> quote\n\nlast line\n', h = hashText(ours);
	for (const tail of ['', '\n', 'mine', '\nmine\n', '\n\n\n## Mine\n\n- a\n', '---\nx\n---', '\n![[my.png]]']) {
		const o = splitOwn(ours + tail, h);
		assert.equal((o?.ours ?? '') + (o?.tail ?? ''), ours + tail); assert.equal(hashText(o!.ours), h); assert.equal(o!.tail.trim(), tail.trim());
		const c = splitOwn((ours + tail).replace(/\n/g, '\r\n'), h); assert.equal(c!.tail.trim(), tail.trim().replace(/\n/g, '\r\n'));
		const next = joinOwn('new\n\n', o!.tail); // stays the same from now on
		if (tail.trim()) { assert.match(next, /^new\n\n/); assert.ok(next.endsWith(tail)); assert.equal(joinOwn('new\n', splitOwn(next, hashText('new'))!.tail), next); } else assert.equal(next, 'new\n\n');
	}
	for (const bad of ['x' + ours + 'mine', ours.replace('quote', 'quotes') + 'mine', ours.trimEnd() + ' mine', 'mine', '', ours.slice(0, 20)]) assert.equal(splitOwn(bad, h), null, bad);
	// Records of two devices differ: what a newer sync wrote is not the user's.
	const own = { ours: 'a\n', tail: '\n> b\n' };
	assert.deepEqual(checkTail(own, 'a\n\n> b\n\n> c\n'), { ours: 'a\n\n> b\n', tail: '' });
	assert.equal(checkTail(own, 'a\n\n> c\n\n> b\n'), null);
	assert.deepEqual(checkTail(own, 'a\n\n> c\n'), own);
});

const STEP = (v: ReturnType<typeof memVault>, rec: Rec, n: number, discard?: string) =>
	run(v, rec, [item({ summary: { content: '<p>step ' + n + '</p>' } })], upd, discard);

test('own text below a note stays through every update; also if an older version had stopped at it', async () => {
	let seed = 7; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
	const words = ['mine', '- [ ] task', '', '> my quote', '```\ncode\n```', '# My heading', 'ä 😀 ', '![[own.png]]', '---', '\tindented'];
	for (let round = 0; round < 60; round++) {
		const v = memVault(), rec: Record<string, SyncedRecord> = {};
		await STEP(v, rec, 0);
		let tail = '';
		for (let step = 1; step < 6; step++) {
			if (rnd(3)) { const add = '\nthought ' + round + '\n' + Array.from({ length: 1 + rnd(4) }, () => words[rnd(words.length)]).join('\n') + (rnd(2) ? '\n' : ' my end'); tail += add; v.files.set(P, v.files.get(P)! + add); }
			if (!rnd(5)) rec[K] = { ...rec[K], kept: 'left alone by an older version' };
			const r = await STEP(v, rec, step), now = v.files.get(P)!;
			assert.deepEqual([r.updated, r.kept, r.errors], [1, 0, []], now);
			assert.ok(now.trimEnd().endsWith(tail.trimEnd()), `round ${round}: ${JSON.stringify([now.slice(-200), tail])}`);
			assert.ok(now.includes('step ' + step) && !now.includes('step ' + (step - 1)), now);
			assert.equal(now.split('freshrss_id:').length, 2, now);
			assert.equal((await STEP(v, rec, step)).updated, 0); assert.equal(v.files.get(P), now);
		}
	}
	// A change in our part as well: the note is left alone. Discarding removes both.
	const v = memVault(), rec: Record<string, SyncedRecord> = {};
	await STEP(v, rec, 0);
	const both = inside(v.files.get(P)!, 'here') + '\nand there'; v.files.set(P, both);
	assert.deepEqual([(await STEP(v, rec, 1)).kept, v.files.get(P)], [1, both]);
	assert.equal((await STEP(v, rec, 1, P)).updated, 1);
	assert.doesNotMatch(v.files.get(P)!, /here|and there/);
});
