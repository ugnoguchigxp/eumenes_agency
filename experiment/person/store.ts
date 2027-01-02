import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	lstatSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createExperienceBook, experienceStateSchema } from "./experience.ts";
import { sandboxFileVersion } from "./sandbox.ts";
import {
	withdrawal,
	withinScope,
	separateRequest,
	type WithdrawalApproval,
} from "./withdrawal.ts";
import { createMemoryIndex } from "./memory-index.ts";
import { rankByRelevance, textSimilarity } from "./search.ts";
import {
	interestAxes,
	memorySubjects,
	origins,
	type AskDraft,
	type AskDraftKind,
	type ChatTurn,
	type ConversationState,
	type DevProposal,
	type DevProposalStatus,
	type FeedItem,
	type FeedSource,
	type InterestAxis,
	type InterestNode,
	type InterestStatus,
	type KnowledgeUnknown,
	type KnowledgeUnknownStatus,
	type MemoryEntry,
	type MemorySubject,
	type Origin,
	type Research,
	type UsageRow,
	type UserUnknown,
	type WikiMeta,
	type WikiNote,
} from "./types.ts";

const INTEREST_DEDUP_THRESHOLD = 0.62;
const MAX_ACTIVE_INTERESTS = 14;
const MEMORY_DEDUP_THRESHOLD = 0.78;
const MEMORY_KEY_DEDUP_THRESHOLD = 0.85;
const UNKNOWN_DEDUP_THRESHOLD = 0.72;
const MAX_OPEN_UNKNOWNS = 8;
const MAX_UNKNOWNS = 50;
const KNOWLEDGE_UNKNOWN_DEDUP_THRESHOLD = 0.72;
const MAX_ACTIVE_KNOWLEDGE_UNKNOWNS = 20;
const MAX_KNOWLEDGE_UNKNOWNS = 120;
const DEV_PROPOSAL_DEDUP_THRESHOLD = 0.72;
const ASK_DEDUP_THRESHOLD = 0.72;
const MAX_PENDING_DEV_PROPOSALS = 3;
const MAX_DEV_PROPOSALS = 100;
const MAX_OPEN_ASKS = 5;
const MAX_ASKS = 100;
const MAX_FEED_ITEMS = 200;
const MAX_WIKI_BODY = 32_000;
const MAX_WIKI_APPEND_CHARS = 3_500;
const GENERIC_HEADING_RE =
	/^(補足|追記|出典|参考|まとめ|要点|結論|限界|残る問い|確認できた事実|実験|検証|メモ|更新|notes?|summary|references?|updates?)/iu;

export type WikiWriteGuardResult =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly reason: string;
			readonly message: string;
	  };

/**
 * Enforces "1 topic = 1 note" atomic Wiki hygiene before writing onto an
 * existing note. Direct `store.writeWiki` remains unrestricted for callers
 * that intentionally manage full rewrites or test fixtures.
 */
export function checkWikiWriteGuard(
	existing: WikiNote | null,
	incoming: {
		readonly title: string;
		readonly body: string;
		readonly append: boolean;
	},
): WikiWriteGuardResult {
	if (!existing) return { ok: true };
	const incomingTitle = incoming.title.trim();
	if (incomingTitle && textSimilarity(incomingTitle, existing.title) < 0.45) {
		return {
			ok: false,
			reason: "topic_mismatch",
			message: `blocked: topic_mismatch（既存ノート「${existing.title}」とテーマが異なります。新しい id/title で別ノートを作り、refs に "wiki:${existing.id}" を入れてください）`,
		};
	}
	if (incoming.append) {
		if (existing.body.length >= MAX_WIKI_APPEND_CHARS) {
			return {
				ok: false,
				reason: "wiki_too_long_for_append",
				message: `blocked: wiki_too_long_for_append（既存ノート「${existing.title}」は ${existing.body.length} 文字あり肥大化しています。別の id/title で独立ノートを作るか、append: false で簡潔に要約してください）`,
			};
		}
		const trimmedBody = incoming.body.trim();
		const headingMatch = /^#{1,2}\s+([^\n]+)/u.exec(trimmedBody);
		const heading = headingMatch?.[1]?.trim() ?? "";
		if (
			existing.body.length >= 800 &&
			heading.length >= 6 &&
			!GENERIC_HEADING_RE.test(heading) &&
			textSimilarity(heading, existing.title) < 0.35
		) {
			return {
				ok: false,
				reason: "new_subtopic_use_new_note",
				message: `blocked: new_subtopic_use_new_note（見出し「${heading}」は既存ノート「${existing.title}」とは別のサブトピックです。新しいノートに分けて refs に "wiki:${existing.id}" を入れてください）`,
			};
		}
	} else if (
		existing.body.length >= 1_500 &&
		textSimilarity(incoming.body.slice(0, 800), existing.body.slice(0, 800)) <
			0.2
	) {
		return {
			ok: false,
			reason: "different_topic_overwrite",
			message: `blocked: different_topic_overwrite（既存ノート「${existing.title}」を別内容で上書きしようとしています。新しい id/title で別ノートを作ってください）`,
		};
	}
	return { ok: true };
}

const originSet = new Set<string>(origins);
const subjectSet = new Set<string>(memorySubjects);
const axisSet = new Set<string>(interestAxes);
const isOrigin = (v: unknown): v is Origin =>
	typeof v === "string" && originSet.has(v);
const isSubject = (v: unknown): v is MemorySubject =>
	typeof v === "string" && subjectSet.has(v);
const isAxis = (v: unknown): v is InterestAxis =>
	typeof v === "string" && axisSet.has(v);

function ensureDir(dir: string) {
	mkdirSync(dir, { recursive: true });
}

function writeJsonAtomic(path: string, data: unknown) {
	ensureDir(resolve(path, ".."));
	const tmp = `${path}.tmp-${crypto.randomUUID().slice(0, 8)}`;
	writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
	renameSync(tmp, path);
}

function readJsonOr<T>(path: string, fallback: T): T {
	if (!existsSync(path)) return fallback;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return fallback;
	}
}

function readJsonl<T>(path: string): T[] {
	if (!existsSync(path)) return [];
	const out: T[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			out.push(JSON.parse(trimmed) as T);
		} catch {
			// Skip malformed trailing line.
		}
	}
	return out;
}

function appendJsonl(path: string, row: unknown) {
	ensureDir(resolve(path, ".."));
	appendFileSync(path, `${JSON.stringify(row)}\n`, "utf8");
}

function normalizeMemory(
	raw: Partial<MemoryEntry> & { id: string; text: string },
): MemoryEntry {
	const origin: Origin = isOrigin(raw.origin) ? raw.origin : "self_thought";
	const subject: MemorySubject = isSubject(raw.subject)
		? raw.subject
		: origin === "user"
			? "user"
			: "self";
	return {
		id: raw.id,
		at: typeof raw.at === "number" ? raw.at : 0,
		subject,
		...(subject === "user" &&
		(raw.kind === "suggestion" || raw.kind === "preference")
			? { kind: raw.kind }
			: {}),
		origin,
		text: raw.text,
		...(raw.wiki &&
		typeof raw.wiki.id === "string" &&
		typeof raw.wiki.revision === "string"
			? { wiki: { id: raw.wiki.id, revision: raw.wiki.revision } }
			: {}),
		...(typeof raw.key === "string" && raw.key ? { key: raw.key } : {}),
		...(typeof raw.supersededBy === "string" && raw.supersededBy
			? { supersededBy: raw.supersededBy }
			: {}),
		tags: Array.isArray(raw.tags) ? raw.tags : [],
		refs: Array.isArray(raw.refs) ? raw.refs : [],
		...(raw.forgotten ? { forgotten: true } : {}),
	};
}

function normalizeInterest(
	raw: Partial<InterestNode> & { id: string; topic: string },
): InterestNode {
	const origin: Origin = isOrigin(raw.origin) ? raw.origin : "self_thought";
	const axis: InterestAxis = isAxis(raw.axis)
		? raw.axis
		: origin === "user"
			? "user"
			: "self";
	return {
		id: raw.id,
		topic: raw.topic,
		why: typeof raw.why === "string" ? raw.why : "",
		axis,
		status: raw.status ?? "active",
		origin,
		derivedFrom: raw.derivedFrom ?? null,
		steps: typeof raw.steps === "number" ? raw.steps : 0,
		staleSteps: typeof raw.staleSteps === "number" ? raw.staleSteps : 0,
		createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
		updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
		notes: Array.isArray(raw.notes) ? raw.notes : [],
	};
}

function safeWikiId(raw: string): string {
	const cleaned = raw
		.normalize("NFKC")
		.toLowerCase()
		.replace(
			/[^a-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}_-]+/gu,
			"-",
		)
		.replace(/^-+|-+$/gu, "")
		.slice(0, 64);
	return cleaned || `note-${crypto.randomUUID().slice(0, 8)}`;
}

function formatWikiFile(note: WikiNote): string {
	const meta: WikiMeta = {
		id: note.id,
		...(note.revision ? { revision: note.revision } : {}),
		title: note.title,
		tags: note.tags,
		origins: note.origins,
		refs: note.refs,
		openQuestions: note.openQuestions,
		summary: note.summary,
		updatedAt: note.updatedAt,
	};
	return `<!--META\n${JSON.stringify(meta, null, 2)}\nMETA-->\n\n${note.body.trim()}\n`;
}

function parseWikiFile(fallbackId: string, raw: string): WikiNote | null {
	const match = /^<!--META\n([\s\S]*?)\nMETA-->\n?([\s\S]*)$/u.exec(raw);
	if (!match) {
		const body = raw.trim();
		if (!body) return null;
		return {
			id: fallbackId,
			title: fallbackId,
			tags: [],
			origins: ["self_thought"],
			refs: [],
			openQuestions: [],
			summary: body.slice(0, 120),
			updatedAt: 0,
			body,
		};
	}
	try {
		const parsed = JSON.parse(match[1]!) as Partial<WikiMeta>;
		const body = (match[2] ?? "").trim();
		const validOrigins = Array.isArray(parsed.origins)
			? parsed.origins.filter(isOrigin)
			: [];
		return {
			...(typeof parsed.revision === "string"
				? { revision: parsed.revision }
				: {}),
			id: typeof parsed.id === "string" && parsed.id ? parsed.id : fallbackId,
			title:
				typeof parsed.title === "string" && parsed.title
					? parsed.title
					: fallbackId,
			tags: Array.isArray(parsed.tags)
				? parsed.tags.filter((t): t is string => typeof t === "string")
				: [],
			origins: validOrigins.length > 0 ? validOrigins : ["self_thought"],
			refs: Array.isArray(parsed.refs)
				? parsed.refs.filter((r): r is string => typeof r === "string")
				: [],
			openQuestions: Array.isArray(parsed.openQuestions)
				? parsed.openQuestions.filter(
						(q): q is string => typeof q === "string" && q.trim() !== "",
					)
				: [],
			summary:
				typeof parsed.summary === "string" && parsed.summary
					? parsed.summary
					: body.slice(0, 120),
			updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
			body,
		};
	} catch {
		return null;
	}
}

const owner = ".person-store-v1";
const ownedFiles = [
	"memory.jsonl",
	"memory-cursor.json",
	"unknowns.json",
	"knowledge-unknowns.json",
	"interests.json",
	"feeds.json",
	"research.json",
	"dev-proposals.json",
	"asks.json",
	"chat.jsonl",
	"trace.jsonl",
	"usage.jsonl",
	"reservations.json",
	"experiences.json",
	"conversation.json",
	"withdrawals.json",
	"wiki",
	"sandbox",
];

export function resetPersonData(dataDir: string) {
	const dir = resolve(dataDir);
	if (!existsSync(dir)) return;
	if (lstatSync(dir).isSymbolicLink()) throw Error("fresh_symlink");
	if (!readdirSync(dir).length) return;
	const marker = join(dir, owner);
	if (
		!lstatSync(marker, { throwIfNoEntry: false })?.isFile() ||
		readFileSync(marker, "utf8") !== "person-v1"
	)
		throw Error(
			"fresh_unowned_directory: Person 専用の新しい保存先を指定してください",
		);
	const paths = ownedFiles.filter((name) => existsSync(join(dir, name)));
	if (!paths.length) return;
	const archive = join(dir, ".before-fresh-" + crypto.randomUUID());
	mkdirSync(archive, { mode: 0o700 });
	for (const name of paths) renameSync(join(dir, name), join(archive, name));
	return archive;
}

interface FeedsState {
	sources: FeedSource[];
	items: FeedItem[];
}

export interface PersonStore {
	readonly dataDir: string;
	readonly sandboxDir: string;
	readonly wikiDir: string;
	readonly experience: ReturnType<typeof createExperienceBook>;
	// Memory
	readonly memoryRevision: number;
	readonly wikiRevision: number;
	consolidatedUserId(): string | null;
	markConsolidated(userId: string): void;
	addMemory(input: {
		subject?: MemorySubject;
		origin: Origin;
		text: string;
		tags?: readonly string[];
		refs?: readonly string[];
		at?: number;
	}): MemoryEntry;
	addMemoryIfNew(input: {
		subject?: MemorySubject;
		origin: Origin;
		text: string;
		tags?: readonly string[];
		refs?: readonly string[];
		at?: number;
	}): { readonly entry: MemoryEntry; readonly created: boolean };
	upsertMemory(input: {
		kind?: MemoryEntry["kind"];
		subject?: MemorySubject;
		origin: Origin;
		text: string;
		key?: string;
		replaceId?: string | null;
		tags?: readonly string[];
		refs?: readonly string[];
		at?: number;
	}): {
		readonly entry: MemoryEntry;
		readonly created: boolean;
		readonly replaced: boolean;
	};
	forgetMemories(
		queryOrId: string,
		turnId?: string,
		fragments?: readonly string[],
	): number;
	withdrawForTurn(
		queryOrId: string,
		turnId?: string,
		fragments?: readonly string[],
		approval?: WithdrawalApproval,
	): { count: number; remaining?: string };
	readonly withdrawalRevision: number;
	onWithdrawal(fn: () => void): () => void;
	conversation(): ConversationState;
	setConversation(state: ConversationState): void;
	cancelReport(id: string): boolean;
	confirmReturn(currentTurnId: string): void;
	expireDrafts(reason: string): void;
	isSuppressed(ref: string): boolean;
	recentMemories(limit?: number): MemoryEntry[];
	userMemories(limit?: number): MemoryEntry[];
	selfMemories(limit?: number): MemoryEntry[];
	searchMemories(
		query: string,
		limit?: number,
		subject?: MemorySubject,
	): MemoryEntry[];
	listMemories(): MemoryEntry[];
	// User Unknowns (knowledge gaps about the user)
	listUnknowns(): UserUnknown[];
	openUnknowns(limit?: number): UserUnknown[];
	addUnknown(input: {
		topic: string;
		question: string;
		why: string;
		at?: number;
	}): {
		readonly unknown: UserUnknown | null;
		readonly created: boolean;
		readonly reason?: string;
	};
	resolveUnknown(
		id: string,
		status: "answered" | "dismissed",
		at?: number,
	): UserUnknown | null;
	// Knowledge Unknowns (reading-triggered unanswered questions)
	listKnowledgeUnknowns(
		statuses?: readonly KnowledgeUnknownStatus[],
	): KnowledgeUnknown[];
	getKnowledgeUnknown(id: string): KnowledgeUnknown | null;
	addKnowledgeUnknown(input: {
		topic: string;
		question: string;
		why: string;
		sourceWikiId?: string | null;
		sourceRef?: string | null;
		interestId?: string | null;
		at?: number;
	}): {
		readonly unknown: KnowledgeUnknown | null;
		readonly created: boolean;
		readonly reason?: string;
	};
	updateKnowledgeUnknown(
		id: string,
		status: KnowledgeUnknownStatus,
		patch?: {
			verdictReason?: string;
			resolvedByWikiId?: string;
			at?: number;
		},
	): KnowledgeUnknown | null;
	// Interests
	listInterests(): InterestNode[];
	getInterest(id: string): InterestNode | null;
	seedInterest(
		topic: string,
		why: string,
		at?: number,
		axis?: InterestAxis,
	): {
		readonly node: InterestNode;
		readonly created: boolean;
	};
	spawnInterest(input: {
		topic: string;
		why: string;
		derivedFrom: string | null;
		axis?: InterestAxis;
		origin?: Origin;
		at?: number;
	}): { readonly node: InterestNode; readonly created: boolean };
	updateInterest(
		id: string,
		patch: {
			status?: InterestStatus;
			why?: string;
			note?: string;
			at?: number;
		},
	): InterestNode | null;
	recordInterestStep(
		id: string,
		novel: boolean,
		at?: number,
	): InterestNode | null;
	// Wiki
	writeWiki(input: {
		lookup?: readonly string[];
		id?: string;
		title: string;
		body: string;
		summary?: string;
		tags?: readonly string[];
		origins?: readonly Origin[];
		refs?: readonly string[];
		openQuestions?: readonly string[];
		append?: boolean;
		at?: number;
	}): WikiNote;
	readWiki(idOrTitle: string): WikiNote | null;
	listWiki(): WikiMeta[];
	wikiWithOpenQuestions(limit?: number): WikiMeta[];
	searchWiki(query: string, limit?: number): WikiMeta[];
	// Feeds
	listFeeds(): FeedSource[];
	addFeed(
		name: string,
		url: string,
	): { readonly source: FeedSource; readonly created: boolean };
	setFeedStatus(id: string, checkedAt: number, error: string | null): void;
	upsertFeedItems(items: readonly FeedItem[]): number;
	unreadFeedItems(limit?: number): FeedItem[];
	recentFeedItems(limit?: number): FeedItem[];
	seenFeedIds(): Set<string>;
	markFeedsRead(ids: readonly string[]): void;
	// Only active research and one interrupted investigation are retained.
	research(): readonly Research[];
	researchForPrompt(): readonly Research[];
	saveResearch(items: readonly Research[]): void;
	// Dev Proposals
	listDevProposals(): DevProposal[];
	getDevProposal(id: string): DevProposal | null;
	proposeDevelopment(input: {
		title: string;
		goal: string;
		plan: string;
		operations?: NonNullable<DevProposal["operations"]>;
		interestId?: string | null;
		at?: number;
	}): {
		readonly proposal: DevProposal | null;
		readonly created: boolean;
		readonly reason?: string;
	};
	setDevProposalStatus(
		id: string,
		status: DevProposalStatus,
		patch?: {
			decisionReason?: string;
			approval?: NonNullable<DevProposal["approval"]>;
			result?: NonNullable<DevProposal["result"]>;
			resultSummary?: string;
			files?: readonly string[];
			at?: number;
		},
	): DevProposal | null;
	// Pre-created Ask Drafts
	listAsks(): AskDraft[];
	draftAsks(): AskDraft[];
	hasTurnDraft(): boolean;
	enqueueAsk(input: {
		notBefore?: number;
		verifiesReply?: string;
		kind: AskDraftKind;
		topic: string;
		text: string;
		whyForUser: string;
		origin: Origin;
		refs?: readonly string[];
		interestId?: string | null;
		proposalId?: string;
		finding?: NonNullable<AskDraft["finding"]>;
		report?: NonNullable<AskDraft["report"]>;
		request?: NonNullable<AskDraft["request"]>;
		at?: number;
	}): {
		readonly ask: AskDraft | null;
		readonly created: boolean;
		readonly reason?: string;
	};
	setAskStatus(
		id: string,
		status: AskDraft["status"],
		decisionReason?: string,
		at?: number,
	): AskDraft | null;
	incrementAskHold(id: string, reason: string, at?: number): AskDraft | null;
	// Synchronous changes that invalidate a pending speech decision.
	readonly speechRevision: number;
	openQuestion(): ChatTurn | null;
	latestUserId(): string | null;
	// Chat / Trace / Usage
	appendChat(turn: Omit<ChatTurn, "id"> & { id?: string }): ChatTurn;
	recentChat(limit?: number): ChatTurn[];
	appendTrace(event: Record<string, unknown>): void;
	reserveUsage(ceiling: number, limit: number): string | number;
	appendUsage(row: UsageRow, reservation?: string): void;
	spentUsd(): number;
	usageSummary(): {
		readonly calls: number;
		readonly usd: number;
		readonly reservedUsd: number;
		readonly inputTokens: number;
		readonly cacheReadTokens: number;
		readonly cacheWriteTokens: number;
	};
}

export function createPersonStore(
	dataDir: string,
	now: () => number = () => Date.now(),
): PersonStore {
	const root = resolve(dataDir);
	const wikiDir = join(root, "wiki");
	const sandboxDir = join(root, "sandbox");
	const memoryPath = join(root, "memory.jsonl");
	const cursorPath = join(root, "memory-cursor.json");
	const unknownsPath = join(root, "unknowns.json");
	const knowledgeUnknownsPath = join(root, "knowledge-unknowns.json");
	const interestsPath = join(root, "interests.json");
	const feedsPath = join(root, "feeds.json");
	const researchPath = join(root, "research.json");
	let research: readonly Research[] | undefined;
	const devProposalsPath = join(root, "dev-proposals.json");
	const asksPath = join(root, "asks.json");
	const chatPath = join(root, "chat.jsonl");
	const tracePath = join(root, "trace.jsonl");
	const conversationPath = join(root, "conversation.json");
	let state: ConversationState = existsSync(conversationPath)
		? JSON.parse(readFileSync(conversationPath, "utf8"))
		: {};
	const withdrawalsPath = join(root, "withdrawals.json");
	const withdrawn = new Set<string>(
		existsSync(withdrawalsPath)
			? JSON.parse(readFileSync(withdrawalsPath, "utf8"))
			: [],
	);
	let withdrawalRevision = 0;
	const withdrawalHooks = new Set<() => void>();
	const usagePath = join(root, "usage.jsonl");
	const reservationsPath = join(root, "reservations.json");
	// One writer per Person store. Reserve synchronously before starting any HTTP.
	// A crash between usage append and release may overcount, never undercount.
	const emptyUsage = () => ({
		calls: 0,
		usd: 0,
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	});
	let totals: ReturnType<typeof emptyUsage> | undefined;
	function accumulate(summary: ReturnType<typeof emptyUsage>, row: UsageRow) {
		summary.calls++;
		summary.usd += row.usd;
		summary.inputTokens += row.inputTokens ?? 0;
		summary.cacheReadTokens += row.cacheReadTokens ?? 0;
		summary.cacheWriteTokens += row.cacheWriteTokens ?? 0;
	}
	const usage = () => {
		if (!totals) {
			const rows: UsageRow[] = existsSync(usagePath)
				? readFileSync(usagePath, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((l) => JSON.parse(l))
				: [];
			const summary = emptyUsage();
			for (const row of rows) {
				if (!Number.isFinite(row.usd) || row.usd < 0)
					throw Error("invalid_usage");
				accumulate(summary, row);
			}
			totals = summary;
		}
		return totals;
	};
	const reservations = (): Record<string, number> =>
		existsSync(reservationsPath)
			? JSON.parse(readFileSync(reservationsPath, "utf8"))
			: {};
	const reserved = (pending: Record<string, number>) =>
		Object.values(pending).reduce((total, amount) => {
			if (!Number.isFinite(amount) || amount <= 0)
				throw Error("invalid_reservation");
			return total + amount;
		}, 0);

	ensureDir(root);
	if (!readdirSync(root).length)
		writeFileSync(join(root, owner), "person-v1", { flag: "wx", mode: 0o600 });
	ensureDir(wikiDir);
	ensureDir(sandboxDir);

	// One writer per person. Build once on first use and publish only after
	// the append / atomic replacement succeeds.
	let memoryRevision = 0;
	let wikiRevision = 0;
	let memorySnapshot: MemoryEntry[] | undefined;
	let index: ReturnType<typeof createMemoryIndex> | undefined;
	const loadMemories = () =>
		(memorySnapshot ??= readJsonl<
			Partial<MemoryEntry> & { id: string; text: string }
		>(memoryPath).map(normalizeMemory));
	// Wiki pointers are searchable alongside personal memories but never
	// appear as personal facts or as candidates for semantic replacement.
	const memories = () => {
		if (!index) {
			const rows = loadMemories();
			const current = new Map(loadWikiNotes().map((note) => [note.id, note]));
			const live = rows.filter((m) => {
				if (withdrawn.has(m.id)) return false;
				if (!m.wiki) return true;
				const note = current.get(m.wiki.id);
				if (!note || m.wiki.revision !== (note.revision ?? "legacy"))
					return false;
				current.delete(note.id);
				return true;
			});
			// Older stores and an interrupted two-file write recover from the
			// canonical note, without a startup migration or another LLM call.
			index = createMemoryIndex([
				...live,
				...[...current.values()].map((note) => wikiPointer(note)),
			]);
		}
		return index;
	};
	const appendMemory = (entry: MemoryEntry) => {
		appendJsonl(memoryPath, entry);
		if (entry.wiki) suppressed?.delete(`wiki:${entry.wiki.id}`);
		memorySnapshot?.push(entry);
		index?.add(entry);
		memoryRevision++;
	};
	let suppressed: Set<string> | undefined;
	const blockedRefs = () => {
		if (!suppressed) {
			suppressed = new Set<string>(withdrawn);
			const rows = loadMemories();
			const byId = new Map(rows.map((m) => [m.id, m]));
			for (const m of rows) {
				if (!m.forgotten && !m.supersededBy) continue;
				suppressed.add(m.id);
				if (m.wiki && m.forgotten) suppressed.add(`wiki:${m.wiki.id}`);
				const successor = m.supersededBy ? byId.get(m.supersededBy) : undefined;
				for (const ref of m.refs) {
					// A paraphrase still cites its source. Explicit forget wins.
					if (
						ref.startsWith("msg-") &&
						(m.forgotten || !successor?.refs.includes(ref))
					)
						suppressed.add(ref);
				}
			}
			for (const m of rows)
				if (m.wiki && !m.forgotten && !m.supersededBy)
					suppressed.delete(`wiki:${m.wiki.id}`);
		}
		return suppressed;
	};
	const loadUnknowns = () => readJsonOr<UserUnknown[]>(unknownsPath, []);
	const saveUnknowns = (items: readonly UserUnknown[]) =>
		writeJsonAtomic(unknownsPath, items.slice(-MAX_UNKNOWNS));
	const loadKnowledgeUnknowns = () =>
		readJsonOr<KnowledgeUnknown[]>(knowledgeUnknownsPath, []);
	const saveKnowledgeUnknowns = (items: readonly KnowledgeUnknown[]) => {
		if (items.length <= MAX_KNOWLEDGE_UNKNOWNS) {
			writeJsonAtomic(knowledgeUnknownsPath, items);
			return;
		}
		const active = items.filter(
			(u) => u.status === "open" || u.status === "pursue",
		);
		const inactive = items.filter(
			(u) => u.status !== "open" && u.status !== "pursue",
		);
		const keepInactive = Math.max(0, MAX_KNOWLEDGE_UNKNOWNS - active.length);
		const trimmed = [
			...active.slice(-MAX_KNOWLEDGE_UNKNOWNS),
			...(keepInactive > 0 ? inactive.slice(-keepInactive) : []),
		].sort((a, b) => a.createdAt - b.createdAt);
		writeJsonAtomic(knowledgeUnknownsPath, trimmed);
	};
	const rewriteMemories = (rows: MemoryEntry[]) => {
		ensureDir(root);
		const tmp = `${memoryPath}.tmp-${crypto.randomUUID().slice(0, 8)}`;
		const content = rows.length
			? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`
			: "";
		writeFileSync(tmp, content, "utf8");
		renameSync(tmp, memoryPath);
		if (index) {
			const old = loadMemories();
			index.remove(old.filter((m, i) => rows[i] !== m));
			for (const entry of rows.slice(old.length)) index.add(entry);
		}
		memorySnapshot = rows;
		memoryRevision++;
		suppressed = undefined;
		wikiSnapshot = undefined;
		speechRevision++;
		const asks = loadAsks();
		const refs = blockedRefs();
		refreshDrafts(
			asks.filter((a) => a.status === "draft"),
			asks,
			refs,
		);
	};

	// Reuse one validity rule for revisions, withdrawals and both delivery
	// paths. Keep the original assignment, never the stale result or plan.
	const staleSource = (a: AskDraft) =>
		a.request?.localRefs?.some(unavailable) ||
		(a.finding &&
			unavailable("wiki:" + a.finding.id + "@" + a.finding.revision));
	function refreshDrafts(
		drafts: readonly AskDraft[],
		all?: AskDraft[],
		blocked?: Set<string>,
	) {
		const stale = drafts.filter(
			(a) =>
				(a.request && staleSource(a)) ||
				(!a.report &&
					blocked &&
					(a.refs.some((r) => blocked.has(r)) || staleSource(a))),
		);
		if (!stale.length) return;
		const tasks = store.research().slice();
		const priorSize = tasks.length;
		const invalid = new Map<string, string>();
		for (const a of stale) {
			const source =
				a.finding && "wiki:" + a.finding.id + "@" + a.finding.revision;
			const revoked =
				(source && withdrawn.has(source)) ||
				a.refs.some((ref) => withdrawn.has(ref)) ||
				a.request?.localRefs?.some((ref) => withdrawn.has(ref));
			invalid.set(a.id, revoked ? "source_withdrawn" : "source_revised");
			if (!a.request || tasks.some((t) => t.id === a.request!.id)) continue;
			const { localRefs: _old, ...request } = a.request;
			if (request.userTurnId && withdrawn.has(request.userTurnId)) continue;
			tasks.push(request);
		}
		if (tasks.length > priorSize) store.saveResearch(tasks);
		saveAsks(
			(all ?? loadAsks()).map((a) => {
				const reason = invalid.get(a.id);
				return reason
					? {
							...a,
							status: "dropped",
							decisionReason: reason,
							updatedAt: now(),
						}
					: a;
			}),
		);
	}

	const loadInterests = () =>
		readJsonOr<(Partial<InterestNode> & { id: string; topic: string })[]>(
			interestsPath,
			[],
		).map(normalizeInterest);
	const saveInterests = (items: readonly InterestNode[]) =>
		writeJsonAtomic(interestsPath, items);

	const loadFeeds = () =>
		readJsonOr<FeedsState>(feedsPath, { sources: [], items: [] });
	const saveFeeds = (state: FeedsState) => writeJsonAtomic(feedsPath, state);

	let speechRevision = 0;
	// Fold metadata during the first normal chat read. A long gap or restart
	// must not make an unanswered question look answered.
	let indexed = false;
	const tailLimit = 32;
	let chatTail: ChatTurn[] = [];
	let question: ChatTurn | null = null;
	let lastUserId: string | null = null;
	const observe = (turn: ChatTurn) => {
		if (turn.role === "user") lastUserId = turn.id;
		if (turn.purpose === "question" || turn.purpose === "permission")
			question = turn;
		if (question && turn.resolution?.questionTurnId === question.id)
			question = null;
	};
	const loadChat = () => {
		const rows = readJsonl<ChatTurn>(chatPath);
		if (!indexed) {
			for (const row of rows) observe(row);
			if (
				question?.proposalId &&
				!loadDevProposals().some(
					(p) => p.id === question?.proposalId && p.status === "pending",
				)
			)
				question = null;
			chatTail = rows.slice(-tailLimit);
			indexed = true;
		}
		return rows;
	};
	const loadDevProposals = () =>
		readJsonOr<DevProposal[]>(devProposalsPath, []);
	const saveDevProposals = (items: readonly DevProposal[]) => {
		writeJsonAtomic(
			devProposalsPath,
			items.filter(
				(p, i) =>
					i >= items.length - MAX_DEV_PROPOSALS ||
					p.status === "pending" ||
					p.status === "approved",
			),
		);
		speechRevision++;
	};

	let recovered = false;
	let experienceAsks: readonly AskDraft[] | undefined;
	const experiencePath = join(root, "experiences.json");
	// Experience storage is optional. Keep the live session usable if the
	// snapshot is unreadable, and never overwrite an unrecognized snapshot.
	let experienceReadOnly = false;
	function experienceError(operation: "read" | "write", error: unknown) {
		experienceReadOnly = true;
		console.warn(
			`[memory] experiences.json の${operation === "read" ? "読込" : "保存"}に失敗しました。以降の経験はこのセッション内のみ保持します (${error instanceof Error ? error.name : "error"})`,
		);
	}
	// Cache recently written or checked revisions without their note bodies.
	// A cold lookup for two results must not read the whole Wiki.
	const wikiVersions = new Map<
		string,
		Pick<WikiNote, "revision" | "refs"> | null
	>();
	function rememberVersion(
		key: string,
		note: Pick<WikiNote, "revision" | "refs"> | null,
	) {
		if (wikiVersions.size >= 256 && !wikiVersions.has(key))
			wikiVersions.delete(wikiVersions.keys().next().value!);
		wikiVersions.set(
			key,
			note ? { revision: note.revision ?? "legacy", refs: note.refs } : null,
		);
	}
	const invalidFile = (ref: string) => {
		if (!ref.startsWith("file:")) return false;
		const end = ref.indexOf(":", 5);
		if (end === -1) return true;
		try {
			return (
				sandboxFileVersion(sandboxDir, ref.slice(end + 1)) !== ref.slice(5, end)
			);
		} catch {
			return true;
		}
	};
	const versionOf = (key: string) => {
		let version = wikiVersions.get(key);
		if (version === undefined) {
			if (safeWikiId(key) !== key) return null;
			try {
				const note = wikiSnapshot
					? wikiSnapshot.find((n) => n.id === key)
					: parseWikiFile(
							key,
							readFileSync(join(wikiDir, `${key}.md`), "utf8"),
						);
				version = note?.id === key ? note : null;
			} catch {
				version = null;
			}
			rememberVersion(key, version);
		}
		return version;
	};
	const unavailable = (ref: string) => {
		const blocked = blockedRefs();
		if (blocked.has(ref) || invalidFile(ref)) return true;
		if (!ref.startsWith("wiki:") || !ref.includes("@")) return false;
		// Follow only versioned evidence. Ordinary Wiki links are navigation.
		// A visited set handles cycles without expanding an entire topic tree.
		const queue = new Set([ref]);
		for (const id of queue) {
			const version = versionOf(id.slice(5, id.lastIndexOf("@")));
			if (
				!version ||
				id.slice(id.lastIndexOf("@") + 1) !== (version.revision ?? "legacy")
			)
				return true;
			for (const source of version.refs) {
				if (blocked.has(source) || invalidFile(source)) return true;
				if (source.startsWith("wiki:") && source.includes("@"))
					queue.add(source);
			}
		}
		return false;
	};
	const experience = createExperienceBook({
		read: () => {
			try {
				if (existsSync(experiencePath))
					return experienceStateSchema.parse(
						JSON.parse(readFileSync(experiencePath, "utf8")),
					);
			} catch (error) {
				experienceError("read", error);
			}
			return { rows: [], insights: [] };
		},
		write: (state) => {
			if (experienceReadOnly) return;
			try {
				writeJsonAtomic(experiencePath, state);
			} catch (error) {
				experienceError("write", error);
			}
		},
		suppressed: unavailable,
		asks: () => (experienceAsks ??= loadAsks()),
	});
	let pending: AskDraft[] | undefined;
	const live = (a: AskDraft) =>
		a.status === "draft" &&
		(!!a.report || (!a.holds && a.userTurnId === store.latestUserId()));
	const loadAsks = () => {
		const items = readJsonOr<AskDraft[]>(asksPath, []);
		if (!recovered) {
			recovered = true;
			// Reconcile deliveries interrupted between the chat append and status update.
			if (items.some((a) => a.status === "sending")) {
				const delivered = new Set(loadChat().map((m) => m.askId));
				for (const [i, a] of items.entries())
					if (a.status === "sending" && delivered.has(a.id))
						items[i] = { ...a, status: "spoken" };
				saveAsks(items);
			}
		}
		return items;
	};
	const saveAsks = (items: readonly AskDraft[]) => {
		experienceAsks = undefined;
		pending = undefined;
		const kept = items.filter(
			(a, i) =>
				i >= items.length - MAX_ASKS || live(a) || a.status === "sending",
		);
		if (kept.length !== items.length)
			experience.retainDeliveries(items.slice(0, -MAX_ASKS));
		writeJsonAtomic(asksPath, kept);
		speechRevision++;
	};

	let wikiSnapshot: WikiNote[] | undefined;
	const visibleWiki = (note: WikiNote) => {
		const refs = blockedRefs();
		return (
			!refs.has(`wiki:${note.id}@${note.revision ?? "legacy"}`) &&
			!note.refs.some(unavailable)
		);
	};
	const loadWikiNotes = (): WikiNote[] => {
		if (wikiSnapshot) return wikiSnapshot;
		if (!existsSync(wikiDir)) return [];
		const notes: WikiNote[] = [];
		for (const file of readdirSync(wikiDir)) {
			if (!file.endsWith(".md")) continue;
			const id = file.slice(0, -3);
			try {
				const raw = readFileSync(join(wikiDir, file), "utf8");
				const parsed = parseWikiFile(id, raw);
				if (parsed && visibleWiki(parsed)) notes.push(parsed);
			} catch {
				// Ignore unreadable file.
			}
		}
		notes.sort((a, b) => b.updatedAt - a.updatedAt);
		wikiSnapshot = notes;
		queueMicrotask(() => {
			wikiSnapshot = undefined;
		});
		return notes;
	};

	const currentPointer = (store: PersonStore, m: MemoryEntry) => {
		if (!m.wiki) return true;
		const note = store.readWiki(m.wiki.id);
		return (
			note?.id === m.wiki.id && (note.revision ?? "legacy") === m.wiki.revision
		);
	};
	const wikiPointer = (
		note: WikiNote,
		lookup: readonly string[] = [],
	): MemoryEntry => ({
		id: `wiki:${note.id}@${note.revision ?? "legacy"}`,
		wiki: { id: note.id, revision: note.revision ?? "legacy" },
		at: note.updatedAt,
		subject: "self",
		origin: note.origins[0] ?? "self_thought",
		text: `${note.title} — ${note.summary}`,
		tags: [
			...new Set([
				...note.tags,
				...lookup.map((x) => x.trim().slice(0, 160)).filter(Boolean),
			]),
		].slice(0, 16),
		refs: [`wiki:${note.id}`],
	});
	const recordWiki = (
		note: WikiNote,
		prev: WikiNote | null,
		lookup?: readonly string[],
	) => {
		const rows = loadMemories();
		const previous = rows.find(
			(m) => m.wiki?.id === note.id && !m.supersededBy && !m.forgotten,
		);
		// Keep earlier lookup terms when the same investigation is revised.
		const pointer = wikiPointer(note, [
			...(lookup ?? []),
			...(prev && previous ? previous.tags : []),
		]);
		if (!previous) {
			// Include legacy pointers materialized only in the search index.
			const old = index?.all.find((m) => m.wiki?.id === note.id);
			if (old) index?.remove([old]);
			appendMemory(pointer);
			return;
		}
		const next = rows.slice();
		next[rows.indexOf(previous)] = { ...previous, supersededBy: pointer.id };
		next.push(pointer);
		rewriteMemories(next);
	};

	const insertMemory = (input: {
		kind?: MemoryEntry["kind"];
		subject?: MemorySubject;
		origin: Origin;
		text: string;
		tags?: readonly string[];
		refs?: readonly string[];
		at?: number;
	}): { readonly entry: MemoryEntry; readonly created: boolean } => {
		const trimmed = input.text.trim().slice(0, 1000);
		const subject: MemorySubject =
			input.subject ?? (input.origin === "user" ? "user" : "self");
		const existing = memories().duplicate(
			subject,
			trimmed,
			MEMORY_DEDUP_THRESHOLD,
		);
		if (existing) return { entry: existing, created: false };
		const entry: MemoryEntry = {
			id: `mem-${crypto.randomUUID().slice(0, 8)}`,
			at: input.at ?? now(),
			subject,
			...(subject === "user" && input.kind ? { kind: input.kind } : {}),
			origin: input.origin,
			text: trimmed,
			tags: [
				...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)),
			].slice(0, 8),
			refs: [
				...new Set((input.refs ?? []).map((r) => r.trim()).filter(Boolean)),
			].slice(0, 8),
		};
		appendMemory(entry);
		return { entry, created: true };
	};

	const upsertInterest = (
		topic: string,
		why: string,
		status: InterestStatus,
		axis: InterestAxis,
		origin: Origin,
		derivedFrom: string | null,
		at: number,
	) => {
		const trimmedTopic = topic.trim().slice(0, 120);
		const trimmedWhy = why.trim().slice(0, 300);
		const items = loadInterests();
		const existing = items.find(
			(i) => textSimilarity(i.topic, trimmedTopic) >= INTEREST_DEDUP_THRESHOLD,
		);
		if (existing) {
			if (status === "seed" && existing.status !== "seed") {
				const updated: InterestNode = {
					...existing,
					status: "seed",
					axis,
					why: trimmedWhy || existing.why,
					updatedAt: at,
				};
				saveInterests(items.map((x) => (x.id === existing.id ? updated : x)));
				return { node: updated, created: false };
			}
			return { node: existing, created: false };
		}
		const node: InterestNode = {
			id: `int-${crypto.randomUUID().slice(0, 8)}`,
			topic: trimmedTopic,
			why: trimmedWhy,
			axis,
			status,
			origin,
			derivedFrom,
			steps: 0,
			staleSteps: 0,
			createdAt: at,
			updatedAt: at,
			notes: [],
		};
		let nextItems = items;
		if (status === "active") {
			const activeOrSeedCount = items.filter(
				(i) => i.status === "active" || i.status === "seed",
			).length;
			if (activeOrSeedCount >= MAX_ACTIVE_INTERESTS) {
				const oldestActive = items
					.filter((i) => i.status === "active")
					.sort((a, b) => a.updatedAt - b.updatedAt)[0];
				if (oldestActive) {
					nextItems = items.map((i) =>
						i.id === oldestActive.id
							? { ...i, status: "dormant" as const, updatedAt: at }
							: i,
					);
				}
			}
		}
		saveInterests([...nextItems, node]);
		return { node, created: true };
	};

	const store: PersonStore = {
		get withdrawalRevision() {
			return withdrawalRevision;
		},
		onWithdrawal(fn) {
			withdrawalHooks.add(fn);
			return () => {
				withdrawalHooks.delete(fn);
			};
		},
		conversation() {
			return state;
		},
		setConversation(next) {
			writeJsonAtomic(conversationPath, next);
			// Clearing an existing wait cannot race a previously eligible
			// speech decision. Keep the newly delegated simple turn on its fast path.
			if (!state.wait || next.wait) speechRevision++;
			state = next;
		},
		dataDir: root,
		experience,
		consolidatedUserId() {
			const cursor = readJsonOr<unknown>(cursorPath, null);
			return typeof cursor === "string" ? cursor : null;
		},
		markConsolidated(userId) {
			writeJsonAtomic(cursorPath, userId);
		},
		get wikiRevision() {
			return wikiRevision;
		},
		get memoryRevision() {
			return memoryRevision;
		},
		get speechRevision() {
			return speechRevision;
		},
		openQuestion() {
			if (!indexed) loadChat();
			if (
				question &&
				(blockedRefs().has(question.id) ||
					question.refs.some((ref) => blockedRefs().has(ref)))
			)
				question = null;
			return question;
		},
		latestUserId() {
			if (!indexed) loadChat();
			return lastUserId;
		},
		sandboxDir,
		wikiDir,

		addMemory(input) {
			const subject: MemorySubject =
				input.subject ?? (input.origin === "user" ? "user" : "self");
			const entry: MemoryEntry = {
				id: `mem-${crypto.randomUUID().slice(0, 8)}`,
				at: input.at ?? now(),
				subject,
				origin: input.origin,
				text: input.text.trim().slice(0, 1000),
				tags: [
					...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)),
				].slice(0, 8),
				refs: [
					...new Set((input.refs ?? []).map((r) => r.trim()).filter(Boolean)),
				].slice(0, 8),
			};
			appendMemory(entry);
			return entry;
		},

		addMemoryIfNew(input) {
			return insertMemory(input);
		},

		upsertMemory(input) {
			const trimmed = input.text.trim().slice(0, 1000);
			const subject: MemorySubject =
				input.subject ?? (input.origin === "user" ? "user" : "self");
			const rows = loadMemories();
			const replaceId = input.replaceId?.trim() || "";
			let targetIdx = -1;
			if (replaceId) {
				targetIdx = rows.findIndex(
					(r) =>
						!r.forgotten &&
						!r.wiki &&
						!r.supersededBy &&
						r.subject === subject &&
						r.id === replaceId,
				);
			}
			if (targetIdx < 0 && input.key) {
				targetIdx = rows.findIndex(
					(r) =>
						!r.forgotten &&
						!r.supersededBy &&
						r.subject === subject &&
						r.key === input.key,
				);
				if (
					targetIdx >= 0 &&
					textSimilarity(rows[targetIdx]!.text, trimmed) >=
						MEMORY_KEY_DEDUP_THRESHOLD
				) {
					return {
						entry: rows[targetIdx]!,
						created: false,
						replaced: false,
					};
				}
			}
			if (targetIdx >= 0) {
				const prev = rows[targetIdx]!;
				const nextKey = input.key ?? prev.key;
				const entry: MemoryEntry = {
					id: `mem-${crypto.randomUUID().slice(0, 8)}`,
					at: input.at ?? now(),
					subject,
					...(subject === "user" && input.kind ? { kind: input.kind } : {}),
					origin: input.origin,
					text: trimmed,
					...(nextKey ? { key: nextKey } : {}),
					tags: [
						...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)),
					].slice(0, 8),
					refs: [
						...new Set((input.refs ?? []).map((r) => r.trim()).filter(Boolean)),
					].slice(0, 8),
				};
				const next = rows.slice();
				next[targetIdx] = { ...prev, supersededBy: entry.id };
				next.push(entry);
				rewriteMemories(next);
				return { entry, created: true, replaced: true };
			}
			if (input.key) {
				const entry: MemoryEntry = {
					id: `mem-${crypto.randomUUID().slice(0, 8)}`,
					at: input.at ?? now(),
					subject,
					...(subject === "user" && input.kind ? { kind: input.kind } : {}),
					origin: input.origin,
					text: trimmed,
					key: input.key,
					tags: [
						...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)),
					].slice(0, 8),
					refs: [
						...new Set((input.refs ?? []).map((r) => r.trim()).filter(Boolean)),
					].slice(0, 8),
				};
				appendMemory(entry);
				return { entry, created: true, replaced: false };
			}
			const res = insertMemory(input);
			return { ...res, replaced: false };
		},

		listUnknowns() {
			return loadUnknowns();
		},

		openUnknowns(limit = 8) {
			return loadUnknowns()
				.filter((u) => u.status === "open")
				.slice(0, limit);
		},

		addUnknown(input) {
			const topic = input.topic.trim().slice(0, 80);
			const question = input.question.trim().slice(0, 200);
			const why = input.why.trim().slice(0, 200);
			const at = input.at ?? now();
			const items = loadUnknowns();
			const needle = `${topic} ${question}`;
			const existing = items.find(
				(u) =>
					(u.status === "open" || u.status === "answered") &&
					textSimilarity(`${u.topic} ${u.question}`, needle) >=
						UNKNOWN_DEDUP_THRESHOLD,
			);
			if (existing) {
				return { unknown: existing, created: false, reason: "duplicate" };
			}
			const openCount = items.filter((u) => u.status === "open").length;
			if (openCount >= MAX_OPEN_UNKNOWNS) {
				return { unknown: null, created: false, reason: "too_many_open" };
			}
			const unknown: UserUnknown = {
				id: `unk-${crypto.randomUUID().slice(0, 8)}`,
				topic,
				question,
				why,
				status: "open",
				createdAt: at,
				updatedAt: at,
			};
			saveUnknowns([...items, unknown]);
			return { unknown, created: true };
		},

		resolveUnknown(id, status, at = now()) {
			const items = loadUnknowns();
			const idx = items.findIndex((u) => u.id === id);
			if (idx < 0) return null;
			const prev = items[idx]!;
			const updated: UserUnknown = {
				...prev,
				status,
				updatedAt: at,
			};
			items[idx] = updated;
			saveUnknowns(items);
			return updated;
		},

		listKnowledgeUnknowns(statuses) {
			const items = loadKnowledgeUnknowns();
			if (!statuses || statuses.length === 0) return items;
			const set = new Set<KnowledgeUnknownStatus>(statuses);
			return items.filter((u) => set.has(u.status));
		},

		getKnowledgeUnknown(id) {
			return loadKnowledgeUnknowns().find((u) => u.id === id) ?? null;
		},

		addKnowledgeUnknown(input) {
			const topic = input.topic.trim().slice(0, 100);
			const question = input.question.trim().slice(0, 260);
			const why = input.why.trim().slice(0, 240);
			if (!topic || !question) {
				return { unknown: null, created: false, reason: "empty" };
			}
			const at = input.at ?? now();
			const items = loadKnowledgeUnknowns();
			const existing = items.find(
				(u) =>
					textSimilarity(u.question, question) >=
					KNOWLEDGE_UNKNOWN_DEDUP_THRESHOLD,
			);
			if (existing) {
				return { unknown: existing, created: false, reason: "duplicate" };
			}
			const activeCount = items.filter(
				(u) => u.status === "open" || u.status === "pursue",
			).length;
			if (activeCount >= MAX_ACTIVE_KNOWLEDGE_UNKNOWNS) {
				return {
					unknown: null,
					created: false,
					reason: "too_many_knowledge_unknowns",
				};
			}
			const unknown: KnowledgeUnknown = {
				id: `kunk-${crypto.randomUUID().slice(0, 8)}`,
				topic,
				question,
				why,
				sourceWikiId: input.sourceWikiId?.trim() || null,
				sourceRef: input.sourceRef?.trim() || null,
				interestId: input.interestId ?? null,
				status: "open",
				createdAt: at,
				updatedAt: at,
			};
			saveKnowledgeUnknowns([...items, unknown]);
			return { unknown, created: true };
		},

		updateKnowledgeUnknown(id, status, patch = {}) {
			const items = loadKnowledgeUnknowns();
			const idx = items.findIndex((u) => u.id === id);
			if (idx < 0) return null;
			const prev = items[idx]!;
			const updated: KnowledgeUnknown = {
				...prev,
				status,
				updatedAt: patch.at ?? now(),
				...(patch.verdictReason !== undefined
					? { verdictReason: patch.verdictReason.trim().slice(0, 240) }
					: prev.verdictReason !== undefined
						? { verdictReason: prev.verdictReason }
						: {}),
				...(patch.resolvedByWikiId !== undefined
					? { resolvedByWikiId: patch.resolvedByWikiId.trim() }
					: prev.resolvedByWikiId !== undefined
						? { resolvedByWikiId: prev.resolvedByWikiId }
						: {}),
			};
			items[idx] = updated;
			saveKnowledgeUnknowns(items);
			return updated;
		},

		isSuppressed(ref) {
			return unavailable(ref);
		},
		forgetMemories(queryOrId, turnId, fragments) {
			return this.withdrawForTurn(queryOrId, turnId, fragments).count;
		},
		withdrawForTurn(queryOrId, turnId, fragments = [], approval) {
			const q = queryOrId.trim().toLowerCase();
			if (!q || withdrawn.has(q)) return { count: 0 };
			if (turnId && (!approval || this.latestUserId() !== turnId))
				return { count: 0 };
			const rows = loadMemories();
			const ids = new Set(rows.map((r) => r.id));
			const all = [
				...rows,
				...memories().all.filter((m) => m.wiki && !ids.has(m.id)),
			];
			const chat = loadChat().filter((m) => !withdrawn.has(m.id));
			const plan = withdrawal(q, all, chat, loadWikiNotes(), turnId, fragments);
			let remaining: string | undefined;
			if (approval) {
				const user = chat.find((m) => m.id === turnId);
				if (!user || !withinScope(approval, user, all, chat, plan.ids, q))
					return { count: 0 };
				remaining = separateRequest(user.text, approval);
			}
			const selected = all.filter((r) => !r.forgotten && plan.ids.has(r.id));
			const { contains } = plan;
			const related = (value: { id: string }) =>
				plan.ids.has(value.id) || contains(value);
			const forgottenExperiences = experience.forget(q, plan.matches);
			const count =
				selected.length + forgottenExperiences ||
				plan.ids.size ||
				[
					...this.research(),
					...loadInterests(),
					...loadUnknowns(),
					...loadKnowledgeUnknowns(),
					...loadDevProposals(),
					...loadAsks(),
				].filter(related).length;
			if (!count) return { count: 0 };
			if (turnId) plan.ids.add(turnId);
			for (const id of plan.ids) withdrawn.add(id);
			writeJsonAtomic(withdrawalsPath, [...withdrawn]);
			// Invalidate in-flight work before abort handlers can checkpoint it.
			withdrawalRevision++;
			speechRevision++;
			memoryRevision++;
			suppressed = undefined;
			index = undefined;
			wikiSnapshot = undefined;
			for (const fn of withdrawalHooks) fn();
			if (selected.length) {
				const selectedIds = new Set(selected.map((m) => m.id));
				rewriteMemories(
					all
						.filter((r, i) => i < rows.length || selectedIds.has(r.id))
						.map((r) =>
							selectedIds.has(r.id) ? { ...r, forgotten: true } : r,
						),
				);
			}
			if (
				state.wait &&
				(withdrawn.has(state.wait.sourceId) || contains(state.wait))
			) {
				const { wait: _wait, ...rest } = state;
				this.setConversation(rest);
			}
			// The original promise can survive withdrawal of its evidence. A withdrawn
			// assignment or an unsafe goal cannot be put back into the planning prompt.
			const unsafe = (r: Research) =>
				!!(r.userTurnId && withdrawn.has(r.userTurnId)) ||
				contains([r.goal, r.quote, r.files]);
			const safeTasks = this.researchForPrompt()
				.filter((r) => !unsafe(r))
				.map((r) => {
					if (!contains(r)) return r;
					const { next: _next, localRefs: _refs, evidence, ...rest } = r;
					return {
						...rest,
						evidence: (evidence ?? []).filter((e) => !contains(e)),
					};
				});
			const asks = loadAsks();
			for (const a of asks) {
				if (
					a.status !== "draft" ||
					!a.request ||
					unsafe(a.request) ||
					!related(a)
				)
					continue;
				const { localRefs: _refs, ...request } = a.request;
				if (!safeTasks.some((r) => r.id === request.id))
					safeTasks.push(request);
			}
			this.saveResearch(safeTasks);
			const cleanAsks = asks.map((a): AskDraft => {
				if (
					!related(a) &&
					!a.refs.some((ref) => withdrawn.has(ref)) &&
					!(a.request && unsafe(a.request))
				)
					return a;
				// Retain only the status receipt for audit and duplicate prevention.
				return {
					id: a.id,
					kind: a.kind,
					status: a.status === "draft" ? ("dropped" as const) : a.status,
					decisionReason: "source_withdrawn",
					createdAt: a.createdAt,
					updatedAt: now(),
					text: "",
					topic: "",
					whyForUser: "",
					refs: [],
					origin: a.origin,
					interestId: null,
				};
			});
			if (cleanAsks.some((a, i) => a !== asks[i])) saveAsks(cleanAsks);
			const clean = <T extends { id: string }>(
				items: T[],
				save: (rows: T[]) => void,
			) => {
				const kept = items.filter((item) => !related(item));
				if (kept.length !== items.length) save(kept);
			};
			clean(loadUnknowns(), saveUnknowns);
			clean(loadKnowledgeUnknowns(), saveKnowledgeUnknowns);
			clean(loadInterests(), saveInterests);
			clean(loadDevProposals(), saveDevProposals);
			// Do not put any withdrawn literal back into the next model input.
			if (
				remaining &&
				!plan.matches(remaining) &&
				![q, ...fragments].some(
					(s) => s && remaining.toLowerCase().includes(s.toLowerCase()),
				) &&
				chat.some(
					(m) =>
						m.id === turnId && m.role === "user" && m.text.includes(remaining),
				)
			)
				return { count, remaining };
			return { count };
		},

		recentMemories(limit = 12) {
			return memories()
				.all.slice(-limit)
				.reverse()
				.filter((m) => currentPointer(this, m));
		},

		userMemories(limit = 12) {
			return memories().bySubject.user.slice(-limit).reverse();
		},

		selfMemories(limit = 12) {
			return memories().personalSelf.slice(-limit).reverse();
		},

		searchMemories(query, limit = 8, subject) {
			return memories()
				.search(query, limit, subject)
				.filter((m) => currentPointer(this, m));
		},

		listMemories() {
			return memories().all.filter((m) => currentPointer(this, m));
		},

		listInterests() {
			return loadInterests();
		},

		getInterest(id) {
			return loadInterests().find((i) => i.id === id) ?? null;
		},

		seedInterest(topic, why, at = now(), axis = "bridge") {
			return upsertInterest(topic, why, "seed", axis, "user", null, at);
		},

		spawnInterest(input) {
			const origin = input.origin ?? "self_thought";
			const axis = input.axis ?? (origin === "user" ? "user" : "self");
			return upsertInterest(
				input.topic,
				input.why,
				"active",
				axis,
				origin,
				input.derivedFrom,
				input.at ?? now(),
			);
		},

		updateInterest(id, patch) {
			const items = loadInterests();
			const idx = items.findIndex((i) => i.id === id);
			if (idx < 0) return null;
			const prev = items[idx]!;
			const updated: InterestNode = {
				...prev,
				...(patch.status !== undefined ? { status: patch.status } : {}),
				...(patch.why !== undefined
					? { why: patch.why.trim().slice(0, 300) }
					: {}),
				...(patch.note !== undefined && patch.note.trim()
					? {
							notes: [...prev.notes.slice(-7), patch.note.trim().slice(0, 200)],
						}
					: {}),
				updatedAt: patch.at ?? now(),
			};
			items[idx] = updated;
			saveInterests(items);
			return updated;
		},

		recordInterestStep(id, novel, at = now()) {
			const items = loadInterests();
			const idx = items.findIndex((i) => i.id === id);
			if (idx < 0) return null;
			const prev = items[idx]!;
			const staleSteps = novel ? 0 : prev.staleSteps + 1;
			const status: InterestStatus =
				staleSteps >= 3 && prev.status === "active" ? "saturated" : prev.status;
			const updated: InterestNode = {
				...prev,
				steps: prev.steps + 1,
				staleSteps,
				status,
				updatedAt: at,
			};
			items[idx] = updated;
			saveInterests(items);
			return updated;
		},

		writeWiki(input) {
			const id = safeWikiId(input.id ?? input.title);
			const path = join(wikiDir, `${id}.md`);
			const existing = existsSync(path)
				? parseWikiFile(id, readFileSync(path, "utf8"))
				: null;
			const prev = existing && visibleWiki(existing) ? existing : null;
			const nextBody =
				input.append && prev
					? `${prev.body}\n\n${input.body.trim()}`
					: input.body.trim();
			const clippedBody = nextBody.slice(0, MAX_WIKI_BODY);
			const noteOrigins = [
				...new Set([
					...(prev?.origins ?? []),
					...(input.origins ?? ["self_thought"]),
				]),
			];
			const note: WikiNote = {
				id,
				revision: crypto.randomUUID(),
				title: input.title.trim().slice(0, 120) || prev?.title || id,
				tags: [
					...new Set([
						...(prev?.tags ?? []),
						...(input.tags ?? []).map((t) => t.trim()).filter(Boolean),
					]),
				].slice(0, 12),
				origins: noteOrigins,
				refs: [
					...new Set([
						...(prev?.refs ?? []),
						...(input.refs ?? []).map((r) => r.trim()).filter(Boolean),
					]),
				].slice(0, 20),
				openQuestions:
					input.openQuestions !== undefined
						? [
								...new Set(
									input.openQuestions.map((q) => q.trim()).filter(Boolean),
								),
							].slice(0, 8)
						: [...(prev?.openQuestions ?? [])],
				summary:
					input.summary?.trim().slice(0, 240) ||
					clippedBody.replace(/\s+/gu, " ").slice(0, 160),
				updatedAt: input.at ?? now(),
				body: clippedBody,
			};
			ensureDir(wikiDir);
			const tmp = `${path}.tmp-${crypto.randomUUID().slice(0, 8)}`;
			writeFileSync(tmp, formatWikiFile(note), "utf8");
			renameSync(tmp, path);
			wikiSnapshot = undefined;
			rememberVersion(id, note);
			recordWiki(note, prev, input.lookup);
			wikiRevision++;
			// Legacy notes may have no persisted pointer for recordWiki to replace.
			if (prev) this.draftAsks();
			return note;
		},

		readWiki(idOrTitle) {
			const key = idOrTitle.trim().toLowerCase();
			if (!key) return null;
			const exactPath = join(wikiDir, `${safeWikiId(idOrTitle)}.md`);
			if (existsSync(exactPath)) {
				const note = parseWikiFile(
					safeWikiId(idOrTitle),
					readFileSync(exactPath, "utf8"),
				);
				return note && visibleWiki(note) ? note : null;
			}
			const all = loadWikiNotes();
			return (
				all.find(
					(n) =>
						n.id.toLowerCase() === key || n.title.toLowerCase().includes(key),
				) ?? null
			);
		},

		listWiki() {
			return loadWikiNotes().map(({ body: _body, ...meta }) => meta);
		},

		wikiWithOpenQuestions(limit = 6) {
			return loadWikiNotes()
				.filter((n) => n.openQuestions.length > 0)
				.slice(0, limit)
				.map(({ body: _body, ...meta }) => meta);
		},

		searchWiki(query, limit = 6) {
			const docs = loadWikiNotes().map((n) => ({
				meta: {
					id: n.id,
					...(n.revision ? { revision: n.revision } : {}),
					title: n.title,
					tags: n.tags,
					origins: n.origins,
					refs: n.refs,
					openQuestions: n.openQuestions,
					summary: n.summary,
					updatedAt: n.updatedAt,
				} satisfies WikiMeta,
				text: `${n.title} ${n.tags.join(" ")} ${n.openQuestions.join(" ")} ${n.summary} ${n.body.slice(0, 1500)}`,
			}));
			return rankByRelevance(query, docs, limit).map((d) => d.meta);
		},

		listFeeds() {
			return loadFeeds().sources;
		},

		addFeed(name, url) {
			const state = loadFeeds();
			const existing = state.sources.find((s) => s.url === url);
			if (existing) return { source: existing, created: false };
			const source: FeedSource = {
				id: `feed-${crypto.randomUUID().slice(0, 8)}`,
				name: name.trim().slice(0, 80) || url,
				url,
				enabled: true,
				lastCheckedAt: null,
				lastError: null,
			};
			saveFeeds({ ...state, sources: [...state.sources, source] });
			return { source, created: true };
		},

		setFeedStatus(id, checkedAt, error) {
			const state = loadFeeds();
			const sources = state.sources.map((s) =>
				s.id === id ? { ...s, lastCheckedAt: checkedAt, lastError: error } : s,
			);
			saveFeeds({ ...state, sources });
		},

		upsertFeedItems(items) {
			if (items.length === 0) return 0;
			const state = loadFeeds();
			const seen = new Set(state.items.map((i) => i.id));
			const fresh: FeedItem[] = [];
			for (const item of items) {
				if (!seen.has(item.id)) {
					seen.add(item.id);
					fresh.push(item);
				}
			}
			if (fresh.length === 0) return 0;
			const merged = [...fresh, ...state.items].slice(0, MAX_FEED_ITEMS);
			saveFeeds({ ...state, items: merged });
			return fresh.length;
		},

		unreadFeedItems(limit = 10) {
			return loadFeeds()
				.items.filter((i) => !i.read)
				.slice(0, limit);
		},

		recentFeedItems(limit = 12) {
			return loadFeeds().items.slice(0, limit);
		},

		seenFeedIds() {
			return new Set(loadFeeds().items.map((i) => i.id));
		},

		markFeedsRead(ids) {
			if (ids.length === 0) return;
			const set = new Set(ids);
			const state = loadFeeds();
			const items = state.items.map((i) =>
				set.has(i.id) && !i.read ? { ...i, read: true } : i,
			);
			saveFeeds({ ...state, items });
		},

		research() {
			return (research ??= readJsonOr<Research[]>(researchPath, []));
		},
		researchForPrompt() {
			const current = this.research();
			if (!current.length) return current;
			const clean = current.map((task) => {
				if (!task.evidence?.length && !task.localRefs?.length) return task;
				// Old local snippets without provenance cannot be validated after restart.
				const evidence = (task.evidence ?? []).filter((e) =>
					e.localRefs?.length
						? !e.localRefs.some(unavailable)
						: e.tool !== "memory_search" &&
							e.tool !== "wiki_read" &&
							e.tool !== "sandbox_read",
				);
				if (
					evidence.length === (task.evidence?.length ?? 0) &&
					!task.localRefs?.some(unavailable)
				)
					return task;
				// The previous plan can itself quote the withdrawn evidence.
				const { next: _next, localRefs: _localRefs, ...base } = task;
				return { ...base, evidence };
			});
			// Keep settlement and interruption checks on the same task identity.
			if (clean.some((r, i) => r !== current[i])) this.saveResearch(clean);
			return this.research();
		},
		saveResearch(items) {
			writeJsonAtomic(researchPath, items);
			research = items;
		},
		listDevProposals() {
			return loadDevProposals();
		},

		getDevProposal(id) {
			return loadDevProposals().find((p) => p.id === id) ?? null;
		},

		proposeDevelopment(input) {
			const title = input.title.trim().slice(0, 120);
			const goal = input.goal.trim().slice(0, 300);
			const plan = input.plan.trim().slice(0, 600);
			const at = input.at ?? now();
			const items = loadDevProposals();
			const pendingCount = items.filter((p) => p.status === "pending").length;
			const needle = `${title} ${goal}`;
			const existing = items.find(
				(p) =>
					(p.status === "pending" ||
						p.status === "approved" ||
						p.status === "rejected") &&
					textSimilarity(`${p.title} ${p.goal}`, needle) >=
						DEV_PROPOSAL_DEDUP_THRESHOLD,
			);
			if (existing) {
				return {
					proposal: existing,
					created: false,
					reason:
						existing.status === "rejected"
							? "previously_rejected"
							: "already_proposed",
				};
			}
			if (pendingCount >= MAX_PENDING_DEV_PROPOSALS) {
				return {
					proposal: null,
					created: false,
					reason: "too_many_pending",
				};
			}
			const proposal: DevProposal = {
				id: `dev-${crypto.randomUUID().slice(0, 8)}`,
				title,
				goal,
				plan,
				...(input.operations ? { operations: input.operations } : {}),
				interestId: input.interestId ?? null,
				status: "pending",
				createdAt: at,
				updatedAt: at,
			};
			saveDevProposals([...items, proposal]);
			return { proposal, created: true };
		},

		setDevProposalStatus(id, status, patch) {
			const items = loadDevProposals();
			const idx = items.findIndex((p) => p.id === id);
			if (idx < 0) return null;
			const prev = items[idx]!;
			const updated: DevProposal = {
				...prev,
				status,
				updatedAt: patch?.at ?? now(),
				...(patch?.decisionReason !== undefined
					? { decisionReason: patch.decisionReason.trim().slice(0, 240) }
					: {}),
				...(patch?.approval ? { approval: patch.approval } : {}),
				...(patch?.result ? { result: patch.result } : {}),
				...(patch?.resultSummary !== undefined
					? { resultSummary: patch.resultSummary.trim().slice(0, 500) }
					: {}),
				...(patch?.files !== undefined
					? { files: [...new Set(patch.files)].slice(0, 20) }
					: {}),
			};
			items[idx] = updated;
			saveDevProposals(items);
			if (question?.proposalId === id && status !== "pending") question = null;
			return updated;
		},

		listAsks() {
			return loadAsks();
		},

		// Reuse the bounded snapshot already read for draftAsks. A held or
		// delivered sentence also occupies this turn, including after restart.
		hasTurnDraft() {
			const user = this.latestUserId();
			return (experienceAsks ??= loadAsks()).some(
				(a) =>
					!a.report &&
					!a.proposalId &&
					a.userTurnId === user &&
					// With no conversation, distinct autonomous findings can still be reviewed.
					(user !== null || !a.finding),
			);
		},
		draftAsks() {
			pending ??= (experienceAsks ??= loadAsks()).filter(live);
			refreshDrafts(pending);
			pending ??= (experienceAsks ??= loadAsks()).filter(live);
			return pending.slice();
		},

		confirmReturn(currentTurnId) {
			// A request made in this very message refers to a future return.
			const returning = (r?: Research) =>
				r?.notify === "return" && !r.returned && r.userTurnId !== currentTurnId;
			const drafts = this.draftAsks();
			const tasks = this.research();
			if (tasks.some(returning))
				this.saveResearch(
					tasks.map((r) => (returning(r) ? { ...r, returned: true } : r)),
				);
			if (drafts.some((a) => returning(a.request)))
				saveAsks(
					loadAsks().map((a) =>
						live(a) && a.request && returning(a.request)
							? { ...a, request: { ...a.request, returned: true } }
							: a,
					),
				);
		},
		cancelReport(id) {
			const items = loadAsks();
			const pending = items.filter(
				(a) => a.status === "draft" && a.request?.id === id,
			);
			if (!pending.length) return false;
			saveAsks(
				items.map((a) =>
					pending.includes(a)
						? {
								...a,
								status: "dropped",
								decisionReason: "cancelled",
								updatedAt: now(),
							}
						: a,
				),
			);
			return true;
		},
		expireDrafts(reason) {
			if (!this.draftAsks().some((a) => !a.report)) return;
			saveAsks(
				loadAsks().map((a) =>
					live(a) && !a.report
						? {
								...a,
								status: "dropped",
								decisionReason: reason,
								updatedAt: now(),
							}
						: a,
				),
			);
		},
		enqueueAsk(input) {
			if (!input.report && input.refs?.some((ref) => blockedRefs().has(ref)))
				return { ask: null, created: false, reason: "source_withdrawn" };
			const topic = input.topic.trim().slice(0, 100);
			const text = input.text.trim().slice(0, input.report ? 1800 : 400);
			const whyForUser = input.whyForUser.trim().slice(0, 240);
			const at = input.at ?? now();
			const items = loadAsks();
			const openDrafts = items.filter(live);
			const needle = `${topic} ${text}`;
			const existing = input.report
				? items.find(
						(a) =>
							a.status !== "dropped" &&
							a.report?.requestId === input.report?.requestId &&
							a.report?.resultRef === input.report?.resultRef &&
							a.report?.resultRevision === input.report?.resultRevision,
					)
				: items
						.filter(
							(a) =>
								!a.report &&
								a.proposalId === input.proposalId &&
								((a.status === "draft" &&
									a.userTurnId === this.latestUserId()) ||
									a.status === "spoken"),
						)
						.slice(-20)
						.find(
							(a) =>
								textSimilarity(`${a.topic} ${a.text}`, needle) >=
								ASK_DEDUP_THRESHOLD,
						);
			if (existing) {
				return {
					ask: existing,
					created: false,
					reason: "duplicate_ask",
				};
			}
			// Linked dev approval requests bypass the general draft cap so permission asks never vanish.
			if (
				!input.report &&
				!input.proposalId &&
				openDrafts.filter((a) => !a.report && !a.proposalId).length >=
					MAX_OPEN_ASKS
			) {
				return {
					ask: null,
					created: false,
					reason: "too_many_drafts",
				};
			}
			const ask: AskDraft = {
				...(!input.report ? { userTurnId: this.latestUserId() } : {}),
				...(input.verifiesReply ? { verifiesReply: input.verifiesReply } : {}),
				...(input.notBefore !== undefined
					? { notBefore: input.notBefore }
					: {}),
				id: `ask-${crypto.randomUUID().slice(0, 8)}`,
				createdAt: at,
				updatedAt: at,
				kind: input.kind,
				topic,
				text,
				whyForUser,
				origin: input.origin,
				refs: [...new Set(input.refs ?? [])].slice(0, 8),
				interestId: input.interestId ?? null,
				...(input.proposalId !== undefined
					? { proposalId: input.proposalId }
					: {}),
				...(input.finding ? { finding: input.finding } : {}),
				...(input.report ? { report: input.report } : {}),
				...(input.request ? { request: input.request } : {}),
				status: "draft",
			};
			// A revised result replaces only the still-open version of that same work.
			if (input.report) {
				for (const [i, a] of items.entries())
					if (
						a.status === "draft" &&
						a.report?.requestId === input.report.requestId &&
						a.report.resultRef === input.report.resultRef
					) {
						items[i] = {
							...a,
							status: "dropped",
							decisionReason: "superseded_result",
							updatedAt: at,
						};
					}
			}
			saveAsks([...items, ask]);
			return { ask, created: true };
		},

		setAskStatus(id, status, decisionReason, at = now()) {
			const items = loadAsks();
			const idx = items.findIndex((a) => a.id === id);
			if (idx < 0) return null;
			const prev = items[idx]!;
			if (prev.status !== "draft" && prev.status !== "sending") return null;
			if (
				status === "sending" &&
				(!live(prev) || staleSource(prev) || (prev.notBefore ?? 0) > at)
			)
				return null;
			if (prev.report && status === "dropped") return null;
			const updated: AskDraft = {
				...prev,
				status,
				updatedAt: at,
				...(decisionReason !== undefined
					? { decisionReason: decisionReason.trim().slice(0, 240) }
					: {}),
			};
			items[idx] = updated;
			saveAsks(items);
			return updated;
		},

		incrementAskHold(id, reason, at = now()) {
			const items = loadAsks();
			const idx = items.findIndex((a) => a.id === id);
			if (idx < 0) return null;
			const prev = items[idx]!;
			if (prev.status !== "draft") return null;
			const updated: AskDraft = {
				...prev,
				holds: (prev.holds ?? 0) + 1,
				decisionReason: reason.trim().slice(0, 240),
				updatedAt: at,
			};
			items[idx] = updated;
			saveAsks(items);
			return updated;
		},

		appendChat(turn) {
			const full: ChatTurn = {
				...turn,
				id: turn.id ?? `msg-${crypto.randomUUID().slice(0, 8)}`,
				role: turn.role,
				text: turn.text,
				at: turn.at,
				refs: [...turn.refs],
			};
			appendJsonl(chatPath, full);
			// Prior drafts remain as audit records only. No disk rewrite on the reply path.
			if (full.role === "user") pending = undefined;
			speechRevision++;
			if (indexed) {
				observe(full);
				chatTail.push(full);
				if (chatTail.length > tailLimit) chatTail.shift();
			}
			return full;
		},

		recentChat(limit = 16) {
			const rows = (
				indexed && limit > 0 && limit <= tailLimit ? chatTail : loadChat()
			).slice(-limit);
			const suppressed = blockedRefs();
			return suppressed.size
				? rows.filter(
						(m) =>
							!suppressed.has(m.id) &&
							!m.refs.some((ref) => suppressed.has(ref)),
					)
				: rows;
		},

		appendTrace(event) {
			appendJsonl(tracePath, { at: now(), ...event });
		},

		reserveUsage(ceiling, limit) {
			const pending = reservations();
			const used = usage().usd + reserved(pending);
			if (limit > 0 && used + ceiling > limit) return used;
			const id = crypto.randomUUID();
			writeJsonAtomic(reservationsPath, { ...pending, [id]: ceiling });
			return id;
		},
		appendUsage(row, reservation) {
			const pending = reservations();
			if (
				reservation &&
				(!pending[reservation] || row.usd > pending[reservation]!)
			)
				throw Error("invalid_settlement");
			const summary = usage();
			appendJsonl(usagePath, row);
			accumulate(summary, row);
			if (reservation) {
				delete pending[reservation];
				writeJsonAtomic(reservationsPath, pending);
			}
		},
		spentUsd() {
			return usage().usd + reserved(reservations());
		},
		usageSummary() {
			return { ...usage(), reservedUsd: reserved(reservations()) };
		},
	};
	return store;
}
