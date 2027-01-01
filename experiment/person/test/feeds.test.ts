import { describe, expect, test } from "bun:test";
import type { FeedSource } from "../types.ts";
import {
	fetchPublicUrl,
	isBlockedHost,
	parseFeedText,
	pollFeeds,
	type FetchLike,
} from "../web.ts";

describe("web & feeds", () => {
	test("blocks private/loopback/local hosts against SSRF", () => {
		expect(isBlockedHost("localhost")).toBe(true);
		expect(isBlockedHost("127.0.0.1")).toBe(true);
		expect(isBlockedHost("10.0.0.5")).toBe(true);
		expect(isBlockedHost("192.168.1.10")).toBe(true);
		expect(isBlockedHost("172.16.0.1")).toBe(true);
		expect(isBlockedHost("169.254.169.254")).toBe(true);
		expect(isBlockedHost("::1")).toBe(true);
		expect(isBlockedHost("printer.local")).toBe(true);
		expect(isBlockedHost("example.com")).toBe(false);
		expect(isBlockedHost("hnrss.org")).toBe(false);
	});

	test("fetchPublicUrl rejects private URLs and strips HTML tags", async () => {
		await expect(
			fetchPublicUrl(
				"http://127.0.0.1:8080/secret",
				new AbortController().signal,
			),
		).rejects.toThrow("blocked_host");

		const mockFetch: FetchLike = async () =>
			new Response(
				"<html><head><title>Test &amp; Page</title><style>body{}</style></head><body><script>bad()</script><p>Hello <b>world</b></p></body></html>",
				{ headers: { "content-type": "text/html; charset=utf-8" } },
			);
		const page = await fetchPublicUrl(
			"https://example.com/article",
			new AbortController().signal,
			mockFetch,
		);
		expect(page.title).toBe("Test & Page");
		expect(page.text).toContain("Hello world");
		expect(page.text).not.toContain("bad()");
	});

	test("parses RSS 2.0, Atom, and JSON Feed formats", () => {
		const rss = `<?xml version="1.0"?><rss version="2.0"><channel>
			<item><title><![CDATA[RSS Entry]]></title><link>https://example.com/rss1</link><guid>g1</guid><description>Desc &amp; more</description><pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate></item>
		</channel></rss>`;
		const rssItems = parseFeedText(rss, "f1", "RSS Feed", 100);
		expect(rssItems).toHaveLength(1);
		expect(rssItems[0]?.title).toBe("RSS Entry");
		expect(rssItems[0]?.summary).toBe("Desc & more");

		const atom = `<feed><entry><id>e1</id><title>Atom Entry</title><link href="https://example.com/atom1"/><summary>Atom sum</summary><updated>2026-01-01T00:00:00Z</updated></entry></feed>`;
		const atomItems = parseFeedText(atom, "f2", "Atom Feed", 100);
		expect(atomItems).toHaveLength(1);
		expect(atomItems[0]?.url).toBe("https://example.com/atom1");

		const jsonFeed = JSON.stringify({
			items: [
				{
					id: "j1",
					title: "JSON Entry",
					url: "https://example.com/j1",
					content_text: "Hello JSON",
				},
			],
		});
		const jsonItems = parseFeedText(jsonFeed, "f3", "JSON Feed", 100);
		expect(jsonItems).toHaveLength(1);
		expect(jsonItems[0]?.title).toBe("JSON Entry");
	});

	test("pollFeeds deduplicates items and isolates per-feed errors", async () => {
		const feeds: FeedSource[] = [
			{
				id: "ok",
				name: "OK Feed",
				url: "https://example.com/ok.xml",
				enabled: true,
				lastCheckedAt: null,
				lastError: null,
			},
			{
				id: "bad",
				name: "Bad Feed",
				url: "https://example.com/bad.xml",
				enabled: true,
				lastCheckedAt: null,
				lastError: null,
			},
		];
		const xml = `<rss><channel><item><guid>1</guid><title>One</title><link>https://example.com/1</link></item></channel></rss>`;
		const fetcher: FetchLike = async (url) => {
			if (String(url).includes("bad"))
				return new Response("err", { status: 500 });
			return new Response(xml, { status: 200 });
		};

		const first = await pollFeeds(
			feeds,
			new Set(),
			new AbortController().signal,
			fetcher,
			1000,
		);
		expect(first.newItems).toHaveLength(1);
		expect(first.statuses.find((s) => s.id === "bad")?.error).toContain(
			"HTTP 500",
		);

		const seen = new Set(first.newItems.map((i) => i.id));
		const second = await pollFeeds(
			feeds,
			seen,
			new AbortController().signal,
			fetcher,
			2000,
		);
		expect(second.newItems).toHaveLength(0);
	});
});
