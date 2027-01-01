import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { rankByRelevance, textSimilarity } from "./search.ts";
import {
	interestAxes,
	memorySubjects,
	origins,
	type AskDraft,
	type AskDraftKind,
	type ChatTurn,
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
	type UsageRow,
	type UserUnknown,
	type WikiMeta,
	type WikiNote,
} from "./types.ts";

const INTEREST_DEDUP_THRESHOLD = 0.72;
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
		origin,
		text: raw.text,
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

export function resetPersonData(dataDir: string) {
	rmSync(dataDir, { recursive: true, force: true });
}

interface FeedsState {
	sources: FeedSource[];
	items: FeedItem[];
}

export interface PersonStore {
	readonly dataDir: string;
	readonly sandboxDir: string;
	readonly wikiDir: string;
	// Memory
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
	forgetMemories(queryOrId: string): number;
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
	// Dev Proposals
	listDevProposals(): DevProposal[];
	getDevProposal(id: string): DevProposal | null;
	proposeDevelopment(input: {
		title: string;
		goal: string;
		plan: string;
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
			resultSummary?: string;
			files?: readonly string[];
			at?: number;
		},
	): DevProposal | null;
	// Pre-created Ask Drafts
	listAsks(): AskDraft[];
	draftAsks(): AskDraft[];
	enqueueAsk(input: {
		kind: AskDraftKind;
		topic: string;
		text: string;
		whyForUser: string;
		origin: Origin;
		refs?: readonly string[];
		interestId?: string | null;
		proposalId?: string;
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
	// Chat / Trace / Usage
	appendChat(turn: Omit<ChatTurn, "id"> & { id?: string }): ChatTurn;
	recentChat(limit?: number): ChatTurn[];
	appendTrace(event: Record<string, unknown>): void;
	appendUsage(row: UsageRow): void;
	spentUsd(): number;
	usageSummary(): { readonly calls: number; readonly usd: number };
}

export function createPersonStore(
	dataDir: string,
	now: () => number = () => Date.now(),
): PersonStore {
	const root = resolve(dataDir);
	const wikiDir = join(root, "wiki");
	const sandboxDir = join(root, "sandbox");
	const memoryPath = join(root, "memory.jsonl");
	const unknownsPath = join(root, "unknowns.json");
	const knowledgeUnknownsPath = join(root, "knowledge-unknowns.json");
	const interestsPath = join(root, "interests.json");
	const feedsPath = join(root, "feeds.json");
	const devProposalsPath = join(root, "dev-proposals.json");
	const asksPath = join(root, "asks.json");
	const chatPath = join(root, "chat.jsonl");
	const tracePath = join(root, "trace.jsonl");
	const usagePath = join(root, "usage.jsonl");

	ensureDir(root);
	ensureDir(wikiDir);
	ensureDir(sandboxDir);

	const loadMemories = () =>
		readJsonl<Partial<MemoryEntry> & { id: string; text: string }>(
			memoryPath,
		).map(normalizeMemory);
	const activeMemories = () =>
		loadMemories().filter((m) => !m.forgotten && !m.supersededBy);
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
	const rewriteMemories = (rows: readonly MemoryEntry[]) => {
		ensureDir(root);
		const tmp = `${memoryPath}.tmp-${crypto.randomUUID().slice(0, 8)}`;
		const content = rows.length
			? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`
			: "";
		writeFileSync(tmp, content, "utf8");
		renameSync(tmp, memoryPath);
	};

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

	const loadDevProposals = () =>
		readJsonOr<DevProposal[]>(devProposalsPath, []);
	const saveDevProposals = (items: readonly DevProposal[]) =>
		writeJsonAtomic(devProposalsPath, items.slice(-MAX_DEV_PROPOSALS));

	const loadAsks = () => readJsonOr<AskDraft[]>(asksPath, []);
	const saveAsks = (items: readonly AskDraft[]) =>
		writeJsonAtomic(asksPath, items.slice(-MAX_ASKS));

	const loadWikiNotes = (): WikiNote[] => {
		if (!existsSync(wikiDir)) return [];
		const notes: WikiNote[] = [];
		for (const file of readdirSync(wikiDir)) {
			if (!file.endsWith(".md")) continue;
			const id = file.slice(0, -3);
			try {
				const raw = readFileSync(join(wikiDir, file), "utf8");
				const parsed = parseWikiFile(id, raw);
				if (parsed) notes.push(parsed);
			} catch {
				// Ignore unreadable file.
			}
		}
		notes.sort((a, b) => b.updatedAt - a.updatedAt);
		return notes;
	};

	const insertMemory = (input: {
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
		const existing = activeMemories().find(
			(m) =>
				m.subject === subject &&
				textSimilarity(m.text, trimmed) >= MEMORY_DEDUP_THRESHOLD,
		);
		if (existing) return { entry: existing, created: false };
		const entry: MemoryEntry = {
			id: `mem-${crypto.randomUUID().slice(0, 8)}`,
			at: input.at ?? now(),
			subject,
			origin: input.origin,
			text: trimmed,
			tags: [
				...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)),
			].slice(0, 8),
			refs: [
				...new Set((input.refs ?? []).map((r) => r.trim()).filter(Boolean)),
			].slice(0, 8),
		};
		appendJsonl(memoryPath, entry);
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
		saveInterests([...items, node]);
		return { node, created: true };
	};

	return {
		dataDir: root,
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
			appendJsonl(memoryPath, entry);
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
					(r) => !r.forgotten && !r.supersededBy && r.id === replaceId,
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
				rows[targetIdx] = { ...prev, supersededBy: entry.id };
				rows.push(entry);
				rewriteMemories(rows);
				return { entry, created: true, replaced: true };
			}
			if (input.key) {
				const entry: MemoryEntry = {
					id: `mem-${crypto.randomUUID().slice(0, 8)}`,
					at: input.at ?? now(),
					subject,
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
				appendJsonl(memoryPath, entry);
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

		forgetMemories(queryOrId) {
			const q = queryOrId.trim().toLowerCase();
			if (!q) return 0;
			const rows = loadMemories();
			let count = 0;
			const next = rows.map((row) => {
				if (row.forgotten) return row;
				const matchId = row.id.toLowerCase() === q;
				const matchText = row.text.toLowerCase().includes(q);
				const matchTag = row.tags.some((t) => t.toLowerCase().includes(q));
				if (matchId || matchText || matchTag) {
					count++;
					return { ...row, forgotten: true };
				}
				return row;
			});
			if (count > 0) rewriteMemories(next);
			return count;
		},

		recentMemories(limit = 12) {
			return activeMemories().slice(-limit).reverse();
		},

		userMemories(limit = 12) {
			return activeMemories()
				.filter((m) => m.subject === "user")
				.slice(-limit)
				.reverse();
		},

		selfMemories(limit = 12) {
			return activeMemories()
				.filter((m) => m.subject === "self")
				.slice(-limit)
				.reverse();
		},

		searchMemories(query, limit = 8, subject) {
			const pool = subject
				? activeMemories().filter((m) => m.subject === subject)
				: activeMemories();
			const docs = pool.map((m) => ({
				entry: m,
				text: `${m.text} ${m.tags.join(" ")}`,
			}));
			return rankByRelevance(query, docs, limit).map((d) => d.entry);
		},

		listMemories() {
			return activeMemories();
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
			const prev = existsSync(path)
				? parseWikiFile(id, readFileSync(path, "utf8"))
				: null;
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
			return note;
		},

		readWiki(idOrTitle) {
			const key = idOrTitle.trim().toLowerCase();
			if (!key) return null;
			const exactPath = join(wikiDir, `${safeWikiId(idOrTitle)}.md`);
			if (existsSync(exactPath)) {
				return parseWikiFile(
					safeWikiId(idOrTitle),
					readFileSync(exactPath, "utf8"),
				);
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
				...(patch?.resultSummary !== undefined
					? { resultSummary: patch.resultSummary.trim().slice(0, 500) }
					: {}),
				...(patch?.files !== undefined
					? { files: [...new Set(patch.files)].slice(0, 20) }
					: {}),
			};
			items[idx] = updated;
			saveDevProposals(items);
			return updated;
		},

		listAsks() {
			return loadAsks();
		},

		draftAsks() {
			return loadAsks().filter((a) => a.status === "draft");
		},

		enqueueAsk(input) {
			const topic = input.topic.trim().slice(0, 100);
			const text = input.text.trim().slice(0, 400);
			const whyForUser = input.whyForUser.trim().slice(0, 240);
			const at = input.at ?? now();
			const items = loadAsks();
			const openDrafts = items.filter((a) => a.status === "draft");
			const needle = `${topic} ${text}`;
			const existing = items
				.filter((a) => a.status === "draft" || a.status === "spoken")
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
			if (!input.proposalId && openDrafts.length >= MAX_OPEN_ASKS) {
				return {
					ask: null,
					created: false,
					reason: "too_many_drafts",
				};
			}
			const ask: AskDraft = {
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
				status: "draft",
			};
			saveAsks([...items, ask]);
			return { ask, created: true };
		},

		setAskStatus(id, status, decisionReason, at = now()) {
			const items = loadAsks();
			const idx = items.findIndex((a) => a.id === id);
			if (idx < 0) return null;
			const prev = items[idx]!;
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
				id: turn.id ?? `msg-${crypto.randomUUID().slice(0, 8)}`,
				role: turn.role,
				text: turn.text,
				at: turn.at,
				refs: [...turn.refs],
			};
			appendJsonl(chatPath, full);
			return full;
		},

		recentChat(limit = 16) {
			return readJsonl<ChatTurn>(chatPath).slice(-limit);
		},

		appendTrace(event) {
			appendJsonl(tracePath, { at: now(), ...event });
		},

		appendUsage(row) {
			appendJsonl(usagePath, row);
		},

		spentUsd() {
			return readJsonl<UsageRow>(usagePath).reduce(
				(sum, r) => sum + (Number.isFinite(r.usd) ? r.usd : 0),
				0,
			);
		},

		usageSummary() {
			const rows = readJsonl<UsageRow>(usagePath);
			return {
				calls: rows.length,
				usd: rows.reduce(
					(sum, r) => sum + (Number.isFinite(r.usd) ? r.usd : 0),
					0,
				),
			};
		},
	};
}
