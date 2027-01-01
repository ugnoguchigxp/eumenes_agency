import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rankByRelevance, textSimilarity } from "../search.ts";
import {
	checkWikiWriteGuard,
	createPersonStore,
	resetPersonData,
} from "../store.ts";

function withTempDir(fn: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "person-store-test-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("search", () => {
	test("Japanese and English similarity detects near duplicates", () => {
		const jaSim = textSimilarity(
			"自律エージェントの記憶設計を調べる",
			"自律エージェントの記憶設計について調査",
		);
		const jaDiff = textSimilarity(
			"自律エージェントの記憶設計を調べる",
			"京都の古地図と暗渠の歴史",
		);
		expect(jaSim).toBeGreaterThan(0.6);
		expect(jaDiff).toBeLessThan(0.2);

		const enSim = textSimilarity(
			"rust webassembly runtime benchmark",
			"webassembly rust runtime benchmarks",
		);
		expect(enSim).toBeGreaterThan(0.6);
	});

	test("rankByRelevance returns most relevant docs for mixed ja/en queries", () => {
		const docs = [
			{ id: "a", text: "東京の美味しいラーメン屋まとめ" },
			{ id: "b", text: "Bun と TypeScript のサンドボックス実行実験" },
			{ id: "c", text: "古地図に描かれた川と現在の公園のカーブ" },
		];
		const jaHits = rankByRelevance("古地図 公園", docs, 2);
		expect(jaHits[0]?.id).toBe("c");

		const enHits = rankByRelevance("typescript sandbox", docs, 2);
		expect(enHits[0]?.id).toBe("b");
	});
});

describe("store", () => {
	test("memory separates user/self subjects, deduplicates, and supports forget", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			const m1 = store.addMemoryIfNew({
				subject: "user",
				origin: "user",
				text: "コーヒーはエチオピアの浅煎りが好き",
				tags: ["preference", "coffee"],
			});
			expect(m1.created).toBe(true);
			const dup = store.addMemoryIfNew({
				subject: "user",
				origin: "user",
				text: "コーヒーはエチオピアの浅煎りが好き",
			});
			expect(dup.created).toBe(false);

			store.addMemory({
				subject: "self",
				origin: "hypothesis",
				text: "浅煎りなら抽出温度を少し上げると香りが立つかも",
				tags: ["coffee"],
			});
			expect(store.userMemories()).toHaveLength(1);
			expect(store.selfMemories()).toHaveLength(1);
			expect(store.searchMemories("エチオピア", 5, "user")).toHaveLength(1);
			expect(store.searchMemories("エチオピア", 5, "self")).toHaveLength(0);

			const removed = store.forgetMemories(m1.entry.id);
			expect(removed).toBe(1);
			expect(store.userMemories()).toHaveLength(0);
			expect(store.selfMemories()).toHaveLength(1);
		});
	});

	test("loads legacy memory.jsonl and interests.json without subject/axis fields", () => {
		withTempDir((dir) => {
			writeFileSync(
				join(dir, "memory.jsonl"),
				[
					JSON.stringify({
						id: "m-legacy-u",
						at: 1,
						origin: "user",
						text: "古いユーザー記憶",
						tags: [],
						refs: [],
					}),
					JSON.stringify({
						id: "m-legacy-s",
						at: 2,
						origin: "web",
						text: "古いWeb記憶",
						tags: [],
						refs: [],
					}),
				].join("\n") + "\n",
				"utf8",
			);
			writeFileSync(
				join(dir, "interests.json"),
				JSON.stringify([
					{
						id: "i-legacy",
						topic: "古い興味",
						why: "テスト",
						status: "active",
						origin: "sandbox",
						derivedFrom: null,
						steps: 0,
						staleSteps: 0,
						createdAt: 1,
						updatedAt: 1,
						notes: [],
					},
				]),
				"utf8",
			);
			const store = createPersonStore(dir);
			expect(store.userMemories()[0]?.id).toBe("m-legacy-u");
			expect(store.selfMemories()[0]?.id).toBe("m-legacy-s");
			expect(store.listInterests()[0]?.axis).toBe("self");
		});
	});

	test("interest tree supports user/bridge/self axes, dedup, and saturation", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			const seed = store.seedInterest(
				"自律エージェントの記憶設計",
				"自分の仕組みを知りたい",
			);
			expect(seed.created).toBe(true);
			expect(seed.node.status).toBe("seed");
			expect(seed.node.axis).toBe("bridge");

			const child = store.spawnInterest({
				topic: "エピソード記憶の圧縮手法",
				why: "長期ログをどう扱うか気になる",
				axis: "self",
				derivedFrom: seed.node.id,
				origin: "web",
			});
			expect(child.created).toBe(true);
			expect(child.node.axis).toBe("self");

			const userInt = store.spawnInterest({
				topic: "ユーザーの好きなコーヒー産地",
				why: "まだ好みを十分知らない",
				axis: "user",
				derivedFrom: null,
				origin: "hypothesis",
			});
			expect(userInt.node.axis).toBe("user");

			const dup = store.spawnInterest({
				topic: "エピソード記憶の圧縮手法",
				why: "重複",
				derivedFrom: seed.node.id,
			});
			expect(dup.created).toBe(false);

			store.recordInterestStep(child.node.id, false);
			store.recordInterestStep(child.node.id, false);
			const third = store.recordInterestStep(child.node.id, false);
			expect(third?.status).toBe("saturated");
		});
	});

	test("asks deduplicate, cap open drafts at 5, and allow linked dev proposals", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			const first = store.enqueueAsk({
				kind: "question",
				topic: "開発環境",
				text: "普段どんなエディタや端末を使っていますか？",
				whyForUser: "好みに合った提案をするため",
				origin: "hypothesis",
			});
			expect(first.created).toBe(true);

			const dup = store.enqueueAsk({
				kind: "question",
				topic: "開発環境",
				text: "普段どんなエディタや端末を使っていますか？",
				whyForUser: "重複",
				origin: "hypothesis",
			});
			expect(dup.created).toBe(false);
			expect(dup.reason).toBe("duplicate_ask");

			const distinct = [
				{ topic: "古地図", text: "江戸時代の川跡が公園に残る例を見つけた" },
				{ topic: "暗号理論", text: "格子暗号の基本アイデアを整理した" },
				{ topic: "建築音響", text: "ホールの残響時間と天井形状の関係が面白い" },
				{ topic: "発酵食品", text: "麹菌と温度管理による風味変化のメモ" },
			];
			for (const item of distinct) {
				const res = store.enqueueAsk({
					kind: "share",
					topic: item.topic,
					text: item.text,
					whyForUser: "参考",
					origin: "web",
				});
				expect(res.created).toBe(true);
			}
			const overflow = store.enqueueAsk({
				kind: "question",
				topic: "溢れ確認",
				text: "週末はどんな過ごし方が好きですか？",
				whyForUser: "上限テスト",
				origin: "hypothesis",
			});
			expect(overflow.created).toBe(false);
			expect(overflow.reason).toBe("too_many_drafts");

			const linked = store.enqueueAsk({
				kind: "proposal",
				topic: "開発許可: テスト実験",
				text: "小さなベンチマークを試してよいか？",
				whyForUser: "承認依頼",
				origin: "hypothesis",
				proposalId: "dev-12345678",
			});
			expect(linked.created).toBe(true);
			expect(linked.ask?.proposalId).toBe("dev-12345678");

			const held1 = store.incrementAskHold(linked.ask!.id, "タイミング待ち");
			expect(held1?.holds).toBe(1);
			const held2 = store.incrementAskHold(linked.ask!.id, "まだ早い");
			expect(held2?.holds).toBe(2);
		});
	});

	test("wiki persists metadata and body, supports append and search", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			const first = store.writeWiki({
				id: "wasm-runtime",
				title: "WebAssembly ランタイム調査",
				body: "初回メモ: Wasmtime の起動時間を測定する。",
				tags: ["wasm", "runtime"],
				origins: ["web"],
				refs: ["https://example.com/wasm"],
			});
			const appended = store.writeWiki({
				id: first.id,
				title: first.title,
				body: "実験メモ: サンドボックスで試した結果。",
				origins: ["sandbox"],
				refs: ["sandbox:bench.ts"],
				append: true,
			});
			expect(appended.origins).toContain("web");
			expect(appended.origins).toContain("sandbox");

			const reloaded = createPersonStore(dir);
			expect(reloaded.readWiki("wasm-runtime")?.body).toContain("実験メモ");
			expect(reloaded.searchWiki("WebAssembly")[0]?.id).toBe("wasm-runtime");

			resetPersonData(dir);
			expect(createPersonStore(dir).listWiki()).toHaveLength(0);
		});
	});

	test("upsertMemory supersedes old memory by replaceId and key; unknowns dedup and resolve", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			const initial = store.upsertMemory({
				subject: "user",
				origin: "user",
				key: "drink_pref",
				text: "コーヒーは深煎りが好き",
			});
			expect(initial.created).toBe(true);
			expect(initial.replaced).toBe(false);

			const updatedByKey = store.upsertMemory({
				subject: "user",
				origin: "user",
				key: "drink_pref",
				text: "今は紅茶のダージリンにハマっている",
			});
			expect(updatedByKey.created).toBe(true);
			expect(updatedByKey.replaced).toBe(true);
			expect(store.userMemories()).toHaveLength(1);
			expect(store.userMemories()[0]?.text).toContain("ダージリン");

			const updatedById = store.upsertMemory({
				subject: "user",
				origin: "user",
				replaceId: updatedByKey.entry.id,
				text: "夜はハーブティーを飲むことが多い",
			});
			expect(updatedById.replaced).toBe(true);
			expect(store.userMemories()).toHaveLength(1);
			expect(store.userMemories()[0]?.text).toContain("ハーブティー");
			expect(store.searchMemories("深煎り", 5, "user")).toHaveLength(0);

			const u1 = store.addUnknown({
				topic: "作業時間",
				question: "集中しやすい時間帯はいつですか？",
				why: "話しかけるタイミングを調整するため",
			});
			expect(u1.created).toBe(true);
			const dupU = store.addUnknown({
				topic: "作業時間",
				question: "集中しやすい時間帯はいつですか？",
				why: "重複",
			});
			expect(dupU.created).toBe(false);
			expect(store.openUnknowns()).toHaveLength(1);
			store.resolveUnknown(u1.unknown!.id, "answered");
			expect(store.openUnknowns()).toHaveLength(0);
		});
	});

	test("wiki openQuestions persist, update, and default to [] for legacy notes", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			store.writeWiki({
				id: "ankyo",
				title: "暗渠ノート",
				body: "渋谷川は一部が暗渠になっている。",
				origins: ["web"],
				openQuestions: ["大正時代の地図でも同じ経路か？"],
			});
			expect(store.wikiWithOpenQuestions()).toHaveLength(1);
			expect(store.readWiki("ankyo")?.openQuestions).toEqual([
				"大正時代の地図でも同じ経路か？",
			]);
			store.writeWiki({
				id: "ankyo",
				title: "暗渠ノート",
				body: "大正時代の地図で一致を確認した。",
				origins: ["web"],
				openQuestions: [],
			});
			expect(store.wikiWithOpenQuestions()).toHaveLength(0);

			writeFileSync(
				join(store.wikiDir, "legacy.md"),
				'<!--META\n{"id":"legacy","title":"古いノート","tags":[],"origins":["web"],"refs":[],"summary":"旧形式","updatedAt":1}\nMETA-->\n\n本文\n',
				"utf8",
			);
			expect(store.readWiki("legacy")?.openQuestions).toEqual([]);
		});
	});

	test("dev proposals deduplicate, cap pending at 3, block rejected re-proposals, and transition status", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			const p1 = store.proposeDevelopment({
				title: "Box-Muller 正規分布シミュレーション",
				goal: "乱数生成の平均と分散を実験で確認する",
				plan: "exp.ts を書いて実行する",
			});
			expect(p1.created).toBe(true);

			const p2 = store.proposeDevelopment({
				title: "LRU キャッシュのベンチマーク",
				goal: "データ構造ごとの検索速度比較",
				plan: "lru.ts",
			});
			const p3 = store.proposeDevelopment({
				title: "日本語バイグラム索引の試作",
				goal: "検索精度を合成データで確認",
				plan: "bigram.ts",
			});
			expect(p2.created).toBe(true);
			expect(p3.created).toBe(true);

			const p4 = store.proposeDevelopment({
				title: "マルコフ連鎖で俳句生成",
				goal: "確率モデルの挙動を見る",
				plan: "haiku.ts",
			});
			expect(p4.created).toBe(false);
			expect(p4.reason).toBe("too_many_pending");

			store.setDevProposalStatus(p1.proposal!.id, "rejected", {
				decisionReason: "不要",
			});
			const retryRejected = store.proposeDevelopment({
				title: "Box-Muller 正規分布シミュレーション",
				goal: "乱数生成の平均と分散を実験で確認する",
				plan: "再提案",
			});
			expect(retryRejected.created).toBe(false);
			expect(retryRejected.reason).toBe("previously_rejected");

			store.setDevProposalStatus(p2.proposal!.id, "approved");
			const done = store.setDevProposalStatus(p2.proposal!.id, "completed", {
				resultSummary: "完了",
				files: ["lru.ts"],
			});
			expect(done?.status).toBe("completed");
			expect(done?.files).toEqual(["lru.ts"]);
		});
	});

	test("knowledge unknowns deduplicate (including dismissed), cap active at 20, and transition status", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			const k1 = store.addKnowledgeUnknown({
				topic: "割り込み復帰ラグの定義",
				question:
					"復帰ラグを最初のクリックで測る場合とタスク操作で測る場合の差は？",
				why: "評価指標の信頼性に直結する",
				sourceWikiId: "interruption-eval",
				sourceRef: "https://example.com/chi",
			});
			expect(k1.created).toBe(true);
			expect(k1.unknown?.status).toBe("open");

			const dup = store.addKnowledgeUnknown({
				topic: "復帰ラグ計測",
				question:
					"復帰ラグを最初のクリックで測る場合とタスク操作で測る場合の差は？",
				why: "重複",
			});
			expect(dup.created).toBe(false);
			expect(dup.reason).toBe("duplicate");

			const triaged = store.updateKnowledgeUnknown(
				k1.unknown!.id,
				"dismissed",
				{
					verdictReason: "今の段階では細かすぎる",
				},
			);
			expect(triaged?.status).toBe("dismissed");
			expect(triaged?.verdictReason).toBe("今の段階では細かすぎる");

			// Dismissed questions must not be re-added.
			const retryDismissed = store.addKnowledgeUnknown({
				topic: "復帰ラグ再登録",
				question:
					"復帰ラグを最初のクリックで測る場合とタスク操作で測る場合の差は？",
				why: "再登録チェック",
			});
			expect(retryDismissed.created).toBe(false);
			expect(retryDismissed.reason).toBe("duplicate");

			const distinctTopics = [
				"量子誤り訂正の表面符号",
				"深海熱水噴出孔の微生物代謝",
				"江戸時代の飛脚制度の速度",
				"鳥類の渡りと地磁気受容",
				"格子暗号の鍵サイズ比較",
				"麹菌のプロテアーゼ活性温度",
				"木造建築の仕口構造と耐震性",
				"船舶のバラスト水処理技術",
				"昆虫の複眼と運動検出回路",
				"氷河コア中のメタン濃度変動",
				"弦楽器の表板厚さと共鳴モード",
				"砂漠の放射冷却と水採取装置",
				"古代ギリシャのアンティキティラ機械",
				"土壌菌根菌ネットワークの栄養交換",
				"リチウム硫黄電池のシャトル効果",
				"超伝導量子干渉計の磁束感度",
				"植物の気孔開閉と乾燥ストレス応答",
				"言語変化における母音推移の規則性",
				"火山噴火の成層圏エアロゾル寿命",
				"海底ケーブルの光増幅器配置設計",
			];
			for (let i = 0; i < distinctTopics.length; i++) {
				const res = store.addKnowledgeUnknown({
					topic: distinctTopics[i]!,
					question: `${distinctTopics[i]}の核心的な仕組みと未解明点は何か？`,
					why: "上限テスト",
				});
				expect(res.created).toBe(true);
			}
			const overflow = store.addKnowledgeUnknown({
				topic: "溢れ確認",
				question: "天体観測における補償光学の大気揺らぎ補正限界は？",
				why: "21件目は拒否される",
			});
			expect(overflow.created).toBe(false);
			expect(overflow.reason).toBe("too_many_knowledge_unknowns");

			const firstActive = store.listKnowledgeUnknowns(["open"])[0]!;
			store.updateKnowledgeUnknown(firstActive.id, "pursue", {
				verdictReason: "興味深い",
			});
			expect(store.listKnowledgeUnknowns(["pursue"])).toHaveLength(1);
			store.updateKnowledgeUnknown(firstActive.id, "resolved", {
				verdictReason: "論文で確認した",
				resolvedByWikiId: "note-resolved",
			});
			expect(store.getKnowledgeUnknown(firstActive.id)?.resolvedByWikiId).toBe(
				"note-resolved",
			);
			expect(store.listKnowledgeUnknowns(["open", "pursue"])).toHaveLength(19);
		});
	});

	test("interest tree archives oldest active node beyond 14 while keeping seeds and deduplicating paraphrases", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			const seed = store.seedInterest(
				"自律エージェントの長期記憶構造",
				"種として保持されるべき興味",
				10,
			);
			expect(seed.created).toBe(true);

			// Closer Japanese paraphrase should deduplicate at 0.62 threshold.
			const dup = store.spawnInterest({
				topic: "自律エージェントの長期記憶構造について",
				why: "言い換え重複",
				derivedFrom: null,
				at: 20,
			});
			expect(dup.created).toBe(false);

			const topics = [
				"量子誤り訂正符号",
				"深海熱水噴出孔生態系",
				"江戸時代の飛脚制度",
				"鳥類の渡りと地磁気",
				"格子暗号の鍵サイズ",
				"麹菌の発酵温度管理",
				"木造建築の耐震仕口",
				"船舶バラスト水処理",
				"昆虫複眼の運動検出",
				"氷河コアのメタン変動",
				"弦楽器表板の共鳴",
				"砂漠の放射冷却集水",
				"アンティキティラ機械",
				"菌根菌ネットワーク",
			];
			let firstActiveId = "";
			for (let i = 0; i < topics.length; i++) {
				const res = store.spawnInterest({
					topic: topics[i]!,
					why: `distinct ${i}`,
					derivedFrom: null,
					at: 100 + i * 10,
				});
				expect(res.created).toBe(true);
				if (i === 0) firstActiveId = res.node.id;
			}

			// 1 seed + 13 active + 1 newly added -> oldest non-seed active becomes dormant.
			const all = store.listInterests();
			const activeOrSeed = all.filter(
				(i) => i.status === "seed" || i.status === "active",
			);
			expect(activeOrSeed).toHaveLength(14);
			expect(store.getInterest(seed.node.id)?.status).toBe("seed");
			expect(store.getInterest(firstActiveId)?.status).toBe("dormant");
		});
	});

	test("checkWikiWriteGuard enforces 1-topic-1-note atomic Wiki rules", () => {
		withTempDir((dir) => {
			const store = createPersonStore(dir);
			const baseBody = "自律Agentの先回り行動と抑制をどう評価するか。".repeat(
				40,
			);
			const note = store.writeWiki({
				id: "proactive-eval",
				title: "自律Agentのプロアクティブ行動と抑制の評価",
				body: baseBody,
				origins: ["web"],
			});

			// 1. New note is always allowed.
			expect(
				checkWikiWriteGuard(null, {
					title: "別トピック",
					body: "本文",
					append: false,
				}),
			).toEqual({ ok: true });

			// 2. Same-topic short supplement with generic heading is allowed.
			expect(
				checkWikiWriteGuard(note, {
					title: "自律Agentのプロアクティブ行動と抑制の評価",
					body: "## 補足\n同じ評価軸についての短い追記。",
					append: true,
				}),
			).toEqual({ ok: true });

			// 3. Same-topic rewrite with related content is allowed.
			expect(
				checkWikiWriteGuard(note, {
					title: "自律Agentのプロアクティブ行動と抑制の評価",
					body: `${baseBody.slice(0, 500)}\n簡潔なまとめ。`,
					append: false,
				}),
			).toEqual({ ok: true });

			// 4. Different title on existing note is blocked (topic_mismatch).
			const mismatch = checkWikiWriteGuard(note, {
				title: "Generative3Dプロジェクト評価",
				body: "3D制作基盤の評価メモ。",
				append: false,
			});
			expect(mismatch.ok).toBe(false);
			if (!mismatch.ok) expect(mismatch.reason).toBe("topic_mismatch");

			// 5. Appending a different subtopic heading onto an 800+ char note is blocked.
			const subtopic = checkWikiWriteGuard(note, {
				title: "自律Agentのプロアクティブ行動と抑制の評価",
				body: "## 低リスク通知MRTの設計案\n適格時点と無作為化の設計。",
				append: true,
			});
			expect(subtopic.ok).toBe(false);
			if (!subtopic.ok)
				expect(subtopic.reason).toBe("new_subtopic_use_new_note");

			// 6. Appending onto a >= 3,500-char note is blocked.
			const longNote = store.writeWiki({
				id: "long-note",
				title: "自律Agentのプロアクティブ行動と抑制の評価",
				body: "あ".repeat(3_600),
				origins: ["web"],
			});
			const tooLong = checkWikiWriteGuard(longNote, {
				title: "自律Agentのプロアクティブ行動と抑制の評価",
				body: "## 補足\nさらに追記。",
				append: true,
			});
			expect(tooLong.ok).toBe(false);
			if (!tooLong.ok) expect(tooLong.reason).toBe("wiki_too_long_for_append");

			// 7. Overwriting a >= 1,500-char note with unrelated content is blocked.
			const largeNote = store.writeWiki({
				id: "large-note",
				title: "自律Agentの評価",
				body: "割り込み復帰ラグとNASA-TLXの計測手法を比較する。".repeat(80),
				origins: ["web"],
			});
			const overwrite = checkWikiWriteGuard(largeNote, {
				title: "自律Agentの評価",
				body: "発酵食品における麹菌の温度管理とプロテアーゼ活性について。",
				append: false,
			});
			expect(overwrite.ok).toBe(false);
			if (!overwrite.ok)
				expect(overwrite.reason).toBe("different_topic_overwrite");
		});
	});
});

test("Wiki pointers survive restart, stay separate from user beliefs, and follow revisions and forgetting", () => {
	withTempDir((dir) => {
		const s = createPersonStore(dir);
		s.writeWiki({
			id: "r17",
			title: "比較表",
			summary: "前回は半減",
			body: "本文",
			lookup: ["つばめ試作"],
		});
		const pointer = s.searchMemories("つばめ試作")[0]!;
		expect(pointer.wiki?.id).toBe("r17");
		expect(s.searchMemories("つばめ試作", 8, "user")).toEqual([]);
		expect(s.selfMemories()).toEqual([]);
		const other = createPersonStore(dir);
		expect(other.searchMemories("つばめ試作")[0]).toEqual(pointer);
		const revised = other.writeWiki({
			id: "r17",
			title: "比較表",
			summary: "訂正後は同数",
			body: "訂正",
		});
		expect(
			other.searchMemories("つばめ試作").map((m) => m.wiki?.revision),
		).toEqual([revised.revision!]);
		expect(other.searchMemories("半減")).toEqual([]);
		const fresh = createPersonStore(dir);
		expect(fresh.isSuppressed(pointer.id)).toBeTrue();
		expect(fresh.forgetMemories("同数")).toBe(1);
		for (const store of [fresh, createPersonStore(dir)]) {
			expect(store.readWiki("r17")).toBeNull();
			expect(store.searchMemories("つばめ試作")).toEqual([]);
			expect(store.listWiki()).toEqual([]);
		}
		const later = fresh.writeWiki({
			id: "r17",
			title: "比較表",
			body: "再出発",
			append: true,
		});
		expect(later.body).toBe("再出発");
		expect(fresh.searchMemories("再出発")[0]?.wiki?.id).toBe("r17");
	});
});
test("Wiki without an index row is searchable and can still be forgotten permanently", () => {
	withTempDir((dir) => {
		const s = createPersonStore(dir);
		s.writeWiki({ id: "legacy", title: "旧記録", body: "古地図" });
		writeFileSync(join(dir, "memory.jsonl"), "");
		const warm = createPersonStore(dir);
		expect(warm.searchMemories("古地図")[0]?.wiki?.id).toBe("legacy");
		expect(warm.forgetMemories("旧記録")).toBe(1);
		expect(createPersonStore(dir).searchMemories("古地図")).toEqual([]);
	});
});
test("a forgotten source withdraws a dependent note from both search paths", () => {
	withTempDir((dir) => {
		const s = createPersonStore(dir);
		const source = s.addMemory({ origin: "user", text: "図書館の記録" });
		s.writeWiki({ id: "x", title: "調査", body: "古地図", refs: [source.id] });
		expect(s.searchMemories("古地図")).toHaveLength(1);
		s.forgetMemories(source.id);
		expect(s.searchWiki("古地図")).toEqual([]);
		expect(s.listMemories()).toEqual([]);
		expect(createPersonStore(dir).searchMemories("古地図")).toEqual([]);
	});
});

test("correction removes pointers citing the superseded evidence from an already warm index", () => {
	withTempDir((dir) => {
		const s = createPersonStore(dir);
		const source = s.addMemory({ origin: "user", text: "前の観測" });
		s.writeWiki({ id: "x", title: "調査", body: "古地図", refs: [source.id] });
		expect(s.listMemories()).toHaveLength(2);
		s.upsertMemory({
			origin: "user",
			replaceId: source.id,
			text: "訂正した観測",
		});
		expect(s.searchMemories("古地図")).toEqual([]);
		expect(s.recentMemories().map((m) => m.text)).toEqual(["訂正した観測"]);
		expect(s.listMemories()).toEqual(createPersonStore(dir).listMemories());
	});
});
