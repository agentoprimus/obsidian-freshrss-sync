import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FreshRSSClient, FreshRSSError, labelStream, shortId, STARRED } from '../src/core/api';
import { cleanAuthor, itemLabels, itemVariables, noteFileName, noteText } from '../src/core/note';
import { itemFolder, mergeItems, parseList, syncItems, type SyncedRecord, type VaultPort } from '../src/core/sync';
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
		ensureFolder: async (p) => { folders.add(p); },
		exists: async (p) => files.has(p),
		write: async (p, t) => { files.set(p, t); },
	};
	return { files, folders, port };
}

const settings = { folder: 'FreshRSS', updateMode: 'create-once' as const, fileNameTemplate: '', noteTemplate: '', tagPrefix: '' };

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
	const future = await c.streamItems(labelStream('Obsidian'), { sinceSec: Math.floor(Date.now() / 1000) + 86400 });
	assert.equal(future.length, 0, 'nothing newer than tomorrow');
});


const many = (n: number) => Array.from({ length: n }, (_, i) => item({ id: 'tag:google.com,2005:reader/item/' + (i + 1).toString(16).padStart(16, '0'), title: 'Post ' + i }));

test('interrupted sync: progress is saved every 25 notes and the next sync makes no duplicates', async () => {
	const v = memVault(); const items = many(60);
	const port: VaultPort = { ...v.port, read: async (p) => v.files.get(p) ?? '' };
	let writes = 0; let saves = 0;
	const dying: VaultPort = { ...port, write: (p, t) => (++writes > 40 ? new Promise<void>(() => {}) : port.write(p, t)) };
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
	const port: VaultPort = { ...v.port, read: async (p) => v.files.get(p) ?? '' };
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

test('duplicate finder keeps the tracked note, else the oldest, and ignores single notes', async () => {
	const { findDuplicates } = await import('../src/core/dupes');
	const g = findDuplicates([
		{ path: 'F/A.md', id: 'a1', mtime: 5 }, { path: 'F/A (a1).md', id: 'a1', mtime: 1 },
		{ path: 'F/B.md', id: 'b2', mtime: 3 }, { path: 'F/B (b2).md', id: 'b2', mtime: 9 },
		{ path: 'F/C.md', id: 'c3', mtime: 1 },
	], { a1: { path: 'F/A.md' } });
	assert.deepEqual(g.map((x) => [x.id, x.keep.path, x.copies.map((c) => c.path)]), [['a1', 'F/A.md', ['F/A (a1).md']], ['b2', 'F/B.md', ['F/B (b2).md']]]);
});
