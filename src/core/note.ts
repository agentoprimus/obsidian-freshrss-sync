// Turn a FreshRSS item into template variables, a file name and the note text.
import type { GReaderItem } from './types';
import { shortId, STARRED } from './api';
import { renderTemplate, sanitizeFileName, yamlList, yamlString } from './text';

export type HtmlToMarkdown = (html: string) => string;

export const DEFAULT_NOTE_TEMPLATE = `---
title: {{title_yaml}}
url: {{url_yaml}}
feed: {{feed_title_yaml}}
author: {{author_yaml}}
labels: {{labels_yaml}}
published: {{published_date}}
freshrss_id: "{{id}}"
---
# {{title}}

[Original]({{url}}) · {{feed_title}}

{{content}}
`;

export const DEFAULT_FILENAME_TEMPLATE = '{{title}}';

/** RSS 2.0 authors often look like "mail@example.com (Jane Doe)": keep the name. */
export function cleanAuthor(a?: string): string {
	const s = (a ?? '').trim();
	const m = /^\S+@\S+\s+\((.+)\)$/.exec(s);
	return (m?.[1] ?? s).trim();
}

const dateFromSec = (s?: number) => (s ? new Date(s * 1000).toISOString().slice(0, 10) : '');
const dateFromMs = (ms?: string) => (ms && /^\d+$/.test(ms) ? new Date(Number(ms)).toISOString().slice(0, 10) : '');

/** User labels and folders on the item (not system states like reading-list/starred/read). */
export function itemLabels(item: GReaderItem): string[] {
	return (item.categories ?? [])
		.filter((c) => c.includes('/label/'))
		.map((c) => c.split('/label/')[1] ?? '')
		.filter((l) => l !== '' && l !== 'Uncategorized');
}

export function itemVariables(item: GReaderItem, htmlToMd: HtmlToMarkdown, tagPrefix = ''): Record<string, string> {
	const url = item.canonical?.[0]?.href || item.alternate?.[0]?.href || '';
	const html = item.content?.content || item.summary?.content || '';
	const labels = itemLabels(item);
	const tags = labels.map((l) => tagPrefix + l.trim().replace(/\s+/g, '-'));
	const title = (item.title || '').trim() || 'Untitled';
	const feedTitle = item.origin?.title ?? '';
	const published = dateFromSec(item.published);
	return {
		id: shortId(item.id),
		item_id: item.id,
		title,
		title_yaml: yamlString(title),
		url,
		url_yaml: yamlString(url),
		domain: (/^https?:\/\/([^/]+)/i.exec(url)?.[1] ?? '').replace(/^www\./, ''),
		feed_title: feedTitle,
		feed_title_yaml: yamlString(feedTitle),
		feed_url: item.origin?.htmlUrl ?? '',
		author: cleanAuthor(item.author),
		author_yaml: yamlString(cleanAuthor(item.author)),
		labels: labels.join(', '),
		labels_yaml: yamlList(labels),
		tags: tags.map((t) => '#' + t).join(' '),
		tags_yaml: yamlList(tags),
		first_label: labels[0] ?? '',
		is_starred: (item.categories ?? []).includes(STARRED) ? 'true' : 'false',
		published_date: published,
		published_year: published.slice(0, 4),
		published_month: published.slice(0, 7),
		crawled_date: dateFromMs(item.crawlTimeMsec),
		content: html ? htmlToMd(html).trim() : '',
		content_html: html,
		synced_date: new Date().toISOString().slice(0, 10),
	};
}

export function noteFileName(vars: Record<string, string>, fileNameTemplate: string): string {
	return sanitizeFileName(renderTemplate(fileNameTemplate || DEFAULT_FILENAME_TEMPLATE, vars)) + '.md';
}

export function noteText(vars: Record<string, string>, noteTemplate: string): string {
	// Collapse the gaps empty variables leave behind, but not blank lines inside code blocks.
	return renderTemplate(noteTemplate || DEFAULT_NOTE_TEMPLATE, vars)
		.split(/(^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[ \t]*$)/m)
		.map((part, i) => (i % 2 ? part : part.replace(/\n{3,}/g, '\n\n')))
		.join('');
}

/** Cheap change detector for "update the note" mode: content, title and labels. */
export function itemFingerprint(item: GReaderItem): string {
	const s = [item.title ?? '', item.content?.content ?? item.summary?.content ?? '', itemLabels(item).join('|'), String(item.updated ?? '')].join('\u0000');
	let h = 5381;
	for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
	return (h >>> 0).toString(16);
}
