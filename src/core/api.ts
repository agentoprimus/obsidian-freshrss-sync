// FreshRSS client over its Google Reader compatible API (api/greader.php).
// Docs: https://freshrss.github.io/FreshRSS/en/developers/06_GoogleReader_API.html
import type { GReaderItem, GReaderStream, HttpFn } from './types';

export class FreshRSSError extends Error {}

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

	private async get(path: string, retry = true): Promise<string> {
		if (!this.auth) await this.login();
		const res = await this.http({ url: this.base + path, method: 'GET', headers: { Authorization: `GoogleLogin auth=${this.auth}` } });
		if (res.status === 401 && retry) {
			this.auth = null;
			await this.onAuth(null);
			return this.get(path, false);
		}
		if (res.status !== 200) throw new FreshRSSError(`Request failed (HTTP ${res.status}).`);
		return res.text;
	}

	/** All user labels (tags) and folders, for the settings hint. */
	async listLabels(): Promise<{ id: string; type: string }[]> {
		const j = JSON.parse(await this.get('/reader/api/0/tag/list?output=json')) as { tags?: { id: string; type?: string }[] };
		return (j.tags ?? []).filter((t) => t.id.includes('/label/')).map((t) => ({ id: t.id.split('/label/')[1] ?? '', type: t.type ?? 'tag' }));
	}

	/** All items of one stream (starred or a label), newest first, following continuations. */
	async streamItems(streamId: string, opts: { sinceSec?: number; max?: number; onPage?: (n: number) => void } = {}): Promise<GReaderItem[]> {
		const out: GReaderItem[] = [];
		const max = opts.max ?? 5000;
		let c: string | undefined;
		for (let page = 1; page <= 100; page++) {
			const q = new URLSearchParams({ output: 'json', n: '200' });
			if (opts.sinceSec) q.set('ot', String(opts.sinceSec));
			if (c) q.set('c', c);
			const path = `/reader/api/0/stream/contents/${streamId.split('/').map(encodeURIComponent).join('/')}?${q.toString()}`;
			const j = JSON.parse(await this.get(path)) as GReaderStream;
			out.push(...(j.items ?? []));
			opts.onPage?.(out.length);
			if (!j.continuation || !j.items?.length || out.length >= max) break;
			c = j.continuation;
		}
		return out.slice(0, max);
	}

	/** Add or remove a state/label on one item (used by note commands). */
	async editTag(itemId: string, add: string[], remove: string[] = []): Promise<void> {
		if (!this.auth) await this.login();
		const tokenRes = await this.http({ url: `${this.base}/reader/api/0/token`, method: 'GET', headers: { Authorization: `GoogleLogin auth=${this.auth}` } });
		if (tokenRes.status !== 200) throw new FreshRSSError(`Request failed (HTTP ${tokenRes.status}).`);
		const body = new URLSearchParams({ T: tokenRes.text.trim(), i: itemId });
		add.forEach((a) => body.append('a', a));
		remove.forEach((r) => body.append('r', r));
		const res = await this.http({
			url: `${this.base}/reader/api/0/edit-tag`, method: 'POST', contentType: 'application/x-www-form-urlencoded',
			headers: { Authorization: `GoogleLogin auth=${this.auth}` }, body: body.toString(),
		});
		if (res.status !== 200) throw new FreshRSSError(`Request failed (HTTP ${res.status}).`);
	}
}
