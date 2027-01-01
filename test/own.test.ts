// Attacks of an outside review (2027-01-01) on "text below a note stays": records older than the note, pictures, PDFs, empty templates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncItems, ownsNote } from '../src/core/sync';
import { hashText } from '../src/core/text';
const md = (h: string) => h.replace(/<br>/g, '\n\n').replace(/<[^>]+>/g, '');
const item = (c: string, title = 'T'): any => ({ id: 'tag:google.com,2005:reader/item/000662975f0473e3', published: 1795422424, title, canonical: [{ href: 'https://e.com/p' }], categories: [], origin: { streamId: 'f', title: 'F' }, summary: { content: c }, author: 'A' });
const vault = () => { const files = new Map<string, string>(); return { files, port: { ensureFolder: async (p: string) => p, exists: async (p: string) => files.has(p), isNote: (p: string) => files.has(p), read: async (p: string) => files.get(p) ?? '', create: async (p: string, t: string) => { files.set(p, t); },
	replace: async (p: string, t: string, h: string) => { if (hashText(files.get(p)!) !== h) return false; files.set(p, t); return true; }, findNote: async (id: any, u: any) => [...files].find(([, t]) => ownsNote(t, id, u))?.[0] ?? null } as any }; };
const go = (v: any, rec: any, it: any, o: any = {}) => syncItems([it], { folder: 'F', updateMode: 'update', fileNameTemplate: '', noteTemplate: '', tagPrefix: '', ...o } as any, rec, v.port, md);
const count = (s: string, x: string) => s.split(x).length - 1;
const P = 'F/T.md';
test('F1: article grew on A, then the user edits the new part, B syncs', async () => {
	const v = vault(), A: any = {}, B: any = {};
	await go(v, A, item('10:00 start')); Object.assign(B, structuredClone(A));
	await go(v, A, item('10:00 start<br>11:00 goal<br>12:00 end'));
	const mine = v.files.get(P)!.replace('goal', '==goal=='); v.files.set(P, mine);
	await go(v, B, item('10:00 start<br>11:00 goal<br>12:00 end')); assert.equal(v.files.get(P), mine);
});
test('F2: grew on A, corrected on the server, B syncs', async () => {
	const v = vault(), A: any = {}, B: any = {};
	await go(v, A, item('10:00 start')); Object.assign(B, structuredClone(A));
	await go(v, A, item('10:00 start<br>11:00 gaol<br>12:00 end'));
	await go(v, B, item('10:00 start<br>11:00 goal<br>12:00 end')); assert.equal(count(v.files.get(P)!, '12:00 end'), 1, v.files.get(P));
});
test('F5: kept on every sync', async () => {
	const v = vault(), A: any = {}, kept = []; await go(v, A, item('one')); v.files.set(P, v.files.get(P)! + '\n---\n');
	for (let i = 0; i < 4; i++) kept.push((await go(v, A, item('two'))).kept); assert.deepEqual(kept, [0, 0, 0, 0]);
});
test('F6: two new devices, own text', async () => {
	const v = vault(), A: any = {}, B: any = {}; await go(v, A, item('one')); Object.assign(B, structuredClone(A));
	v.files.set(P, v.files.get(P)! + '\nmy words\n'); await go(v, A, item('two'));
	const a = await go(v, B, item('two')), b = await go(v, B, item('three')); assert.deepEqual([a.kept, b.updated], [0, 1]);
});
test('F7: part becomes empty', async () => {
	const v = vault(), A: any = {}, o = { noteTemplate: '{{labels}}' }, l = (...x: string[]) => ({ ...item('c'), categories: x.map((y) => 'user/-/label/' + y) });
	await go(v, A, l('a'), o); v.files.set(P, v.files.get(P)! + '\n\nmine'); await go(v, A, l(), o); assert.match(v.files.get(P)!, /mine/);
	await go(v, A, l('b'), o); assert.match(v.files.get(P)!, /^b\n\n[^]*mine/);
});
