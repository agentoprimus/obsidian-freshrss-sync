// A made-up FreshRSS: just what the plugin asks for.
export interface Article { id: number; n: number; title: string; url: string; html: string; tags: string[]; quotes: [string, string][]; archived: boolean; created: string }
const hex = (id: number) => id.toString(16).padStart(16, '0'), STAR = 'user/-/state/com.google/starred';
export const unstarred = new Set<number>();
export const entry = (a: Article): any => ({ id: 'tag:google.com,2005:reader/item/' + hex(a.id), crawlTimeMsec: '1797000000000', published: 1795422424, updated: a.n, title: a.title, canonical: [{ href: a.url }], categories: [STAR, ...a.tags.map((t) => 'user/-/label/' + t)],
	origin: { streamId: 'f', title: 'Feed' }, summary: { content: a.html + a.quotes.map(([q, c]) => `<br>${q} ${c}`).join('') }, author: 'A' });
export const api = {
	server: 'https://w', idKey: 'freshrss_id', key: hex, fullId: (id: number): any => 'tag:google.com,2005:reader/item/' + hex(id), folder: 'W', byStatus: 'W/{{first_label}}',
	settings: { serverUrl: 'https://w', username: 'u', apiPassword: 'p', folder: 'W' } as Record<string, unknown>,
	token: 't1', per: 200,
	answer(q: any, list: Article[]): any {
		if (q.url.includes('ClientLogin')) return { text: 'SID=x\nAuth=' + api.token + '\n' };
		if (q.headers?.Authorization !== 'GoogleLogin auth=' + api.token) return { status: 401, text: '' };
		const u = new URL(q.url), item = new URLSearchParams(q.body ?? '').get('i');
		if (u.pathname.endsWith('/token')) return { text: 'T' };
		if (u.pathname.endsWith('/edit-tag')) { const a = list.find((x) => api.fullId(x.id) === item); if (a) unstarred.add(a.id); return { text: 'OK' }; }
		if (u.pathname.endsWith('/items/contents')) return { json: { items: list.filter((x) => api.fullId(x.id) === item).map(entry) } };
		const at = Number(u.searchParams.get('c') ?? 0);
		return { json: { items: list.slice(at, at + api.per).map(entry), continuation: at + api.per < list.length ? String(at + api.per) : undefined } };
	},
};
