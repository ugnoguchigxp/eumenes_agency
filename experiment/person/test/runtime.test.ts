import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LunaClient, ToolTurnResult } from "../luna.ts";
import { createPersonRuntime } from "../runtime.ts";
import { createSandbox } from "../sandbox.ts";
import { createPersonStore } from "../store.ts";
import { defaultPersonConfig, type DriveEvent } from "../types.ts";

function withEnv(
	fn: (ctx: {
		dir: string;
		store: ReturnType<typeof createPersonStore>;
		sandbox: ReturnType<typeof createSandbox>;
	}) => Promise<void>,
) {
	const dir = mkdtempSync(join(tmpdir(), "person-runtime-test-"));
	const store = createPersonStore(dir);
	const sandbox = createSandbox(store.sandboxDir);
	return fn({ dir, store, sandbox }).finally(() => {
		rmSync(dir, { recursive: true, force: true });
	});
}

describe("person runtime", () => {
	test("staged Drive runs [memory] -> [think] -> [curiosity]/[knowledge]/[ask] and keeps code locked until approved", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			store.appendChat({
				role: "user",
				text: "コーヒーと古地図が好きです",
				at: Date.now(),
				refs: [],
			});
			const seed = store.seedInterest(
				"街歩きと古地図",
				"ユーザーと自分の共通の入口",
			);

			const stagesSeen: string[] = [];
			const events: DriveEvent[] = [];
			let stepIndex = 0;
			let sawDevToolsInKnowledge = true;
			let knowledgeRound = 0;
			let searchCount = 0;

			let knowledgeSawOpenQuestions = false;
			let askSawOpenUnknowns = false;
			let initialUserMemId = "";

			const mockLuna: LunaClient = {
				async completeStructured(req) {
					stagesSeen.push(req.layer);
					if (req.layer === "memory") {
						return {
							value: {
								summary: "ユーザーの好みを更新し空白を記録",
								upserts: [
									{
										subject: "user",
										origin: "user",
										text: "ユーザーは浅煎りコーヒーと古地図が好き",
										replaceId: initialUserMemId || null,
										tags: ["preference"],
										refs: [],
									},
									{
										subject: "self",
										origin: "self_thought",
										text: "古地図と暗渠のつながりを調べてみたい",
										replaceId: null,
										tags: ["interest"],
										refs: [],
									},
								],
								newUnknowns: [
									{
										topic: "散歩エリア",
										question: "よく歩く街や気になる地域はどこですか？",
										why: "古地図の話題を合わせるため",
									},
								],
								resolvedUnknownIds: [],
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "think") {
						if (req.schemaName === "optional_work_relevance")
							return { value: req.schema.parse({ relevant: true }), usd: 0 };
						stepIndex++;
						const workSourceId = JSON.parse(req.prompt).latestUserId;
						if (stepIndex === 1) {
							return {
								value: {
									thought: "まずユーザーと自分の交差点の興味を広げよう",
									userFocus: "古地図とコーヒーが好きなユーザー",
									nextAction: "curiosity",
									targetInterestId: seed.node.id,
									targetKnowledgeUnknownId: null,
									goal: "user/bridgeの興味を追加する",
									workSourceId,
								} as never,
								usd: 0,
							};
						}
						if (stepIndex === 2) {
							return {
								value: {
									thought: "古地図について自由に調べてWikiにまとめよう",
									userFocus: "古地図",
									nextAction: "knowledge",
									targetInterestId: seed.node.id,
									targetKnowledgeUnknownId: null,
									goal: "古地図の暗渠事例を調べる",
									workSourceId,
								} as never,
								usd: 0,
							};
						}
						// Step 3: even if [think] picks "dev" with no approval, code redirects to [ask].
						return {
							value: {
								thought: "コードを書きたいが未承認なので提案と質問に回る",
								userFocus: "コーヒーの好みをもっと知りたい",
								workSourceId,
								nextAction: "dev",
								targetInterestId: seed.node.id,
								targetKnowledgeUnknownId: null,
								goal: "質問と開発提案を事前作成する",
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "curiosity") {
						return {
							value: {
								interpretation: "ユーザーの好きな古地図と自分の好奇心が重なる",
								spawns: [
									{
										topic: "暗渠沿いの純喫茶マップ",
										why: "コーヒーと古地図の両方にまたがる",
										axis: "bridge",
										derivedFrom: seed.node.id,
										origin: "hypothesis",
									},
								],
								updates: [],
								knowledgeUnknownTriages: [],
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "ask") {
						askSawOpenUnknowns =
							req.prompt.includes("よく歩く街や気になる地域");
						return {
							value: {
								reason: "好みを深掘りする質問と開発許可案を準備",
								drafts: [
									{
										kind: "question",
										topic: "好きなコーヒー",
										text: "コーヒーは浅煎りと深煎りなど、どんな味わいが好みですか？",
										whyForUser: "もっと好みを理解するため",
										origin: "hypothesis",
										refs: [],
									},
								],
								devProposal: {
									title: "地図カーブ可視化スクリプト",
									goal: "古地図のカーブデータをJSONで比較する",
									plan: "curve.ts を書いて実行する",
								},
							} as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_editorial"
					) {
						return {
							value: {
								reflection: "水路跡が道のカーブに残る知見は独立ノートに値する",
								decision: "new_note",
								reason: "公園メモとは別トピックの調査知見",
								targetWikiId: null,
								newTopicId: "old-map-curves",
								newTitle: "古地図と暗渠メモ",
								relatedWikiIds: ["park-seed"],
								whatToInclude: ["水路の跡が道のカーブとして残る"],
								whatToOmit: ["細かな地名一覧"],
								newUnknowns: [],
								resolvedUnknownIds: [],
								dismissedUnknowns: [],
							} as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_note_draft"
					) {
						return {
							value: {
								title: "古地図と暗渠メモ",
								summary: "水路の跡が道のカーブとして残る。",
								body: "水路の跡が道のカーブとして残ることがある。",
								tags: ["古地図", "暗渠"],
								origins: ["web"],
								refs: ["https://example.com/map"],
								openQuestions: ["大正地図でも確認できるか？"],
								append: false,
							} as never,
							usd: 0,
						};
					}
					throw new Error(`unexpected structured layer: ${req.layer}`);
				},

				async completeTools(req) {
					stagesSeen.push(req.layer);
					if (req.layer === "knowledge") {
						knowledgeSawOpenQuestions = JSON.stringify(req.input).includes(
							"暗渠と公園の境界",
						);
						sawDevToolsInKnowledge = req.tools.some(
							(t) =>
								t.name === "sandbox_write" ||
								t.name === "sandbox_run" ||
								t.name === "wiki_write",
						);
						knowledgeRound++;
						if (knowledgeRound === 1) {
							return {
								text: "",
								toolCalls: [
									{
										id: "k1",
										name: "web_search",
										arguments: JSON.stringify({
											query: "tokyo old map underground river curves",
										}),
									},
									{
										id: "k2",
										name: "web_search",
										arguments: JSON.stringify({
											query: "tokyo old map underground river curve",
										}),
									},
								],
								opaqueOutput: [],
								usd: 0,
							} satisfies ToolTurnResult;
						}
						return {
							text: "調査完了。",
							toolCalls: [],
							opaqueOutput: [],
							usd: 0,
						};
					}
					throw new Error(`unexpected tool layer: ${req.layer}`);
				},

				async webSearch() {
					searchCount++;
					return {
						summary: "old map summary",
						sources: [{ title: "Map", url: "https://example.com/map" }],
					};
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: (ev) => events.push(ev),
			});

			// Seed an initial user memory (to be superseded by [memory]) and an open Wiki question.
			initialUserMemId = store.addMemory({
				subject: "user",
				origin: "user",
				text: "ユーザーはコーヒーが好き",
			}).id;
			store.writeWiki({
				id: "park-seed",
				title: "細長い公園のメモ",
				body: "カーブしている。",
				origins: ["self_thought"],
				openQuestions: ["暗渠と公園の境界は一致するか？"],
			});

			// Step 1: [memory] -> [think] -> [curiosity]
			await runtime.drive.step(new AbortController().signal);
			expect(store.userMemories()).toHaveLength(1);
			expect(store.userMemories()[0]?.text).toContain("浅煎りコーヒー");
			expect(store.selfMemories()).toHaveLength(1);
			expect(store.openUnknowns()).toHaveLength(1);
			expect(
				store
					.listInterests()
					.some(
						(i) => i.topic === "暗渠沿いの純喫茶マップ" && i.axis === "bridge",
					),
			).toBe(true);

			// Step 2: [think] -> [knowledge] (no sandbox write/run, duplicate search blocked)
			await runtime.drive.step(new AbortController().signal);
			expect(knowledgeSawOpenQuestions).toBe(true);
			expect(sawDevToolsInKnowledge).toBe(false);
			expect(searchCount).toBe(1);
			expect(store.readWiki("old-map-curves")?.origins).toEqual(["web"]);
			expect(store.readWiki("old-map-curves")?.refs).toContain(
				"wiki:park-seed",
			);
			expect(store.readWiki("old-map-curves")?.openQuestions).toEqual([
				"大正地図でも確認できるか？",
			]);
			expect(
				events.some(
					(e) =>
						e.type === "drive_tool" &&
						e.stage === "knowledge" &&
						e.name === "web_search" &&
						e.blocked === true,
				),
			).toBe(true);

			// Step 3: [think] tries "dev" with no approval -> redirected to [ask]
			await runtime.drive.step(new AbortController().signal);
			expect(askSawOpenUnknowns).toBe(true);
			expect(sandbox.list()).toEqual([]);
			expect(store.listDevProposals()).toHaveLength(1);
			expect(store.listDevProposals()[0]?.status).toBe("pending");
			expect(store.draftAsks().some((a) => a.kind === "question")).toBe(true);
			expect(
				store
					.draftAsks()
					.some((a) => a.proposalId === store.listDevProposals()[0]?.id),
			).toBe(true);
			expect(stagesSeen).toContain("memory");
			expect(stagesSeen).toContain("think");
			expect(stagesSeen).toContain("curiosity");
			expect(stagesSeen).toContain("knowledge");
			expect(stagesSeen).toContain("ask");
			expect(stagesSeen).not.toContain("dev");
		});
	});

	test("approving a dev proposal runs [dev], completes it, and rejecting drops linked ask", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			const p1 = store.proposeDevelopment({
				title: "分布シミュレーション",
				goal: "mean を計算する",
				plan: "exp.ts を書いて実行",
			}).proposal!;
			const p2 = store.proposeDevelopment({
				title: "音声合成テスト",
				goal: "波形生成",
				plan: "synth.ts",
			}).proposal!;
			const p2Ask = store.enqueueAsk({
				kind: "proposal",
				topic: "開発許可: 音声合成テスト",
				text: "波形生成してよいか",
				whyForUser: "承認依頼",
				origin: "hypothesis",
				proposalId: p2.id,
			}).ask!;

			let devRound = 0;
			const events: DriveEvent[] = [];
			const mockLuna: LunaClient = {
				async completeStructured(req) {
					if (req.layer === "think") {
						return {
							value: {
								thought: "承認済みの開発を進めよう",
								userFocus: "承認済み実験",
								nextAction: "dev",
								targetInterestId: null,
								targetKnowledgeUnknownId: null,
								goal: p1.title,
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							summary: "",
							upserts: [],
							newUnknowns: [],
							resolvedUnknownIds: [],
						} as never,
						usd: 0,
					};
				},
				async completeTools(req) {
					if (req.layer === "dev") {
						devRound++;
						if (devRound === 1) {
							return {
								text: "",
								toolCalls: [
									{
										id: "d1",
										name: "sandbox_write",
										arguments: JSON.stringify({
											proposalId: p1.id,
											path: "exp.ts",
											content: 'console.log("mean=0.01");',
										}),
									},
									{
										id: "d2",
										name: "sandbox_run",
										arguments: JSON.stringify({
											proposalId: p1.id,
											path: "exp.ts",
										}),
									},
									{
										id: "d3",
										name: "complete_development",
										arguments: JSON.stringify({
											proposalId: p1.id,
											summary: "mean=0.01 を確認",
											files: ["exp.ts"],
										}),
									},
								],
								opaqueOutput: [],
								usd: 0,
							};
						}
						return {
							text: "開発完了。",
							toolCalls: [],
							opaqueOutput: [],
							usd: 0,
						};
					}
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async webSearch() {
					return { summary: "", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: (ev) => events.push(ev),
			});

			runtime.rejectDevelopment(p2.id, "今は不要");
			expect(store.getDevProposal(p2.id)?.status).toBe("rejected");
			const staleEval = await runtime.executive.evaluateAsk(
				p2Ask,
				{
					quietUntil: null,
					userTyping: false,
					foregroundBusy: false,
					lastProactiveAt: null,
					lastAgentSpokeAt: null,
					unansweredProactive: 0,
				},
				new AbortController().signal,
			);
			expect(staleEval).toEqual({
				status: "dropped",
				reason: "proposal_already_resolved",
			});

			runtime.approveDevelopment(p1.id);
			await runtime.drive.step(new AbortController().signal);
			expect(sandbox.list()).toEqual(["exp.ts"]);
			expect(store.getDevProposal(p1.id)?.status).toBe("completed");
			expect(events.some((e) => e.type === "dev_completed")).toBe(true);
		});
	});

	test("foreground user turn preempts in-flight Drive, sees user/self memory & Wiki, and Drive resumes", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			store.addMemory({
				subject: "user",
				origin: "user",
				text: "ユーザーは静かなカフェを好む",
			});
			store.writeWiki({
				id: "old-maps",
				title: "古地図の暗渠メモ",
				body: "細長い公園が昔の水路と重なっている。",
				origins: ["web"],
			});

			let sawPreemptedAbort = false;
			let thinkCalls = 0;
			let execSawMemoryAndWiki = false;
			let startedResolve: (() => void) | null = null;
			const started = new Promise<void>((r) => {
				startedResolve = r;
			});
			let resumedResolve: (() => void) | null = null;
			const resumed = new Promise<void>((r) => {
				resumedResolve = r;
			});

			const mockLuna: LunaClient = {
				async completeStructured(req, signal) {
					if (req.layer === "think") {
						thinkCalls++;
						if (thinkCalls === 1) {
							startedResolve?.();
							await new Promise<void>((_r, reject) => {
								signal.addEventListener(
									"abort",
									() => {
										sawPreemptedAbort = true;
										const err = new Error("aborted");
										err.name = "AbortError";
										reject(err);
									},
									{ once: true },
								);
							});
						}
						resumedResolve?.();
						return {
							value: {
								thought: "再開",
								userFocus: "",
								nextAction: "rest",
								targetInterestId: null,
								targetKnowledgeUnknownId: null,
								goal: "",
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							items: [],
							resolvedUnknownIds: [],
							summary: "",
							upserts: [],
							newUnknowns: [],
						} as never,
						usd: 0,
					};
				},
				async completeTools(req) {
					const serialized = JSON.stringify(req.input);
					execSawMemoryAndWiki =
						serialized.includes("静かなカフェ") &&
						serialized.includes("古地図の暗渠メモ") &&
						serialized.includes("細長い公園が昔の水路と重なっている");
					return {
						text: "裏で古地図の暗渠メモにまとめてありました。",
						toolCalls: [],
						opaqueOutput: [],
						usd: 0,
					};
				},
				async webSearch() {
					return { summary: "ok", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: {
					...defaultPersonConfig(dir),
					stepDelayMs: 50,
					feedIntervalMs: 60_000_000,
				},
				emit: () => undefined,
			});

			runtime.start();
			await started;
			const reply =
				await runtime.submitUserMessage("古地図の公園について教えて");
			await resumed;
			await runtime.stop();

			expect(sawPreemptedAbort).toBe(true);
			expect(execSawMemoryAndWiki).toBe(true);
			expect(reply).toContain("古地図の暗渠メモ");
			expect(thinkCalls).toBeGreaterThanOrEqual(2);
		});
	});

	test("Executive ask gate enforces quiet, cooldown, maxUnanswered, passes elapsed times, and delivers speech", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			expect(defaultPersonConfig(dir).speakIntervalSec).toBe(25);
			expect(defaultPersonConfig(dir).maxUnanswered).toBe(2);

			let clock = 100_000;
			let gateCalls = 0;
			let capturedGatePrompt = "";
			store.appendChat({
				role: "user",
				text: "こんにちは",
				at: clock - 45_000,
				refs: [],
			});

			const mockLuna: LunaClient = {
				async completeTools() {
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async completeStructured(req) {
					gateCalls++;
					capturedGatePrompt = req.prompt;
					return {
						value: {
							decision: "speak",
							selectedId: null,
							utterance:
								"差し支えなければ、普段よく使う開発環境を教えていただけますか？",
							dropIds: [],
							reason: "novel question",
						} as never,
						usd: 0,
					};
				},
				async webSearch() {
					return { summary: "", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: {
					...defaultPersonConfig(dir),
					speakIntervalSec: 60,
					maxUnanswered: 1,
				},
				emit: () => undefined,
				now: () => clock,
			});

			const draft = store.enqueueAsk({
				kind: "question",
				topic: "開発環境",
				text: "普段どんな開発環境を使っていますか？",
				whyForUser: "提案の精度を上げるため",
				origin: "hypothesis",
				at: clock,
			}).ask!;

			expect(
				await runtime.executive.evaluateAsk(
					draft,
					{
						quietUntil: clock + 60_000,
						userTyping: false,
						foregroundBusy: false,
						lastProactiveAt: null,
						lastAgentSpokeAt: null,
						unansweredProactive: 0,
					},
					new AbortController().signal,
				),
			).toEqual({ status: "held", reason: "quiet_period" });

			expect(
				await runtime.executive.evaluateAsk(
					draft,
					{
						quietUntil: null,
						userTyping: false,
						foregroundBusy: false,
						lastProactiveAt: clock - 10_000,
						lastAgentSpokeAt: null,
						unansweredProactive: 0,
					},
					new AbortController().signal,
				),
			).toEqual({ status: "held", reason: "cooldown" });

			expect(
				await runtime.executive.evaluateAsk(
					draft,
					{
						quietUntil: null,
						userTyping: false,
						foregroundBusy: false,
						lastProactiveAt: null,
						lastAgentSpokeAt: null,
						unansweredProactive: 1,
					},
					new AbortController().signal,
				),
			).toEqual({ status: "held", reason: "max_unanswered" });
			expect(gateCalls).toBe(0);

			clock += 120_000;
			const open = await runtime.executive.evaluateAsk(
				draft,
				{
					quietUntil: null,
					userTyping: false,
					foregroundBusy: false,
					lastProactiveAt: clock - 120_000,
					lastAgentSpokeAt: null,
					unansweredProactive: 0,
				},
				new AbortController().signal,
			);
			expect(open.status).toBe("spoken");
			expect(gateCalls).toBe(1);
			const parsedPrompt = JSON.parse(capturedGatePrompt) as {
				secSinceLastChat: number | null;
				secSinceLastUser: number | null;
				recentChat: { secAgo: number }[];
			};
			expect(parsedPrompt.secSinceLastChat).toBe(165);
			expect(parsedPrompt.secSinceLastUser).toBe(165);
			expect(parsedPrompt.recentChat[0]?.secAgo).toBe(165);
		});
	});

	test("[memory] skips redundant consolidation when no new chat, wiki, or non-memory activity occurred", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			store.appendChat({
				role: "user",
				text: "コーヒーが好きです",
				at: 1000,
				refs: [],
			});
			let memoryCalls = 0;
			let clock = 2000;
			const mockLuna: LunaClient = {
				async completeStructured(req) {
					if (req.layer === "memory") {
						memoryCalls++;
						return {
							value: {
								summary: "初回記録",
								upserts: [
									{
										subject: "user",
										origin: "user",
										text: "コーヒーが好き",
										replaceId: null,
										tags: [],
										refs: [],
									},
								],
								newUnknowns: [],
								resolvedUnknownIds: [],
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							thought: "休憩",
							userFocus: "",
							nextAction: "rest",
							targetInterestId: null,
							targetKnowledgeUnknownId: null,
							goal: "",
						} as never,
						usd: 0,
					};
				},
				async completeTools() {
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async webSearch() {
					return { summary: "", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: () => undefined,
				now: () => clock,
			});

			// First step runs [memory] (because chat exists and memory is empty).
			await runtime.drive.step(new AbortController().signal);
			expect(memoryCalls).toBe(1);

			// Second step skips [memory] (no new chat/wiki/activity).
			clock = 3000;
			await runtime.drive.step(new AbortController().signal);
			expect(memoryCalls).toBe(1);
		});
	});

	test("batch ask gate unblocks queue by dropping stale held drafts and speaking newest", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			const clock = 1_000_000;
			const stale = store.enqueueAsk({
				kind: "question",
				topic: "古い雑談",
				text: "雑談と仕組みどちらがいいですか？",
				whyForUser: "古い下書き",
				origin: "hypothesis",
				at: clock - 600_000,
			}).ask!;
			store.incrementAskHold(stale.id, "hold 1", clock - 300_000);
			const staleReady = store.incrementAskHold(
				stale.id,
				"hold 2",
				clock - 100_000,
			)!;
			const fresh = store.enqueueAsk({
				kind: "question",
				topic: "自律性の評価基準",
				text: "先回り行動の評価で一番重視する指標は何ですか？",
				whyForUser: "研究テーマに直結",
				origin: "hypothesis",
				at: clock - 10_000,
			}).ask!;

			let seenCandidateIds: string[] = [];
			const mockLuna: LunaClient = {
				async completeTools() {
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async completeStructured(req) {
					const parsed = JSON.parse(req.prompt) as {
						candidates: { id: string }[];
					};
					seenCandidateIds = parsed.candidates.map((c) => c.id);
					return {
						value: {
							decision: "speak",
							selectedId: fresh.id,
							utterance: "先回り行動の評価で一番重視している指標は何ですか？",
							dropIds: [],
							reason: "fresh and aligned",
						} as never,
						usd: 0,
					};
				},
				async webSearch() {
					return { summary: "", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: () => undefined,
				now: () => clock,
			});

			const res = await runtime.executive.evaluateAsks(
				[staleReady, fresh],
				{
					quietUntil: null,
					userTyping: false,
					foregroundBusy: false,
					lastProactiveAt: null,
					lastAgentSpokeAt: null,
					unansweredProactive: 0,
				},
				new AbortController().signal,
			);
			expect(seenCandidateIds).toEqual([fresh.id]);
			expect(res.status).toBe("spoken");
			if (res.status === "spoken") {
				expect(res.id).toBe(fresh.id);
				expect(res.droppedIds).toEqual([
					{ id: stale.id, reason: "repeatedly_held" },
				]);
			}
		});
	});

	test("[knowledge] hands off novel findings to [ask] and caps consecutive knowledge steps at 2", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			let chooseAsk = false;
			let askCalls = 0;
			let knowledgeCalls = 0;
			let wikiIdx = 0;
			const mockLuna: LunaClient = {
				async completeStructured(req) {
					if (req.layer === "think") {
						return {
							value: {
								thought: "どんどん調べたい",
								userFocus: "自律Agent",
								nextAction: chooseAsk ? "ask" : "knowledge",
								targetInterestId: null,
								targetKnowledgeUnknownId: null,
								goal: "自律評価ベンチを調べる",
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "ask") {
						askCalls++;
						return {
							value: {
								reason: "調査結果を会話に返す",
								drafts: [],
								devProposal: null,
							} as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_editorial"
					) {
						wikiIdx++;
						return {
							value: {
								reflection: `新しい知見 ${wikiIdx}`,
								decision: "new_note",
								reason: "独立ノートにする",
								targetWikiId: null,
								newTopicId: `note-${wikiIdx}`,
								newTitle: `調査メモ ${wikiIdx}`,
								relatedWikiIds: [],
								whatToInclude: ["新しい論文要点"],
								whatToOmit: [],
								newUnknowns: [],
								resolvedUnknownIds: [],
								dismissedUnknowns: [],
							} as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_note_draft"
					) {
						return {
							value: {
								title: `調査メモ ${wikiIdx}`,
								summary: "新しい論文要点。",
								body: "新しい論文要点。",
								tags: [],
								origins: ["web"],
								refs: [],
								openQuestions: [],
								append: false,
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							summary: "",
							upserts: [],
							newUnknowns: [],
							resolvedUnknownIds: [],
						} as never,
						usd: 0,
					};
				},
				async completeTools(req) {
					if (req.layer === "knowledge") {
						knowledgeCalls++;
						const queries = [
							"proactive agent benchmark evaluation metrics",
							"autonomous assistant interruption cost study",
						];
						if (knowledgeCalls % 2 === 1) {
							return {
								text: "",
								toolCalls: [
									{
										id: `ks-${knowledgeCalls}`,
										name: "web_search",
										arguments: JSON.stringify({
											query:
												queries[Math.floor(knowledgeCalls / 2)] ??
												`distinct topic ${knowledgeCalls}`,
										}),
									},
								],
								opaqueOutput: [],
								usd: 0,
							};
						}
						return { text: "完了", toolCalls: [], opaqueOutput: [], usd: 0 };
					}
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async webSearch() {
					return { summary: "ok", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: () => undefined,
			});

			// Step 1 & 2: [knowledge] writes Wiki -> immediately chains [ask] (returns 0 drafts so consecutive count rises).
			await runtime.drive.step(new AbortController().signal);
			await runtime.drive.step(new AbortController().signal);
			expect(askCalls).toBe(2);
			expect(wikiIdx).toBe(2);

			// A limit is not a request for a conversation. Keep the independent
			// positive control: when Think chooses Ask, it still runs.
			const capped = await runtime.drive.step(new AbortController().signal);
			expect(capped.rested).toBe(true);
			expect(askCalls).toBe(2);
			expect(wikiIdx).toBe(2);
			chooseAsk = true;
			await runtime.drive.step(new AbortController().signal);
			expect(wikiIdx).toBe(2);
			expect(askCalls).toBe(3);
		});
	});

	test("independent speech loop speaks a ready ask while [knowledge] is still running", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			let spokenWhileDriveRunning = false;
			let driveActive = false;
			let spokenResolve: (() => void) | null = null;
			const spokenDone = new Promise<void>((r) => {
				spokenResolve = r;
			});
			let knowledgeStartedResolve: (() => void) | null = null;
			const knowledgeStarted = new Promise<void>((r) => {
				knowledgeStartedResolve = r;
			});

			const mockLuna: LunaClient = {
				async completeStructured(req) {
					if (req.layer === "gate") {
						spokenWhileDriveRunning = driveActive;
						return {
							value: {
								decision: "speak",
								selectedId: null,
								utterance: "ProactiveBench の評価軸、研究と相性良さそうです。",
								dropIds: [],
								reason: "relevant",
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "think") {
						return {
							value: {
								thought: "じっくり調べる",
								userFocus: "自律Agent",
								nextAction: "knowledge",
								targetInterestId: null,
								targetKnowledgeUnknownId: null,
								goal: "長時間リサーチ",
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							summary: "",
							upserts: [],
							newUnknowns: [],
							resolvedUnknownIds: [],
						} as never,
						usd: 0,
					};
				},
				async completeTools(req, signal) {
					if (req.layer === "knowledge") {
						driveActive = true;
						knowledgeStartedResolve?.();
						await new Promise<void>((_r, reject) => {
							signal.addEventListener(
								"abort",
								() => {
									driveActive = false;
									const err = new Error("aborted");
									err.name = "AbortError";
									reject(err);
								},
								{ once: true },
							);
						});
					}
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async webSearch() {
					return { summary: "", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: {
					...defaultPersonConfig(dir),
					stepDelayMs: 60_000,
					feedIntervalMs: 60_000_000,
				},
				emit: (ev) => {
					if (ev.type === "ask_spoken") spokenResolve?.();
				},
			});

			runtime.start();
			await knowledgeStarted;
			// Enqueue the ask while [knowledge] is actively blocked mid-research.
			store.enqueueAsk({
				kind: "share",
				topic: "論文の発見",
				text: "ProactiveBench と AgentAbstain の観点が面白いです",
				whyForUser: "研究テーマに直結",
				origin: "web",
			});
			await spokenDone;
			await runtime.stop();

			expect(spokenWhileDriveRunning).toBe(true);
			expect(store.recentChat(5).some((m) => m.role === "proactive")).toBe(
				true,
			);
		});
	});

	test("knowledge unknown lifecycle: register -> triage pursue/dismiss -> resolve", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			let stepNum = 0;
			let knowledgeCall = 0;
			let addedKeepId = "";
			let addedDropId = "";
			let secondKnowledgeSawTarget = false;
			let curiositySawUntriaged = false;
			const events: DriveEvent[] = [];

			const mockLuna: LunaClient = {
				async completeStructured(req) {
					if (req.layer === "think") {
						stepNum++;
						if (stepNum === 1) {
							return {
								value: {
									thought: "記事から未知を探す",
									userFocus: "研究",
									nextAction: "knowledge",
									targetInterestId: null,
									targetKnowledgeUnknownId: null,
									goal: "評価手法を読む",
								} as never,
								usd: 0,
							};
						}
						if (stepNum === 2) {
							return {
								value: {
									thought: "登録された未知を評価する",
									userFocus: "研究",
									nextAction: "curiosity",
									targetInterestId: null,
									targetKnowledgeUnknownId: null,
									goal: "未知をpursueかdismissに分ける",
								} as never,
								usd: 0,
							};
						}
						return {
							value: {
								thought: "pursueと判定した未知を深掘りする",
								userFocus: "研究",
								nextAction: "knowledge",
								targetInterestId: null,
								targetKnowledgeUnknownId: addedKeepId,
								goal: "深掘りして解決する",
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "curiosity") {
						curiositySawUntriaged =
							req.prompt.includes(addedKeepId) &&
							req.prompt.includes(addedDropId);
						return {
							value: {
								interpretation: "核心の問いだけ追い、枝葉は閉じてピボット",
								spawns: [
									{
										topic: "人間の介入受容と信頼キャリブレーション",
										why: "細かすぎる統計より有益な別切り口へ移る",
										axis: "bridge",
										derivedFrom: null,
										origin: "hypothesis",
									},
								],
								updates: [],
								knowledgeUnknownTriages: [
									{
										id: addedKeepId,
										decision: "pursue",
										reason: "評価の中核に直結する",
									},
									{
										id: addedDropId,
										decision: "dismiss",
										reason: "今は取るに足りない細部",
									},
								],
							} as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_editorial"
					) {
						if (stepNum === 1) {
							return {
								value: {
									reflection:
										"2件の未知を抽出し、1件を核心・1件を細部として記録",
									decision: "new_note",
									reason: "評価手法の初期ノートを作成",
									targetWikiId: null,
									newTopicId: "eval-overview",
									newTitle: "評価手法の概観",
									relatedWikiIds: [],
									whatToInclude: ["介入コストと機会損失の概念"],
									whatToOmit: ["細かい丸め規則"],
									newUnknowns: [
										{
											topic: "介入コストと機会損失",
											question:
												"介入コストと見逃し損失の交換レートはどう決めるか？",
											why: "評価設計の核心",
											sourceRef: "https://example.com/eval",
										},
										{
											topic: "古い論文の付録表記",
											question: "2005年論文の表3の小数第4位の丸め規則は何か？",
											why: "気になった細部",
											sourceRef: "https://example.com/chi2005",
										},
									],
									resolvedUnknownIds: [],
									dismissedUnknowns: [],
								} as never,
								usd: 0,
							};
						}
						return {
							value: {
								reflection: "先行研究の比較表で核心の問いを解決した",
								decision: "new_note",
								reason: "独立ノートとして残して未知を解決",
								targetWikiId: null,
								newTopicId: "tradeoff-note",
								newTitle: "介入コストと見逃し損失のトレードオフ",
								relatedWikiIds: ["eval-overview"],
								whatToInclude: ["比較表の要点"],
								whatToOmit: [],
								newUnknowns: [],
								resolvedUnknownIds: [addedKeepId],
								dismissedUnknowns: [],
							} as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_note_draft"
					) {
						return {
							value: {
								title:
									stepNum === 1
										? "評価手法の概観"
										: "介入コストと見逃し損失のトレードオフ",
								summary: "評価要点メモ。",
								body: "比較表の要点と交換レート設計の整理。",
								tags: ["評価"],
								origins: ["web"],
								refs: ["https://example.com/eval"],
								openQuestions: [],
								append: false,
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							summary: "",
							upserts: [],
							newUnknowns: [],
							resolvedUnknownIds: [],
							reason: "",
							drafts: [],
							devProposal: null,
						} as never,
						usd: 0,
					};
				},
				async completeTools(req) {
					if (req.layer === "knowledge") {
						knowledgeCall++;
						if (knowledgeCall === 1) {
							return {
								text: "",
								toolCalls: [
									{
										id: "ku1",
										name: "web_search",
										arguments: JSON.stringify({
											query: "proactive agent interruption cost tradeoff",
										}),
									},
								],
								opaqueOutput: [],
								usd: 0,
							};
						}
						if (knowledgeCall === 2) {
							return {
								text: "初回調査完了",
								toolCalls: [],
								opaqueOutput: [],
								usd: 0,
							};
						}
						if (knowledgeCall === 3) {
							secondKnowledgeSawTarget = JSON.stringify(req.input).includes(
								addedKeepId,
							);
							return {
								text: "",
								toolCalls: [
									{
										id: "ku2",
										name: "web_search",
										arguments: JSON.stringify({
											query: "missed intervention opportunity loss table",
										}),
									},
								],
								opaqueOutput: [],
								usd: 0,
							};
						}
						return {
							text: "解決調査完了",
							toolCalls: [],
							opaqueOutput: [],
							usd: 0,
						};
					}
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async webSearch() {
					return { summary: "ok", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: (ev) => events.push(ev),
			});

			await runtime.drive.step(new AbortController().signal);
			const created = store.listKnowledgeUnknowns(["open"]);
			addedKeepId =
				created.find((u) => u.topic === "介入コストと機会損失")?.id ?? "";
			addedDropId =
				created.find((u) => u.topic === "古い論文の付録表記")?.id ?? "";
			expect(addedKeepId).toBeTruthy();
			expect(addedDropId).toBeTruthy();
			expect(events.some((e) => e.type === "knowledge_unknown_added")).toBe(
				true,
			);

			await runtime.drive.step(new AbortController().signal);
			expect(curiositySawUntriaged).toBe(true);
			expect(store.getKnowledgeUnknown(addedKeepId)?.status).toBe("pursue");
			expect(store.getKnowledgeUnknown(addedDropId)?.status).toBe("dismissed");
			expect(
				store
					.listInterests()
					.some((i) => i.topic === "人間の介入受容と信頼キャリブレーション"),
			).toBe(true);

			await runtime.drive.step(new AbortController().signal);
			expect(secondKnowledgeSawTarget).toBe(true);
			expect(store.getKnowledgeUnknown(addedKeepId)?.status).toBe("resolved");
			expect(store.getKnowledgeUnknown(addedKeepId)?.resolvedByWikiId).toBe(
				"tradeoff-note",
			);
		});
	});

	test("Drive balance guard does not reset consecutiveKnowledge on post-knowledge [ask] drafts", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			let knowledgeSteps = 0;
			let curiositySteps = 0;
			let askDraftIdx = 0;
			const mockLuna: LunaClient = {
				async completeStructured(req) {
					if (req.layer === "think") {
						return {
							value: {
								thought: "もっと調べ続けたい",
								userFocus: "研究",
								nextAction: "knowledge",
								targetInterestId: null,
								targetKnowledgeUnknownId: null,
								goal: "連続リサーチ",
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "ask") {
						askDraftIdx++;
						return {
							value: {
								reason: "会話に戻す下書き",
								drafts: [
									{
										kind: "share",
										topic: `発見${askDraftIdx}`,
										text: `トピック${askDraftIdx}についてのメモです。`,
										whyForUser: "関連",
										origin: "web",
										refs: [],
									},
								],
								devProposal: null,
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "curiosity") {
						curiositySteps++;
						return {
							value: {
								interpretation: "バランス調整で視点転換",
								spawns: [],
								updates: [],
								knowledgeUnknownTriages: [],
							} as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_editorial"
					) {
						return {
							value: {
								reflection: "新しい事実を残す",
								decision: "new_note",
								reason: "独立ノート",
								targetWikiId: null,
								newTopicId: `note-b-${Math.ceil(knowledgeSteps / 2)}`,
								newTitle: `平衡テスト ${Math.ceil(knowledgeSteps / 2)}`,
								relatedWikiIds: [],
								whatToInclude: ["新しい事実"],
								whatToOmit: [],
								newUnknowns: [],
								resolvedUnknownIds: [],
								dismissedUnknowns: [],
							} as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_note_draft"
					) {
						return {
							value: {
								title: `平衡テスト ${Math.ceil(knowledgeSteps / 2)}`,
								summary: "新しい事実。",
								body: "新しい事実。",
								tags: [],
								origins: ["web"],
								refs: [],
								openQuestions: [],
								append: false,
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							summary: "",
							upserts: [],
							newUnknowns: [],
							resolvedUnknownIds: [],
						} as never,
						usd: 0,
					};
				},
				async completeTools(req) {
					if (req.layer === "knowledge") {
						knowledgeSteps++;
						const queries = [
							"quantum error correction surface code",
							"deep sea hydrothermal vent metabolism",
							"grid cryptography key size comparison",
						];
						if (knowledgeSteps % 2 === 1) {
							const n = Math.ceil(knowledgeSteps / 2);
							return {
								text: "",
								toolCalls: [
									{
										id: `s-${n}`,
										name: "web_search",
										arguments: JSON.stringify({
											query: queries[n - 1] ?? `topic ${n}`,
										}),
									},
								],
								opaqueOutput: [],
								usd: 0,
							};
						}
						return { text: "完了", toolCalls: [], opaqueOutput: [], usd: 0 };
					}
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async webSearch() {
					return { summary: "ok", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: () => undefined,
			});

			// Steps 1 & 2 run [knowledge] (even though post-knowledge [ask] creates a draft).
			await runtime.drive.step(new AbortController().signal);
			await runtime.drive.step(new AbortController().signal);
			expect(knowledgeSteps).toBe(4); // 2 steps x 2 tool rounds each

			// Step 3 must be redirected away from [knowledge] (to [curiosity] or [ask]).
			await runtime.drive.step(new AbortController().signal);
			expect(knowledgeSteps).toBe(4);
			expect(curiositySteps + (askDraftIdx >= 2 ? 1 : 0)).toBeGreaterThan(0);

			// Step 4 & 5: rolling window keeps total [knowledge] steps <= 3 out of 5.
			await runtime.drive.step(new AbortController().signal);
			await runtime.drive.step(new AbortController().signal);
			expect(knowledgeSteps).toBeLessThanOrEqual(6);
		});
	});

	test("conversation-driven pacing enforces reading-time buffer and unanswered backoff without userTyping", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			let clock = 1_000_000;
			let gateCalls = 0;
			const mockLuna: LunaClient = {
				async completeTools() {
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async completeStructured() {
					gateCalls++;
					return {
						value: {
							decision: "speak",
							selectedId: null,
							utterance: "さっきの話から少し調べたことがあります。",
							dropIds: [],
							reason: "aligned",
						} as never,
						usd: 0,
					};
				},
				async webSearch() {
					return { summary: "", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: {
					...defaultPersonConfig(dir),
					speakIntervalSec: 15,
					maxUnanswered: 2,
				},
				emit: () => undefined,
				now: () => clock,
			});

			const draft = store.enqueueAsk({
				kind: "share",
				topic: "橋渡しテスト",
				text: "さっきの設計案につながる発見です",
				whyForUser: "直近の会話に直結",
				origin: "web",
				at: clock,
			}).ask!;

			// Reading-time buffer: 600 chars * 55ms = 33,000ms (> speakIntervalSec 15,000ms).
			expect(
				await runtime.executive.evaluateAsk(
					draft,
					{
						quietUntil: null,
						userTyping: false,
						foregroundBusy: false,
						lastProactiveAt: null,
						lastAgentSpokeAt: clock - 20_000,
						unansweredProactive: 0,
						lastAgentTextLength: 600,
					},
					new AbortController().signal,
				),
			).toEqual({ status: "held", reason: "cooldown" });

			expect(
				(
					await runtime.executive.evaluateAsk(
						draft,
						{
							quietUntil: null,
							userTyping: false,
							foregroundBusy: false,
							lastProactiveAt: null,
							lastAgentSpokeAt: clock - 40_000,
							unansweredProactive: 0,
							lastAgentTextLength: 600,
						},
						new AbortController().signal,
					)
				).status,
			).toBe("spoken");

			// Unanswered backoff: when unansweredProactive === 1, wait >= max(15s*4, 120s) = 120s.
			expect(
				await runtime.executive.evaluateAsk(
					draft,
					{
						quietUntil: null,
						userTyping: false,
						foregroundBusy: false,
						lastProactiveAt: clock - 60_000,
						lastAgentSpokeAt: clock - 60_000,
						unansweredProactive: 1,
						lastAgentTextLength: 60,
					},
					new AbortController().signal,
				),
			).toEqual({ status: "held", reason: "cooldown" });

			expect(
				(
					await runtime.executive.evaluateAsk(
						draft,
						{
							quietUntil: null,
							userTyping: false,
							foregroundBusy: false,
							lastProactiveAt: clock - 125_000,
							lastAgentSpokeAt: clock - 125_000,
							unansweredProactive: 1,
							lastAgentTextLength: 60,
						},
						new AbortController().signal,
					)
				).status,
			).toBe("spoken");

			// maxUnanswered === 2 blocks a 3rd proactive utterance.
			expect(
				await runtime.executive.evaluateAsk(
					draft,
					{
						quietUntil: null,
						userTyping: false,
						foregroundBusy: false,
						lastProactiveAt: clock - 900_000,
						lastAgentSpokeAt: clock - 900_000,
						unansweredProactive: 2,
						lastAgentTextLength: 60,
					},
					new AbortController().signal,
				),
			).toEqual({ status: "held", reason: "max_unanswered" });
			expect(gateCalls).toBe(2);
		});
	});

	test("[curiosity] balance guard redirects after 2 steps without untriaged unknowns and does not wake [memory]", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			let memoryCalls = 0;
			let curiosityCalls = 0;
			let knowledgeCalls = 0;
			const mockLuna: LunaClient = {
				async completeStructured(req) {
					if (req.layer === "memory") {
						memoryCalls++;
						return {
							value: {
								summary: "初回",
								upserts: [],
								newUnknowns: [],
								resolvedUnknownIds: [],
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "think") {
						return {
							value: {
								thought: "興味を広げたい",
								userFocus: "",
								nextAction: "curiosity",
								targetInterestId: null,
								targetKnowledgeUnknownId: null,
								goal: "枝を増やす",
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "curiosity") {
						curiosityCalls++;
						return {
							value: {
								interpretation: "枝整理",
								spawns: [],
								updates: [],
								knowledgeUnknownTriages: [],
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							reason: "",
							drafts: [],
							devProposal: null,
						} as never,
						usd: 0,
					};
				},
				async completeTools(req) {
					if (req.layer === "knowledge") knowledgeCalls++;
					return { text: "ok", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async webSearch() {
					return { summary: "", sources: [] };
				},
			};

			store.addMemory({
				subject: "user",
				origin: "user",
				text: "既存の記憶",
			});
			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: () => undefined,
			});

			// Step 1: [curiosity] runs; activitySeq stays 0 so [memory] is NOT woken on step 2.
			await runtime.drive.step(new AbortController().signal);
			expect(curiosityCalls).toBe(1);
			expect(memoryCalls).toBe(0);

			// Step 2: [curiosity] runs again; [memory] still skipped.
			await runtime.drive.step(new AbortController().signal);
			expect(curiosityCalls).toBe(2);
			expect(memoryCalls).toBe(0);

			// Step 3: redirected from [curiosity] to [knowledge].
			await runtime.drive.step(new AbortController().signal);
			expect(curiosityCalls).toBe(2);
			expect(knowledgeCalls).toBe(1);
		});
	});

	test("[memory] marks unanswered agent messages after last user turn", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			store.appendChat({
				role: "user",
				text: "いいですよ",
				at: 1_000,
				refs: [],
			});
			store.appendChat({
				role: "proactive",
				text: "次の版で復帰時間指標も追加して進めてよいですか？",
				at: 2_000,
				refs: [],
			});

			let capturedPrompt = "";
			const mockLuna: LunaClient = {
				async completeStructured(req) {
					if (req.layer === "memory") {
						capturedPrompt = req.prompt;
						return {
							value: {
								summary: "未返答の提案を承諾扱いしない",
								upserts: [],
								newUnknowns: [],
								resolvedUnknownIds: [],
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							thought: "待機",
							userFocus: "",
							nextAction: "rest",
							targetInterestId: null,
							targetKnowledgeUnknownId: null,
							goal: "",
						} as never,
						usd: 0,
					};
				},
				async completeTools() {
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async webSearch() {
					return { summary: "", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: () => undefined,
			});

			await runtime.drive.step(new AbortController().signal);
			const parsed = JSON.parse(capturedPrompt) as {
				awaitingUserReply: boolean;
				unansweredAgentMessagesAfterLastUser: {
					turn: number;
					role: string;
					text: string;
				}[];
				recentChat: { turn: number; role: string }[];
			};
			expect(parsed.awaitingUserReply).toBe(true);
			expect(parsed.recentChat.map((c) => c.turn)).toEqual([1, 2]);
			expect(parsed.unansweredAgentMessagesAfterLastUser).toHaveLength(1);
			expect(parsed.unansweredAgentMessagesAfterLastUser[0]?.role).toBe(
				"proactive",
			);
			expect(parsed.unansweredAgentMessagesAfterLastUser[0]?.text).toContain(
				"復帰時間指標",
			);
		});
	});

	test("[knowledge] editorial auto-splits bloated existing note and skip writes no note or post-knowledge [ask]", async () => {
		await withEnv(async ({ dir, store, sandbox }) => {
			const longBody = "あ".repeat(5_100);
			store.writeWiki({
				id: "giant-note",
				title: "巨大なノート",
				body: longBody,
				origins: ["web"],
			});

			let stepIdx = 0;
			let knowledgeCall = 0;
			let askCalls = 0;
			const events: DriveEvent[] = [];
			const mockLuna: LunaClient = {
				async completeStructured(req) {
					if (req.layer === "think") {
						stepIdx++;
						return {
							value: {
								thought:
									stepIdx === 1
										? "肥大化ノートへの追記を試みる"
										: "新しい情報があるか確認する",
								userFocus: "",
								nextAction: "knowledge",
								targetInterestId: null,
								targetKnowledgeUnknownId: null,
								goal: "編集思考テスト",
							} as never,
							usd: 0,
						};
					}
					if (req.layer === "ask") {
						askCalls++;
						return {
							value: { reason: "", drafts: [], devProposal: null } as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_editorial"
					) {
						if (stepIdx === 1) {
							return {
								value: {
									reflection:
										"既存ノートへの追記を試すがガードで自動分割される",
									decision: "update_existing",
									reason: "同一トピックのつもりで追記",
									targetWikiId: "giant-note",
									newTopicId: "giant-note-split",
									newTitle: "分割された補足ノート",
									relatedWikiIds: [],
									whatToInclude: ["新しい補足事実"],
									whatToOmit: ["重複内容"],
									newUnknowns: [],
									resolvedUnknownIds: [],
									dismissedUnknowns: [],
								} as never,
								usd: 0,
							};
						}
						return {
							value: {
								reflection: "既存情報と重複するだけで新規価値なし",
								decision: "skip",
								reason: "重複のため書かない",
								targetWikiId: null,
								newTopicId: null,
								newTitle: null,
								relatedWikiIds: [],
								whatToInclude: [],
								whatToOmit: ["既出の一般論"],
								newUnknowns: [],
								resolvedUnknownIds: [],
								dismissedUnknowns: [],
							} as never,
							usd: 0,
						};
					}
					if (
						req.layer === "knowledge" &&
						req.schemaName === "knowledge_note_draft"
					) {
						return {
							value: {
								title: "巨大なノート",
								summary: "新しい補足事実。",
								body: "## 補足\n新しい補足事実。",
								tags: [],
								origins: ["web"],
								refs: [],
								openQuestions: [],
								append: true,
							} as never,
							usd: 0,
						};
					}
					return {
						value: {
							summary: "",
							upserts: [],
							newUnknowns: [],
							resolvedUnknownIds: [],
						} as never,
						usd: 0,
					};
				},
				async completeTools(req) {
					if (req.layer === "knowledge") {
						knowledgeCall++;
						if (knowledgeCall === 1 || knowledgeCall === 3) {
							return {
								text: "",
								toolCalls: [
									{
										id: `gs-${knowledgeCall}`,
										name: "web_search",
										arguments: JSON.stringify({
											query:
												knowledgeCall === 1
													? "editorial split test query alpha"
													: "editorial skip test query beta",
										}),
									},
								],
								opaqueOutput: [],
								usd: 0,
							};
						}
						return {
							text: "収集完了",
							toolCalls: [],
							opaqueOutput: [],
							usd: 0,
						};
					}
					return { text: "", toolCalls: [], opaqueOutput: [], usd: 0 };
				},
				async webSearch() {
					return { summary: "ok", sources: [] };
				},
			};

			const runtime = createPersonRuntime({
				store,
				sandbox,
				luna: mockLuna,
				config: defaultPersonConfig(dir),
				emit: (ev) => events.push(ev),
			});

			// Step 1: guard blocks bloated append -> auto-splits into a linked new note.
			await runtime.drive.step(new AbortController().signal);
			expect(
				events.some(
					(e) =>
						e.type === "drive_tool" &&
						e.name === "wiki_write" &&
						e.blocked === true &&
						e.summary.includes("wiki_too_long_for_append"),
				),
			).toBe(true);
			expect(store.readWiki("giant-note")?.body.length).toBe(5_100);
			expect(store.readWiki("giant-note-split")?.refs).toContain(
				"wiki:giant-note",
			);
			expect(askCalls).toBe(1);

			// Step 2: editorial decision "skip" writes no Wiki note and does NOT chain [ask].
			const wikiCountBeforeSkip = store.listWiki().length;
			await runtime.drive.step(new AbortController().signal);
			expect(store.listWiki().length).toBe(wikiCountBeforeSkip);
			expect(askCalls).toBe(1);
		});
	});
});
