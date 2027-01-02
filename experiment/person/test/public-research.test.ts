import { expect, test } from "bun:test";
import type { CodexTurn } from "../../../runtime/agenda/web-research.ts";
import { sourceUrls } from "../delegated-research.ts";
import { createPersonWebWriter } from "../public-research.ts";

const today = () => "2027-01-02";
const goal = "港の隣の青葉館の閉館は何時？";
const first = {
	name: "市立青葉館",
	conclusion: "港のそばで17時閉館。",
	url: "https://example.org/city",
};
const second = {
	name: "青葉館別館",
	conclusion: "山側で19時閉館。",
	url: "https://example.org/hill",
};
const conflict = { reason: "同名の施設で時刻が異なる", first, second };
const base = {
	title: "閉館時刻",
	summary: ["市立なら17時です。", "別館なら19時です。"],
	markdown: "市立青葉館は港のそばで17時閉館。青葉館別館は山側で19時閉館。",
	sources: [first, second].map(({ name, url }) => ({ title: name, url })),
	conflict,
};
const answer = (data: unknown, searches = 1) => ({
	text: JSON.stringify(data),
	searches,
	usage: null,
});

test("a resolved reading uses one search turn and citations come only from the structured list", async () => {
	const stages: string[] = [];
	const writer = createPersonWebWriter({
		today,
		search: async (prompt) => {
			expect(prompt).toContain(goal);
			expect(prompt).toContain("列挙");
			expect(prompt).toContain(today());
			return answer({
				...base,
				markdown:
					base.markdown + "\n## 出典\n- [偽](https://example.org/other)",
				sources: [
					{ title: "公開[情報]\n公式", url: first.url },
					...base.sources,
					{ title: "内部", url: "http://localhost/private" },
					{ title: "認証", url: "https://user:pass@example.org/" },
				],
				conflict: null,
			});
		},
		review: async () => answer({ choice: "first" }, 0),
		record: (stage) => stages.push(stage),
	});
	const note = await writer(goal);
	expect(stages).toEqual(["search"]);
	expect(note.summary).toBe(base.summary.join(" "));
	expect(sourceUrls(note.markdown)).toEqual([first.url, second.url]);
	expect(note.markdown).not.toContain("偽");
	expect(note.markdown).not.toContain("localhost");
	expect(note.markdown).not.toContain("user:pass");
});

test("a plausible URL without a search or with no public evidence cannot be published", async () => {
	for (const result of [
		answer(base, 0),
		answer({ ...base, sources: [] }),
		answer({ ...base, sources: [{ title: "内部", url: "http://127.0.0.1/" }] }),
	]) {
		let reviews = 0;
		const writer = createPersonWebWriter({
			today,
			search: async () => result,
			review: async () => {
				reviews++;
				return answer({ choice: "first" });
			},
		});
		await expect(writer(goal)).rejects.toThrow("research_");
		expect(reviews).toBe(0);
	}
});

test("a reviewer needs different answers and two distinct cited sources", async () => {
	let reviews = 0;
	for (const alternative of [
		{ ...second, name: first.name },
		{ ...second, url: "https://example.org/uncited" },
		{ ...second, url: first.url + "#time" },
		{ ...second, conclusion: first.conclusion },
		{ ...second, url: "" },
		{ ...second, name: null },
	]) {
		const writer = createPersonWebWriter({
			today,
			search: async () =>
				answer({
					...base,
					sources: [
						...base.sources,
						{ title: "同資料", url: first.url + "#time" },
					],
					conflict: { ...conflict, second: alternative },
				}),
			review: async () => {
				reviews++;
				return answer({ choice: "first" }, 0);
			},
		});
		expect((await writer(goal)).summary).toBe(base.summary.join(" "));
	}
	expect(reviews).toBe(0);
});

test("the reviewer can select a sourced reading once but cannot rewrite evidence", async () => {
	for (const choice of ["first", "second"] as const) {
		const prompts: string[] = [];
		const stages: string[] = [];
		const writer = createPersonWebWriter({
			today,
			search: async () => answer(base),
			review: async (prompt) => {
				prompts.push(prompt);
				return answer({ choice }, 0);
			},
			record: (stage) => stages.push(stage),
		});
		const result = await writer(goal);
		expect(stages).toEqual(["search", "review"]);
		expect(prompts[0]).toContain(goal);
		expect(prompts[0]).toContain(base.markdown);
		expect(result.summary).toContain(conflict[choice].conclusion);
		expect(result.markdown).toContain(base.markdown);
		expect(sourceUrls(result.markdown)).toEqual([first.url, second.url]);
	}
});

test("unresolved, malformed and unavailable reviews leave both readings intact", async () => {
	const reviews: CodexTurn[] = [
		async () => answer({ choice: "unresolved" }, 0),
		async () => answer({ choice: "first", summary: "20時" }, 0),
		async () => {
			throw Error("unavailable");
		},
	];
	for (const review of reviews) {
		const writer = createPersonWebWriter({
			today,
			search: async () => answer(base),
			review,
		});
		const result = await writer(goal);
		expect(result.summary).toBe(base.summary.join(" "));
		expect(result.markdown).toStartWith(base.markdown);
	}
});

test("cancelling a review cancels the whole request even if the reviewer ignores abort", async () => {
	const controller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const writer = createPersonWebWriter({
		today,
		search: async () => answer(base),
		review: () => {
			entered.resolve();
			return new Promise(() => {});
		},
	});
	const work = writer(goal, undefined, controller.signal);
	await entered.promise;
	controller.abort(new Error("withdrawn"));
	await expect(work).rejects.toThrow("withdrawn");
});
