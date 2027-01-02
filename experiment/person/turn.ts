import type { PersonStore } from "./store.ts";
import type { AskDraft, GatheredEvidence, ToolCallRequest } from "./types.ts";
import { textSimilarity } from "./search.ts";

// Think can finish a single conversational sentence. Its delivery permission
// is valid only in this process and for exactly the context it saw.
const ready = new WeakMap<
	PersonStore,
	{
		id: string;
		text: string;
		kind: AskDraft["kind"];
		speech: number;
		memory: number;
	}
>();

export function markReady(store: PersonStore, draft: AskDraft) {
	ready.set(store, {
		id: draft.id,
		text: draft.text,
		kind: draft.kind,
		speech: store.speechRevision,
		memory: store.memoryRevision,
	});
}

export function readyNow(store: PersonStore, draft: AskDraft, now: number) {
	const token = ready.get(store);
	return (
		token?.id === draft.id &&
		token.text === draft.text &&
		token.kind === draft.kind &&
		token.speech === store.speechRevision &&
		token.memory === store.memoryRevision &&
		draft.status === "draft" &&
		!draft.holds &&
		!draft.proposalId &&
		!draft.report &&
		!draft.finding &&
		now >= draft.createdAt &&
		now - draft.createdAt < 30_000 &&
		!draft.refs.some((ref) => store.isSuppressed(ref))
	);
}

// A versioned finding can be shared without requesting a second reply.
export function isFindingShare(draft: AskDraft) {
	return (
		draft.kind === "share" &&
		!!draft.finding &&
		!draft.proposalId &&
		!draft.report
	);
}

export function localEvidenceRefs(
	items: readonly GatheredEvidence[],
	updatedWikiId?: string,
	previous: readonly string[] = [],
) {
	return [
		...new Set([...previous, ...items.flatMap((item) => item.localRefs ?? [])]),
	].filter(
		(ref) => !updatedWikiId || !ref.startsWith(`wiki:${updatedWikiId}@`),
	);
}

// A tool batch is decided before the model sees any of its results.
const local = new Set([
	"sandbox_list",
	"sandbox_read",
	"wiki_read",
	"memory_search",
	"feed_check",
]);
const DUPLICATE_QUERY_THRESHOLD = 0.75;

export const useSources = [
	"今回の資料、過去の調査（priorResearch）、Wikiと記憶のうち、関連する根拠を使う。手元の数値やファイルは直接読み、すでに根拠が十分な点は再検索しない。",
	"ユーザーに検索を頼まれたときは検索する。日程・開催状況など今の事実を問われ、手元に有効な根拠がなければ、検索を頼まれていなくても Web検索や公開URLの取得で確認を試みる。会話や記録にある固有名を検索に使い、根拠が見つからなければ確認できなかった点を伝える。一次資料での裏付けや新しい疑問・比較にも外部情報を使う。検索で得たい情報を gap に短く示す。",
	"検索の要否や検索語が手元の読み取り結果に左右されるなら先に読む。読み取り結果によらず外部確認が必要と判断できるなら、外部ツールに gap と independent: true を指定して同じラウンドで要求できる。",
].join("\n");

export const externalSourceOptions = {
	gap: {
		type: "string",
		description: "外部で確かめたい具体的な点や探したい資料",
	},
	independent: {
		type: "boolean",
		description:
			"同時に要求した手元の読み取り結果によらず必要な外部確認なら true",
	},
};

export function isExternalRead(name: string) {
	return name === "web_search" || name === "fetch_url";
}

export function createSearchBudget({
	hasLocalEvidence = false,
	limit = Infinity,
	recentQueries = [],
}: {
	hasLocalEvidence?: boolean;
	limit?: number;
	recentQueries?: readonly string[];
} = {}) {
	const seen = new Set<string>();
	const check = (
		call: ToolCallRequest,
		calls: readonly ToolCallRequest[],
		args: Record<string, unknown>,
	) => {
		if (local.has(call.name) && call.name !== "sandbox_list")
			hasLocalEvidence = true;
		if (!isExternalRead(call.name)) return null;
		const hasGap = typeof args.gap === "string" && !!args.gap.trim();
		if (
			calls.some((c) => local.has(c.name)) &&
			!(args.independent === true && hasGap)
		)
			return "read_local_first";
		const target = String(
			args[call.name === "web_search" ? "query" : "url"] ?? "",
		).trim();
		if (!target) return "empty_target";
		const key =
			call.name +
			":" +
			(call.name === "web_search"
				? target.normalize("NFKC").toLowerCase()
				: target);
		if (seen.has(key)) return "duplicate_query";
		if (seen.size >= limit) return "turn_search_limit";
		if (
			call.name === "web_search" &&
			recentQueries.some(
				(query) => textSimilarity(target, query) >= DUPLICATE_QUERY_THRESHOLD,
			)
		)
			return "duplicate_query";
		if ((hasLocalEvidence || seen.size) && !hasGap)
			return "explain_missing_evidence";
		seen.add(key);
		return null;
	};
	// Planning and execution must use the same count. Keep checking each
	// call because one response can contain several requests at once.
	return Object.assign(check, { remaining: () => limit - seen.size });
}
