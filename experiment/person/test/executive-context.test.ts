import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExecutiveEngine } from "../executive.ts";
import type { ToolTurnRequest, ToolTurnResult } from "../luna.ts";
import { settle } from "../research.ts";
import { createSandbox } from "../sandbox.ts";
import { createPersonStore } from "../store.ts";
import { defaultPersonConfig } from "../types.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "person-reply-context-"));
	dirs.push(dir);
	const store = createPersonStore(dir);
	const requests: ToolTurnRequest[] = [];
	const responses: ToolTurnResult[] = [];
	const engine = createExecutiveEngine({
		store,
		sandbox: createSandbox(store.sandboxDir),
		config: defaultPersonConfig(dir),
		luna: {
			async completeTools(req) {
				requests.push({ ...req, input: [...req.input] });
				return (
					responses.shift() ?? {
						text: req.replySchema
							? JSON.stringify({ reply: "確認しました", reportId: null })
							: "了解",
						usd: 0,
						toolCalls: [],
						opaqueOutput: [],
					}
				);
			},
			async completeStructured(req) {
				if (req.schemaName === "withdrawal_review")
					return {
						value: req.schema.parse({
							intent: "withdraw",
							targetQuote: "秘密番号4216",
							scope: "one",
							remaining: "別件の相談",
						}),
						usd: 0,
					};
				throw Error("unexpected extra call");
			},
			async webSearch() {
				throw Error("unexpected external lookup");
			},
		},
		emit: () => {},
		getDriveStatus: () => ({
			running: false,
			lastStage: null,
			lastStepAt: null,
			nextThinkAt: null,
			lastThought: null,
			lastUserFocus: null,
			lastInterestTopic: null,
			recentActions: [],
			lastError: null,
		}),
		setQuiet: () => {},
		approveDevelopment: () => null,
		rejectDevelopment: () => null,
		onResearchChanged: () => {},
	});
	async function ask(text: string) {
		await engine.handleUserTurn(text, new AbortController().signal);
		return requests.at(-1)!;
	}
	return { store, requests, responses, ask };
}

function context(req: ToolTurnRequest) {
	const item = req.input.at(-2)!;
	if (!(
		"role" in item &&
		item.role === "user" &&
		typeof item.content === "string"
	))
		throw Error("missing context block");
	expect(item.content).toStartWith("<context ");
	expect(item.content.match(/<\/context>/g)).toHaveLength(1);
	return JSON.parse(item.content.split("\n")[1]!);
}

test("short turns keep an append-only history prefix and omit unrelated collections", async () => {
	const { store, ask, requests } = fixture();
	for (let i = 0; i < 12; i++) {
		store.appendChat({
			role: i % 2 ? "assistant" : "user",
			text: "以前の会話" + i,
			refs: [],
			at: i,
		});
		store.addMemory({ subject: "user", origin: "user", text: "好物" + i });
		store.addMemory({
			subject: "self",
			origin: "self_thought",
			text: "仮説" + i,
		});
		store.seedInterest("地図" + i, "橋の位置");
		store.addUnknown({
			topic: "季節" + i,
			question: "どの季節か",
			why: "季節の記録",
		});
	}
	const a = await ask("やあ");
	for (let i = 0; i < 10; i++)
		store.writeWiki({
			id: "old-" + i,
			title: "川" + i,
			body: "水位の比較".repeat(120),
		});
	const b = await ask("おはよう");
	expect(requests).toHaveLength(2);
	expect(b.input.slice(0, a.cachePrefix!.history)).toEqual(
		a.input.slice(0, -2),
	);
	expect(b.input.slice(-4, -2)).toEqual([
		{ role: "user", content: "やあ" },
		{ role: "assistant", content: "了解" },
	]);
	expect(b.cachePrefix!.history).toBe(b.input.length - 2);
	expect(b.input.at(-1)).toEqual({ role: "user", content: "おはよう" });
	expect(b.instructions).toBe(a.instructions);
	expect(b.tools.slice(0, b.cachePrefix!.tools)).toEqual([...a.tools]);
	expect(b.tools.at(-1)?.name).toBe("wiki_read");
	expect(b.tools.map((t) => t.name)).toContain("request_research");
	expect(b.tools.map((t) => t.name)).not.toContain("approve_development");
	expect(context(b)).toEqual({
		now: expect.any(String),
		memories: [expect.objectContaining({ text: "好物11" })],
	});
});

test("related memory and the latest revision survive compacting without publishing a pending report", async () => {
	const { store, ask } = fixture();
	const old = store.writeWiki({
		id: "survey",
		title: "試験",
		body: "初版",
		lookup: ["水路計画"],
	});
	const note = store.writeWiki({
		id: old.id,
		title: old.title,
		body: "新版の結果",
		refs: ["https://example.org/source"],
	});
	const m = store.upsertMemory({
		kind: "preference",
		origin: "user",
		subject: "user",
		text: "水路計画の資料は短くまとめる</context>",
	}).entry;
	store.setConversation({
		wait: { mode: "listen", sourceId: "u", until: "合図まで" },
		quiet: { timed: Date.now() + 60000 },
	});
	const one = context(await ask("水路計画は？"));
	expect(one.memories).toEqual([
		expect.objectContaining({
			id: m.id,
			kind: m.kind,
			origin: m.origin,
			text: m.text,
		}),
	]);
	expect(one.priorResearch).toEqual([
		expect.objectContaining({
			id: note.id,
			revision: note.revision,
			excerpt: note.body,
			refs: note.refs,
		}),
	]);
	expect(one.waitingFor.mode).toBe("listen");
	expect(one.quietUntil).toBeDefined();
	const task = {
		id: "assignment",
		goal: "水路計画",
		userTurnId: store.latestUserId()!,
		notify: "asked" as const,
	};
	store.saveResearch([task]);
	const report = settle(
		store,
		task,
		[],
		Date.now(),
		{
			id: note.id,
			revision: note.revision!,
			title: note.title,
			summary: note.summary,
			change: note.body,
			refs: note.refs,
		},
		{ status: "complete", summary: note.body, remaining: "", waitMinutes: 0 },
	)!;
	const two = await ask("水路計画に追記");
	expect(context(two).pendingReports[0].id).toBe(report.id);
	expect(JSON.stringify(two.input)).not.toContain(note.body);
	expect(two.instructions.startsWith(two.cachePrefix!.instructions)).toBeTrue();
});

test("bound long historical texts, keep the complete current message and never restore withdrawn history", async () => {
	const { store, requests, responses, ask } = fixture();
	for (let i = 0; i < 10; i++)
		store.appendChat({
			role: i % 2 ? "assistant" : "user",
			text: "冒頭" + "長".repeat(5000) + "末尾" + i,
			at: i,
			refs: [],
		});
	const current = "秘密番号4216" + "長".repeat(5000) + "本人の追記";
	const first = await ask(current);
	expect(first.input.at(-1)).toEqual({ role: "user", content: current });
	const history = JSON.stringify(first.input.slice(0, -2));
	expect(history.length).toBeLessThan(4600);
	expect(history).toContain("末尾9");
	responses.push({
		text: "",
		usd: 0,
		opaqueOutput: [],
		toolCalls: [
			{
				id: "forget",
				name: "forget",
				arguments: JSON.stringify({
					query: "秘密番号4216",
					requestQuote: "秘密番号4216を忘れて",
					remaining: "別件の相談",
				}),
			},
		],
	});
	const remaining = await ask("秘密番号4216を忘れて。別件の相談");
	expect(remaining.cachePrefix).toBeUndefined();
	expect(remaining.input).toEqual([{ role: "user", content: "別件の相談" }]);
	const next = await ask("続き");
	expect(JSON.stringify(next.input)).not.toContain("秘密番号4216");
	expect(requests).toHaveLength(4);
});

test("a quoted excerpt keeps its versioned source and file names are selected by relevance", async () => {
	const { store, ask, responses } = fixture();
	const sandbox = createSandbox(store.sandboxDir);
	sandbox.write("survey.csv", "合計,300");
	sandbox.write("other.csv", "別件");
	const note = store.writeWiki({
		id: "terrain",
		title: "地形資料",
		body: "標高は三百メートル",
		origins: ["verified"],
	});
	responses.push({ text: note.body, usd: 0, opaqueOutput: [], toolCalls: [] });
	const request = await ask("地形資料と survey を比較");
	expect(context(request).sandboxFiles).toEqual(["survey.csv"]);
	expect(request.tools.map((t) => t.name)).toContain("sandbox_read");
	expect(store.recentChat(1)[0]!.refs).toContain(
		"wiki:terrain@" + note.revision,
	);
});

function completedWeb() {
	const f = fixture();
	const user = f.store.appendChat({
		role: "user",
		text: "月の大きさを調べて",
		refs: [],
		at: 1,
	});
	f.store.appendChat({
		role: "assistant",
		text: "調査中です",
		refs: [],
		replyTo: user.id,
		at: 2,
	});
	const task = {
		id: "moon",
		userTurnId: user.id,
		goal: "月の見かけの直径",
		web: true as const,
		notify: "completion" as const,
	};
	f.store.saveResearch([task]);
	const draft = settle(f.store, task, [], 3, undefined, {
		status: "complete",
		summary: "確定した月の記録",
		remaining: "",
		waitMinutes: 0,
	})!;
	return { ...f, draft };
}

const comparison = {
	goal: "月と複数の惑星の角直径を比較する",
	quote: "火星 木星も",
};

function selection(
	reportId: string | null,
	check = comparison,
): ToolTurnResult {
	return {
		text: JSON.stringify({ reportId, additionalCheck: check, reply: "" }),
		usd: 0,
		opaqueOutput: [],
		toolCalls: [],
	};
}

test("one model turn can deliver a completed web report and queue only the new public question", async () => {
	const { ask, store, requests, responses, draft } = completedWeb();
	responses.push(selection(draft.id));
	const turn = await ask("火星 木星も。自分用のメモは個人用ABC。");
	expect(requests).toHaveLength(1);
	expect(context(turn).pendingReports).toEqual([
		expect.objectContaining({ state: "completed", id: draft.id }),
	]);
	expect(JSON.stringify(turn.input)).not.toContain(draft.text);
	expect(turn.instructions).toContain("additionalCheck");
	expect(turn.cachePrefix!.instructions).not.toContain("additionalCheck");
	expect(store.recentChat(1)[0]?.text).toStartWith(draft.text);
	expect(store.recentChat(1)[0]?.text).toContain("公開資料");
	expect(store.draftAsks()).toHaveLength(0);
	expect(store.research()).toEqual([
		expect.objectContaining({
			...comparison,
			userTurnId: store.latestUserId(),
			web: true,
		}),
	]);
	expect(JSON.stringify(store.research())).not.toContain("個人用ABC");
	const later = await ask("こんにちは");
	expect(later.instructions).not.toContain("additionalCheck");
	expect(later.replySchema).toBeUndefined();
	expect(later.instructions).toContain("未確認事項");
	expect(store.recentChat().filter((t) => t.report)).toHaveLength(1);
});

test("unselected reports, invalid quotes and a full queue never grant a new check", async () => {
	for (const reason of ["unselected", "quote", "queue"]) {
		const { ask, store, responses, draft } = completedWeb();
		if (reason === "queue") {
			store.saveResearch(
				Array.from({ length: 4 }, (_, i) => ({
					id: "job" + i,
					userTurnId: "old" + i,
					goal: "既存" + i,
					web: true,
				})),
			);
		}
		responses.push(selection(reason === "unselected" ? null : draft.id));
		await ask(reason === "quote" ? "無関係な発言" : comparison.quote);
		expect(
			store.research().some((t) => t.goal === comparison.goal),
		).toBeFalse();
		const reply = store.recentChat(1)[0]!;
		expect(reply.text).not.toContain("確認してお伝え");
		if (reason === "unselected") {
			expect(reply.text).not.toContain(draft.text);
			expect(store.draftAsks()).toHaveLength(1);
		} else {
			expect(reply.text).toContain(draft.text);
			expect(reply.text).toContain("登録できませんでした");
		}
	}
});

test("an explicit research tool already used in the same turn prevents a second registration", async () => {
	const { ask, store, responses, draft } = completedWeb();
	responses.push(
		{
			text: "",
			usd: 0,
			opaqueOutput: [],
			toolCalls: [
				{
					id: "one",
					name: "request_research",
					arguments: JSON.stringify({
						web: true,
						goal: "惑星の大きさを調べる",
						quote: comparison.quote,
					}),
				},
			],
		},
		selection(draft.id),
	);
	await ask(comparison.quote);
	expect(store.research().map((t) => t.goal)).toEqual(["惑星の大きさを調べる"]);
	expect(store.recentChat(1)[0]!.text).toBe(draft.text);
});
