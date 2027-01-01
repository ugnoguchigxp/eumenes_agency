import type { FeedItem, FeedSource } from "./types.ts";

const MAX_FETCH_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 12_000;
const FETCH_TIMEOUT_MS = 15_000;

export const DEFAULT_FEEDS: readonly {
	readonly name: string;
	readonly url: string;
}[] = [
	{ name: "Hacker News", url: "https://hnrss.org/frontpage" },
	{ name: "Hatena Bookmark IT", url: "https://b.hatena.ne.jp/hotentry/it.rss" },
	{ name: "NHK News", url: "https://www.nhk.or.jp/rss/news/cat0.xml" },
];

export type FetchLike = (
	input: string | URL,
	init?: RequestInit,
) => Promise<Response>;

function isPrivateIpv4(host: string): boolean {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
	if (!match) return false;
	const a = Number(match[1]);
	const b = Number(match[2]);
	if (a === 10 || a === 127 || a === 0) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}

/** Reject loopback, link-local, local domains, and RFC1918 / ULA private addresses. */
export function isBlockedHost(hostname: string): boolean {
	const host = hostname
		.replace(/^\[|\]$/gu, "")
		.toLowerCase()
		.trim();
	if (!host) return true;
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	) {
		return true;
	}
	if (isPrivateIpv4(host)) return true;
	if (host === "::1" || host === "::" || host === "0:0:0:0:0:0:0:1") {
		return true;
	}
	if (host.startsWith("::ffff:")) {
		return isBlockedHost(host.slice("::ffff:".length));
	}
	if (
		host.startsWith("fc") ||
		host.startsWith("fd") ||
		host.startsWith("fe80:")
	) {
		return true;
	}
	return false;
}

export function decodeEntities(input: string): string {
	return input
		.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, "$1")
		.replace(/&amp;/gu, "&")
		.replace(/&lt;/gu, "<")
		.replace(/&gt;/gu, ">")
		.replace(/&quot;/gu, '"')
		.replace(/&#39;|&apos;/gu, "'")
		.replace(/&nbsp;/gu, " ")
		.replace(/&#(\d+);/gu, (_, n) => {
			const code = Number(n);
			return Number.isFinite(code) && code > 0 && code < 0x110000
				? String.fromCodePoint(code)
				: "";
		})
		.replace(/&#x([0-9a-fA-F]+);/gu, (_, hex) => {
			const code = Number.parseInt(hex, 16);
			return Number.isFinite(code) && code > 0 && code < 0x110000
				? String.fromCodePoint(code)
				: "";
		});
}

function stripTags(html: string): string {
	return decodeEntities(
		html
			.replace(/<script[\s\S]*?<\/script>/giu, " ")
			.replace(/<style[\s\S]*?<\/style>/giu, " ")
			.replace(/<noscript[\s\S]*?<\/noscript>/giu, " ")
			.replace(/<[^>]+>/gu, " "),
	)
		.replace(/\s+/gu, " ")
		.trim();
}

function validatePublicUrl(rawUrl: string): URL {
	let url: URL;
	try {
		url = new URL(rawUrl.trim());
	} catch {
		throw new Error(`invalid_url: ${rawUrl}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`unsupported_protocol: ${url.protocol}`);
	}
	if (isBlockedHost(url.hostname)) {
		throw new Error(`blocked_host: ${url.hostname}`);
	}
	return url;
}

async function readTextCapped(
	res: Response,
	maxBytes: number,
): Promise<string> {
	const reader = res.body?.getReader();
	if (!reader) return (await res.text()).slice(0, maxBytes);
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (total < maxBytes) {
		const { done, value } = await reader.read();
		if (done) break;
		const remaining = maxBytes - total;
		if (value.byteLength > remaining) {
			chunks.push(value.subarray(0, remaining));
			total += remaining;
			await reader.cancel();
			break;
		}
		chunks.push(value);
		total += value.byteLength;
	}
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

export async function fetchPublicUrl(
	rawUrl: string,
	signal: AbortSignal,
	fetcher: FetchLike = fetch,
): Promise<{
	readonly url: string;
	readonly title: string;
	readonly text: string;
}> {
	const url = validatePublicUrl(rawUrl);
	const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const combined = AbortSignal.any([signal, timeoutSignal]);
	const res = await fetcher(url.toString(), {
		signal: combined,
		redirect: "follow",
		headers: {
			"user-agent": "eumenes-person-experiment/0.1",
			accept:
				"text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5",
		},
	});
	if (res.url) validatePublicUrl(res.url);
	if (!res.ok) {
		throw new Error(`fetch_http_${res.status}`);
	}
	const raw = await readTextCapped(res, MAX_FETCH_BYTES);
	const contentType = res.headers.get("content-type") ?? "";
	const isHtml =
		contentType.includes("html") || /<html[\s>]/iu.test(raw.slice(0, 500));
	if (!isHtml) {
		return {
			url: res.url || url.toString(),
			title: url.hostname + url.pathname,
			text: raw.trim().slice(0, MAX_TEXT_CHARS),
		};
	}
	const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(raw);
	const title = titleMatch ? stripTags(titleMatch[1] ?? "") : url.toString();
	return {
		url: res.url || url.toString(),
		title: title.slice(0, 160),
		text: stripTags(raw).slice(0, MAX_TEXT_CHARS),
	};
}

function xmlTag(block: string, tag: string): string {
	const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "iu");
	const m = re.exec(block);
	return m ? decodeEntities(m[1] ?? "").trim() : "";
}

function xmlAttr(block: string, tag: string, attr: string): string {
	const re = new RegExp(`<${tag}\\s[^>]*${attr}="([^"]+)"`, "iu");
	const m = re.exec(block);
	return m ? decodeEntities(m[1] ?? "").trim() : "";
}

function parseDate(raw: string): number | null {
	if (!raw) return null;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : null;
}

function makeItemId(feedId: string, rawKey: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(`${feedId}:${rawKey}`);
	return `fi-${hasher.digest("hex").slice(0, 12)}`;
}

/** Parses RSS 2.0, Atom, or JSON Feed text into normalized FeedItem entries. */
export function parseFeedText(
	raw: string,
	feedId: string,
	feedName: string,
	fetchedAt: number = Date.now(),
): FeedItem[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];

	// JSON Feed
	if (trimmed.startsWith("{")) {
		try {
			const data = JSON.parse(trimmed) as {
				items?: {
					id?: unknown;
					title?: unknown;
					url?: unknown;
					content_text?: unknown;
					content_html?: unknown;
					summary?: unknown;
					date_published?: unknown;
				}[];
			};
			if (!Array.isArray(data.items)) return [];
			return data.items
				.slice(0, 30)
				.map((item) => {
					const url = typeof item.url === "string" ? item.url : "";
					const title =
						typeof item.title === "string" ? item.title.trim() : url;
					if (!title) return null;
					const summaryRaw =
						typeof item.summary === "string"
							? item.summary
							: typeof item.content_text === "string"
								? item.content_text
								: typeof item.content_html === "string"
									? item.content_html
									: "";
					const rawId =
						typeof item.id === "string" && item.id ? item.id : url || title;
					return {
						id: makeItemId(feedId, rawId),
						feedId,
						feedName,
						title: title.slice(0, 200),
						url,
						summary: stripTags(summaryRaw).slice(0, 400),
						publishedAt:
							typeof item.date_published === "string"
								? parseDate(item.date_published)
								: null,
						fetchedAt,
						read: false,
					} as FeedItem;
				})
				.filter((x): x is FeedItem => x !== null);
		} catch {
			return [];
		}
	}

	const items: FeedItem[] = [];

	// RSS 2.0 <item>
	for (const match of trimmed.matchAll(
		/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/giu,
	)) {
		const block = match[1] ?? "";
		const title = stripTags(xmlTag(block, "title"));
		const link = xmlTag(block, "link");
		const guid = xmlTag(block, "guid");
		const desc =
			xmlTag(block, "description") || xmlTag(block, "content:encoded");
		const pub = xmlTag(block, "pubDate") || xmlTag(block, "dc:date");
		if (!title && !link) continue;
		items.push({
			id: makeItemId(feedId, guid || link || title),
			feedId,
			feedName,
			title: (title || link).slice(0, 200),
			url: link,
			summary: stripTags(desc).slice(0, 400),
			publishedAt: parseDate(pub),
			fetchedAt,
			read: false,
		});
		if (items.length >= 30) return items;
	}
	if (items.length > 0) return items;

	// Atom <entry>
	for (const match of trimmed.matchAll(
		/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/giu,
	)) {
		const block = match[1] ?? "";
		const title = stripTags(xmlTag(block, "title"));
		const link = xmlAttr(block, "link", "href") || xmlTag(block, "link");
		const id = xmlTag(block, "id");
		const summary = xmlTag(block, "summary") || xmlTag(block, "content");
		const pub = xmlTag(block, "published") || xmlTag(block, "updated");
		if (!title && !link) continue;
		items.push({
			id: makeItemId(feedId, id || link || title),
			feedId,
			feedName,
			title: (title || link).slice(0, 200),
			url: link,
			summary: stripTags(summary).slice(0, 400),
			publishedAt: parseDate(pub),
			fetchedAt,
			read: false,
		});
		if (items.length >= 30) return items;
	}

	return items;
}

export async function pollFeeds(
	feeds: readonly FeedSource[],
	seenIds: ReadonlySet<string>,
	signal: AbortSignal,
	fetcher: FetchLike = fetch,
	now: number = Date.now(),
): Promise<{
	readonly newItems: FeedItem[];
	readonly statuses: readonly {
		readonly id: string;
		readonly error: string | null;
	}[];
}> {
	const newItems: FeedItem[] = [];
	const statuses: { id: string; error: string | null }[] = [];

	for (const feed of feeds) {
		if (!feed.enabled) continue;
		if (signal.aborted) break;
		try {
			const url = validatePublicUrl(feed.url);
			const combined = AbortSignal.any([
				signal,
				AbortSignal.timeout(FETCH_TIMEOUT_MS),
			]);
			const res = await fetcher(url.toString(), {
				signal: combined,
				redirect: "follow",
				headers: {
					"user-agent": "eumenes-person-experiment/0.1",
					accept:
						"application/rss+xml,application/atom+xml,application/feed+json,application/xml,text/xml,application/json;q=0.9,*/*;q=0.5",
				},
			});
			if (res.url) validatePublicUrl(res.url);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const raw = await readTextCapped(res, MAX_FETCH_BYTES);
			const parsed = parseFeedText(raw, feed.id, feed.name, now);
			for (const item of parsed) {
				if (!seenIds.has(item.id)) newItems.push(item);
			}
			statuses.push({ id: feed.id, error: null });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			statuses.push({ id: feed.id, error: message });
		}
	}

	return { newItems, statuses };
}
