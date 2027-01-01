import type { PersonStore } from "./store.ts";
import type { AskDraft, ToolCallRequest } from "./types.ts";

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

// A tool batch is decided before the model sees any of its results. Consume
// the local reads first; do not pay for speculative searches in that batch.
const local = new Set([
	"sandbox_list",
	"sandbox_read",
	"wiki_read",
	"memory_search",
	"feed_check",
]);
export const useSources =
	"先に今回の資料、過去の調査（priorResearch）、Wikiと記憶を使う。すでに分かることを再質問・再検索しない。手元の数値やファイルは直接読む。外部照合・最新情報・ユーザーが希望した検索に限り、不足点を gap に明記して外部を調べる。手元の読み取りと外部検索を同時に要求しない。";
export const gap = {
	type: "string",
	description: "手元の情報だけでは答えられない点や外部照合が必要な理由",
};

export function createSearchBudget(hasLocalEvidence: boolean, limit = 2) {
	const seen = new Set<string>();
	return (
		call: ToolCallRequest,
		calls: readonly ToolCallRequest[],
		args: Record<string, unknown>,
	) => {
		if (local.has(call.name)) hasLocalEvidence = true;
		if (call.name !== "web_search" && call.name !== "fetch_url") return null;
		if (calls.some((c) => local.has(c.name))) return "read_local_first";
		const target = String(
			args[call.name === "web_search" ? "query" : "url"] ?? "",
		).trim();
		if (!target) return "empty_target";
		const reason = args.gap;
		const key =
			call.name +
			":" +
			(call.name === "web_search"
				? target.normalize("NFKC").toLowerCase()
				: target);
		if (seen.has(key)) return "duplicate_query";
		if (seen.size >= limit) return "turn_search_limit";
		if (
			(hasLocalEvidence || seen.size) &&
			!(typeof reason === "string" && reason.trim())
		)
			return "explain_missing_evidence";
		seen.add(key);
		return null;
	};
}
