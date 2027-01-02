import type { PersonStore } from "./store.ts";
import type {
	AskDraft,
	ConversationState,
	GatheredEvidence,
	ToolCallRequest,
} from "./types.ts";
import { textSimilarity } from "./search.ts";

// Reuse in the existing generation calls. Never turn this into a gate for
// exploration, a promised report, a correction, or a permission request.
export const conversationalFollowup =
	"任意の雑談では、直前の返答と同じ共感や要約、相手の話の言い換えを前置きにも使わない。新しく浮かんだ自分の感情・連想・気づき・疑問や一緒に試せることが残れば、そこから自然に話し始める。無理に質問を作らない。";

export function readingIntervalMs(intervalSec: number, textLength: number) {
	return intervalSec > 0
		? Math.max(
				intervalSec * 1000,
				Math.min(45_000, Math.round(textLength * 55)),
			)
		: 0;
}

// Reassess a reply from the new exchange itself. Only explicit agreements
// can still govern the conversation across a change of subject.
export function continuingWait(state: ConversationState) {
	const wait = state.wait;
	return wait?.mode === "partner" || wait?.mode === "listen" ? wait : undefined;
}

// Think can finish a single conversational sentence. Its delivery permission
// is valid only in this process and for exactly the context it saw.
const ready = new WeakMap<
	PersonStore,
	{
		id: string;
		text: string;
		kind: AskDraft["kind"];
		speech: number;
		withdrawal: number;
		memory: number | null;
	}
>();

// An ungrounded greeting or a memory-based draft depends on the whole
// snapshot. An exchange-only sentence has explicit, independently checked refs.
export function markReady(
	store: PersonStore,
	draft: AskDraft,
	memory: number | null,
) {
	ready.set(store, {
		id: draft.id,
		text: draft.text,
		kind: draft.kind,
		speech: store.speechRevision,
		withdrawal: store.withdrawalRevision,
		memory,
	});
}

export function readyNow(
	store: PersonStore,
	draft: AskDraft,
	now: number,
	readingEndsAt: number,
) {
	const token = ready.get(store);
	// A scheduled pause and reading time don't consume the short delivery
	// window. Typing, being away or a late poll never renew it.
	const earliest = Math.max(
		draft.createdAt,
		draft.notBefore ?? 0,
		readingEndsAt,
	);
	return (
		token?.id === draft.id &&
		token.text === draft.text &&
		token.kind === draft.kind &&
		token.speech === store.speechRevision &&
		token.withdrawal === store.withdrawalRevision &&
		(token.memory === null || token.memory === store.memoryRevision) &&
		draft.userTurnId === store.latestUserId() &&
		draft.status === "draft" &&
		!draft.holds &&
		!draft.proposalId &&
		!draft.report &&
		!draft.finding &&
		now >= earliest &&
		now - earliest < 30_000 &&
		!draft.refs.some((ref) => store.isSuppressed(ref))
	);
}

export function dueReport(draft: AskDraft, now: number) {
	const { request, report } = draft;
	return !!(
		report &&
		request?.userTurnId &&
		request.id === report.requestId &&
		(draft.notBefore ?? 0) <= now &&
		(request.notifyAt ?? 0) <= now &&
		(request.notify === "completion" ||
			(request.notify === "return" && request.returned) ||
			(!request.notify && request.notifyAt !== undefined))
	);
}

// Apply the same narrow exception both before Gate and at the commit point.
// A checked fact is a candidate only. Gate must still establish an error.
export function turnAllows(
	state: ConversationState,
	draft: AskDraft,
	now: number,
) {
	const { wait } = state;
	if (!wait) return true;
	if (wait.mode !== "question") return false;
	return (
		dueReport(draft, now) ||
		(draft.verifiesReply === wait.sourceId &&
			isFindingShare(draft) &&
			draft.origin === "web" &&
			!!draft.finding?.refs.length)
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

// Shared by the direct lookup and delegated paths. The model interprets
// uncertainty, follow-ups and the user's research preferences.
export const verifyFacts =
	"答えの核心が不確かなら、検索の明示依頼や許可を待たず、このターンで公開資料を確認する。特に初出・発明者・年代・製品の区別など、定義や似た名前で答えが変わる事実は一次資料で照合する。以前の自分の回答は根拠にならない。「必要なら調べる」と提案だけで終えない。検索不要の指定、雑談・創作・感想、手元の根拠で十分な時は検索しない。";

export const useSources = [
	verifyFacts,
	"今回の資料、過去の調査（priorResearch）、Wikiと記憶のうち、関連する根拠を使う。手元の数値やファイルは直接読み、すでに根拠が十分な点は再検索しない。",
	"検索には web_search と fetch_url を使う。ユーザーに検索を頼まれたときは検索する。日程・開催状況など今の事実を問われ、手元に有効な根拠がなければ、検索を頼まれていなくても Web検索や公開URLの取得で確認を試みる。会話や記録にある固有名を検索に使い、根拠が見つからなければ確認できなかった点を伝える。一次資料での裏付けや新しい疑問・比較にも外部情報を使う。検索で得たい情報を gap に短く示す。",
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
