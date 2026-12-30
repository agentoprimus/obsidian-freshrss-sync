// FreshRSS client over its Google Reader compatible API (api/greader.php).
// Docs: https://freshrss.github.io/FreshRSS/en/developers/06_GoogleReader_API.html
import type { GReaderItem, GReaderStream, HttpFn } from './types';

export class FreshRSSError extends Error {}
/** The web server does not let a label with "/" through; the other lists still work. */
export class LabelError extends FreshRSSError {}

function parseJson<T>(text: string): T {
	try { return JSON.parse(text) as T; } catch { throw new FreshRSSError('The server\'s answer does not come from the FreshRSS API. Check the server URL.'); }
}

export interface Credentials {
	serverUrl: string; // e.g. https://rss.example.com (without /api/greader.php)
	username: string;
	apiPassword: string; // the "API password" set in FreshRSS profile settings
}

export const STARRED = 'user/-/state/com.google/starred';
export const labelStream = (label: string) => `user/-/label/${label}`;

/** Item ids come as "tag:google.com,2005:reader/item/<hex>"; the hex part is stable and short. */
export function shortId(id: string): string {
	const m = /item\/([0-9a-f]+)$/i.exec(id);
	return m?.[1] ?? id;
}

export class FreshRSSClient {
	constructor(
		private http: HttpFn,
		private creds: Credentials,
		private auth: string | null,
		private onAuth: (auth: string | null) => Promise<void>
	) {}

	private get base(): string {
		return this.creds.serverUrl.replace(/\/+$/, '') + '/api/greader.php';
	}

	async login(): Promise<string> {
		const { username, apiPassword, serverUrl } = this.creds;
		if (!serverUrl || !username || !apiPassword) throw new FreshRSSError('Enter the server URL, username and API password in the settings.');
		let res;
		try {
			res = await this.http({
				url: `${this.base}/accounts/ClientLogin`, method: 'POST',
				contentType: 'application/x-www-form-urlencoded',
				body: `Email=${encodeURIComponent(username)}&Passwd=${encodeURIComponent(apiPassword)}`,
			});
		} catch (e) {
			throw new FreshRSSError(`Cannot reach ${serverUrl}: ${(e as Error).message}`);
		}
		if (res.status === 401 || res.status === 403) throw new FreshRSSError('Login failed: check the username and the API password (FreshRSS > Settings > Profile > API password), and that API access is enabled (Settings > Authentication).');
		if (res.status === 404) throw new FreshRSSError('API not found at this URL. Use the address of your FreshRSS (the page you log in on), e.g. https://rss.example.com or https://example.com/FreshRSS/p.');
		if (res.status !== 200) throw new FreshRSSError(`Login failed (HTTP ${res.status}).`);
		const m = /^Auth=(.+)$/m.exec(res.text);
		if (!m) throw new FreshRSSError('Login failed: unexpected answer from the server. Is this a FreshRSS URL?');
		this.auth = (m[1] ?? '').trim();
		await this.onAuth(this.auth);
		return this.auth;
	}

	private async get(path: string, retry = true, body?: string): Promise<string> {
		if (!this.auth) await this.login();
		const res = await this.http({ url: this.base + path, method: body ? 'POST' : 'GET', body, contentType: body ? 'application/x-www-form-urlencoded' : undefined, headers: { Authorization: `GoogleLogin auth=${this.auth}` } });
		if (res.status === 401 && retry) {
			this.auth = null;
			await this.onAuth(null);
			return this.get(path, false, body);
		}
		if (res.status !== 200) throw new FreshRSSError(`Request failed (HTTP ${res.status}).`);
		return res.text;
	}

	/** All user labels (tags) and folders, for the settings hint. */
	async listLabels(): Promise<{ id: string; type: string }[]> {
		const j = parseJson<{ tags?: { id: string; type?: string }[] }>(await this.get('/reader/api/0/tag/list?output=json'));
		return (j.tags ?? []).filter((t) => t.id.includes('/label/')).map((t) => ({ id: t.id.split('/label/')[1] ?? '', type: t.type ?? 'tag' }));
	}

	/** All items of one stream (starred or a label), newest first, following continuations. */
	async streamItems(streamId: string, opts: { sinceSec?: number; max?: number; onPage?: (n: number) => void } = {}): Promise<GReaderItem[]> {
		const out: GReaderItem[] = [];
		const max = opts.max ?? 100_000;
		let c: string | undefined;
		for (let page = 1; page <= 1000; page++) {
			const q = new URLSearchParams({ output: 'json', n: '200' });
			if (opts.sinceSec) q.set('ot', String(opts.sinceSec));
			if (c) q.set('c', c);
			// A label can contain "/": it is one piece of the path, or the server reads "Tech/AI" as "Tech".
			const label = /^user\/-\/label\/(.*)$/s.exec(streamId)?.[1];
			const stream = label === undefined ? streamId.split('/').map(encodeURIComponent).join('/') : `user/-/label/${encodeURIComponent(label)}`;
			let text;
			try { text = await this.get(`/reader/api/0/stream/contents/${stream}?${q.toString()}`); } catch (e) {
				if (label?.includes('/') && e instanceof FreshRSSError && / 40[04]\)/.test(e.message)) throw new LabelError(`Your web server does not accept the "/" in the label "${label}". Rename the label in FreshRSS, or allow encoded slashes (Apache: AllowEncodedSlashes NoDecode).`);
				throw e;
			}
			const j = parseJson<GReaderStream>(text);
			if (!Array.isArray(j?.items)) throw new FreshRSSError('The server\'s answer is not a FreshRSS article list. Check the server URL.');
			out.push(...j.items);
			opts.onPage?.(out.length);
			if (!j.continuation || j.continuation === c || !j.items.length || out.length >= max) break;
			c = j.continuation;
		}
		return out.slice(0, max);
	}

	/** One article by its full id. */
	async getItem(id: string): Promise<GReaderItem> {
		const j = parseJson<GReaderStream>(await this.get('/reader/api/0/stream/items/contents?output=json', true, `i=${encodeURIComponent(id)}`));
		const it = (j?.items ?? []).find((x) => shortId(x.id) === shortId(id));
		if (!it) throw new FreshRSSError('this article no longer exists in FreshRSS, so the note was not changed.');
		return it;
	}

	/** Add or remove a state/label on one item (used by note commands). */
	async editTag(itemId: string, add: string[], remove: string[] = []): Promise<void> {
		const token = await this.get('/reader/api/0/token'); // logs in again if the session has expired
		const body = new URLSearchParams({ T: token.trim(), i: itemId });
		add.forEach((a) => body.append('a', a));
		remove.forEach((r) => body.append('r', r));
		await this.get('/reader/api/0/edit-tag', false, body.toString());
	}
}
