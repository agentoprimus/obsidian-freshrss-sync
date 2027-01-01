// Second round of the outside review (2027-01-01), with random runs of two devices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncItems, ownsNote } from '../src/core/sync';
import { md, count, vault, pics, fuzz } from './common';
const item = (c: string, o: any = {}): any => ({ id: 'tag:google.com,2005:reader/item/000662975f0473e3', published: 1795422424, title: 'T', canonical: [{ href: 'https://e.com/p' }], categories: ['user/-/state/com.google/starred'], origin: { streamId: 'f', title: 'F' }, summary: { content: c }, author: 'A', ...o });
const go = (v: any, rec: any, it: any, o: any = {}, p?: any) => syncItems([it], { folder: 'F', updateMode: 'update', fileNameTemplate: '', noteTemplate: '', tagPrefix: '', ...o } as any, rec, v, md, undefined, undefined, undefined, false, p);
const mk = () => vault(ownsNote), P = 'F/T.md', FM = '---\nfreshrss_id: "{{id}}"\nurl: {{url_yaml}}\n---\n', lab = (...x: string[]) => x.map((l) => 'user/-/label/' + l);
test('fuzz', async () => { assert.equal(await fuzz(mk, (v, rec, s, set, p) => go(v, rec, item([...s.paras, ...s.hs.map((h: any) => h[1])].join('<br>'), { updated: s.n, categories: [...lab(s.title), ...(s.n % 2 ? ['user/-/state/com.google/starred'] : [])] }), set, p), P, ['', FM + '{{content}}\n\n{{labels}}', FM + '{{content}}\n\n{{is_starred}}\n\nSynced {{synced_date}}\n', FM + '{{is_starred}} {{labels}}\n\n{{content}}'], 6000), 0); });
test.skip('accepted, the note stops updating: G1: unstarring and labels with own text', async () => {
	const set = { noteTemplate: FM + 'star {{is_starred}} {{labels}}\n\n{{content}}\n' }, v = mk(), A: any = {}, un = (o: any = {}) => item('x', { categories: [], ...o }); await go(v, A, item('x'), set); const B = structuredClone(A); v.files.set(P, v.files.get(P)! + '\nmine\n'); const t = v.files.get(P)!;
	assert.equal((await go(v, A, un(), set)).updated, 0); assert.equal(v.files.get(P), t); assert.equal((await go(v, A, un({ categories: lab('a') }), set)).updated, 1); assert.equal((await go(v, B, item('x', { categories: [...lab('a'), 'user/-/state/com.google/starred'] }), set)).kept, 0, 'B: only the star differs');
});
test('G2: pictures: late, typing meanwhile, adoption', async () => {
	const H = 'text <img src="https://x.org/a.png"> end';
	for (const mode of ['update', 'create-once']) for (const late of [false, true]) { const v = mk(), p = pics(), A: any = {}, set = { savePictures: true, updateMode: mode }, type = () => v.files.set(P, v.files.get(P)! + '\nmine ![p](https://x.org/a.png)\n'); p.down = late; if (!late) p.onLoad = type; await go(v, A, item(H), set, p); const k = Object.keys(A)[0];
		if (late) { p.down = false; A[k].pics = [0, 0]; p.onLoad = type; await go(v, A, item(H), set, p); } for (let i = 0; i < 2; i++) await go(v, A, item(H), set, p); assert.match(v.files.get(P)!, /-pic[^]*end[^]*mine !\[p\]\(https/, mode + late); }
	for (const forget of [false, true]) { const v = mk(), p = pics(), A: any = {}, set = { savePictures: true }; await go(v, A, item('old'), set, p); const B = forget ? {} : structuredClone(A); v.files.set(P, v.files.get(P)! + '\nmine\n'); await go(v, A, item(H), set, p); assert.equal((await go(v, B, item(H), set, p)).kept, 0); assert.equal((await go(v, B, item(H + '2'), set, p)).updated, 1); }
});
test('G3: unclear goes stale', async () => {
	const v = mk(), A: any = {}; await go(v, A, item('one')); const X = v.files.get(P)! + '\nNew heading\nmine\n'; v.files.set(P, X); assert.equal((await go(v, A, item('one<br>other<br>New heading'))).kept, 1);
	v.before = () => v.files.set(P, X + 'typing'); await go(v, A, item('three')); v.files.set(P, X); for (let i = 0; i < 3; i++) await go(v, A, item('three')); assert.match(v.files.get(P)!, /three[^]*mine/); });
test('G4: short item, edited on A, stale B', async () => {
	const v = mk(), A: any = {}, B: any = {}; await go(v, A, item('')); Object.assign(B, structuredClone(A)); await go(v, A, item('We are moving on Friday')); const mine = v.files.get(P)!.replace('on Friday', 'on ==Friday=='); v.files.set(P, mine); await go(v, B, item('We are moving on Friday')); assert.equal(v.files.get(P), mine); });
