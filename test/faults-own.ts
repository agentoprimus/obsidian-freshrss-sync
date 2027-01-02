// Like faults.ts, for what only FreshRSS Sync has: several lists, labels, and the star that is removed after a sync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { article, desk, type Desk } from './kit';
import { api, unstarred } from './server';
import { FreshRSSClient, STARRED } from '../src/core/api';
import { mergeItems, ownsNote } from '../src/core/sync';
const P = 'W/T.md', K = api.key(7), text = (d: Desk, p = P) => d.v.text(p) as string, set = (d: Desk, o: object, i = 0) => Object.assign(d.articles[i]!, o);

test('faults: a changed title, label or text reaches the note, also when the feed has no date for it', async () => {
	const d = await desk([article(7)]); await d.sync(); for (const [o, x] of [[{ title: 'New title' }, /New title/], [{ tags: ['lab'] }, /"lab"/], [{ html: 'other words' }, /other words/]] as const) { set(d, o); assert.match(await d.sync(), / 1 updated/); assert.match(text(d), x); }
});
test('faults: an article in two lists is one article; a label makes no second note', async () => {
	const d = await desk([article(7, { tags: ['a'] }), article(8, { title: 'U', tags: ['a'] })], { labels: 'a, b' }); assert.match(await d.sync(), / 2 new, 0 updated, 0 unchanged/); assert.equal(mergeItems([[{ id: 'x' }], [{ id: 'x' }]] as any).length, 1);
});
test('faults: the star is removed only if the note is there', async () => {
	unstarred.clear(); const d = await desk([article(7), article(8, { title: 'U' }), article(9, { title: 'V' }), article(10, { title: 'X' })]); await d.sync(); await d.change({ unstarAfterSync: true });
	await d.v.delete(d.v.file('W/U.md')); d.v.put('W/V.md', 'my essay'); d.articles.push(article(11, { title: 'Y' })); set(d, { html: 'two' }, 3);
	const create = d.v.create.bind(d.v), p = d.v.process.bind(d.v); d.v.create = async () => { throw new Error('disk'); }; d.v.process = async () => { throw new Error('disk'); }; await d.sync(); assert.deepEqual([...unstarred], [7]);
	d.v.create = create; d.v.process = p; await d.sync(); assert.deepEqual([...unstarred].sort((a, b) => a - b), [7, 10, 11]);
});
test('faults: an id without quotes is not damaged; the note is found and keeps its text', async () => {
	for (const id of [0x6629750, 0x66297e5]) { const d = await desk([article(id)], { noteTemplateFile: 'tpl' }); d.v.put('tpl.md', '---\nfreshrss_id: {{id}}\nurl: {{url_yaml}}\n---\n{{content}}\n'); await d.sync(); d.v.put('Mine.md', text(d) + '\nmine\n'); d.v.all.delete(P); await d.open(); set(d, { html: 'two' }); await d.sync(); assert.deepEqual(d.v.notes(), ['Mine.md', 'tpl.md']); assert.match(text(d, 'Mine.md'), /two\n\nmine/); }
});
test('faults: paging: every page once; an endless list ends; a session that expires between two pages', async () => {
	const creds = { serverUrl: 'https://w', username: 'u', apiPassword: 'p' }, list = Array.from({ length: 450 }, (_, i) => article(i + 1)); let n = 0;
	const c = new FreshRSSClient(async (q) => { if (q.url.includes('contents') && ++n === 2) api.token = 't2'; const a = api.answer(q, list); return { status: a.status ?? 200, text: a.text ?? JSON.stringify(a.json) }; }, creds, 't1', async () => {});
	try { assert.equal(new Set((await c.streamItems(STARRED)).map((i) => i.id)).size, 450); } finally { api.token = 't1'; }
	n = 0; const same = new FreshRSSClient(async () => { n++; return { status: 200, text: JSON.stringify({ items: [{ id: 'x/item/1' }], continuation: 'c' }) }; }, creds, 't1', async () => {}); await same.streamItems(STARRED); assert.ok(n <= 2, String(n));
});
test('faults: another server\'s note with the same id is not replaced by "Discard my edits"', async () => {
	const d = await desk([article(7)]); await d.sync(); const t = `---\nfreshrss_id: "${K}"\nurl: "https://other.org/"\n---\nmine`; d.v.put('Old.md', t); assert.match(await d.sync({ id: 7, path: 'Old.md' }), /does not belong/); assert.equal(text(d, 'Old.md'), t);
	assert.equal(ownsNote(`---\nfreshrss_id: "${K}0"\n---\n`, K, []), false);
});
test('faults: a note of an old version, without a hash: a joined paragraph is an edit, and only the date or the star is none', async () => {
	const d = await desk([article(7, { html: 'one<br>two' })]); await d.sync(); const fp = d.rec[K].fp, t = text(d).replace('one\n\ntwo', 'one two'); d.v.put(P, t); d.app.stored = JSON.stringify({ ...d.plugin.settings, synced: { [K]: { path: P, fp } } }); await d.open(); await d.sync(); set(d, { html: 'three' }); await d.sync(); assert.equal(text(d), t);
	const e = await desk([article(7)], { noteTemplateFile: 'tpl' }); e.v.put('tpl.md', '---\nfreshrss_id: "{{id}}"\n---\n{{synced_date}} {{content}}\n'); await e.sync(); e.v.put(P, text(e).replace(/\d{4}-\d\d-\d\d/, '2020-01-02')); await e.change({ synced: {} }); await e.sync(); set(e, { html: 'two' }); assert.match(await e.sync(), / 1 updated/);
});
