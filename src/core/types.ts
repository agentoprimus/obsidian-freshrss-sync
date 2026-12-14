// Shapes of the Google Reader API objects FreshRSS returns (subset we use).
export interface GReaderItem {
	id: string; // "tag:google.com,2005:reader/item/000662975f0473e3"
	crawlTimeMsec?: string;
	timestampUsec?: string;
	published?: number; // epoch seconds
	updated?: number;
	title?: string;
	canonical?: { href: string }[];
	alternate?: { href: string; type?: string }[];
	categories?: string[];
	origin?: { streamId?: string; htmlUrl?: string; title?: string };
	summary?: { content?: string };
	content?: { content?: string };
	author?: string;
}

export interface GReaderStream {
	items: GReaderItem[];
	continuation?: string;
}

/** Minimal HTTP abstraction so the core can be tested without Obsidian (plugin passes requestUrl). */
export interface HttpRequest {
	url: string;
	method: 'GET' | 'POST';
	headers?: Record<string, string>;
	body?: string;
	contentType?: string;
}
export interface HttpResponse {
	status: number;
	text: string;
}
export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;
