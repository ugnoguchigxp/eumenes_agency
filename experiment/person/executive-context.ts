import type { ResponseInputItem } from "openai/resources/responses/responses";
import { rankByRelevance, tokenSet } from "./search.ts";
import type { PersonStore } from "./store.ts";
import type { AskDraft, ChatTurn, DriveStatus } from "./types.ts";

function excerpt(text: string, limit: number) {
	if (text.length <= limit) return text;
	const end = Math.floor(limit / 3);
	// Avoid splitting a Unicode surrogate pair at either boundary.
	const head = text.slice(0, limit - end).replace(/[\ud800-\udbff]$/u, "");
	const tail = text.slice(-end).replace(/^[\udc00-\udfff]/u, "");
	return head + "…［中略］…" + tail;
}

// Keep a stable start across turns, then retire several old messages at
// once. Retain only an ID, never text from before a withdrawal or correction.
export function createReplyHistory() {
	let first: string | undefined;
	return (turns: readonly ChatTurn[]): ResponseInputItem[] => {
		const start = turns.findIndex((turn) => turn.id === first);
		const rows = turns.slice(start < 0 ? -12 : start).map((turn) => ({
			id: turn.id,
			role: turn.role === "user" ? ("user" as const) : ("assistant" as const),
			content: excerpt(turn.text, 1400),
		}));
		let size = rows.reduce((n, row) => n + row.content.length, 0);
		if (rows.length > 16 || size > 4400) {
			while (rows.length > 8 || size > 3000)
				size -= rows.shift()!.content.length;
		}
		first = rows[0]?.id;
		const history: ResponseInputItem[] = [];
		// A proactive turn can precede the first user message.
		if (rows[0]?.role === "assistant")
			history.push({
				role: "user",
				content: '<history label="以前のやり取り"/>',
			});
		for (const { role, content } of rows) history.push({ role, content });
		return history;
	};
}

// A common kana bigram alone is a poor reason to load a note. Preserve
// short queries and exact matches on a single name, acronym or number.
function overlaps(query: ReadonlySet<string>, text: string) {
	let shared = 0;
	for (const t of tokenSet(text)) {
		if (!query.has(t)) continue;
		if (++shared >= 2 || query.size === 1 || /[\p{Script=Han}a-z0-9]/u.test(t))
			return true;
	}
	return false;
}

export function replyContext(
	store: PersonStore,
	text: string,
	drive: DriveStatus,
	files: readonly string[],
	drafts: readonly AskDraft[],
	question: ChatTurn | null,
) {
	const terms = tokenSet(text);
	function related<T>(
		items: readonly T[],
		describe: (item: T) => string,
		limit = 2,
	) {
		return rankByRelevance(
			text,
			items.map((item) => ({ item, text: describe(item) })),
			limit,
		)
			.filter((row) => overlaps(terms, row.text))
			.map((row) => row.item);
	}

	const matches = store
		.searchMemories(text, 8)
		.filter((m) => overlaps(terms, [m.text, ...m.tags].join(" ")));
	const personal = matches.filter((m) => !m.wiki).slice(0, 4);
	// Keep one recent user fact even when the vocabulary changes. Never
	// duplicate that fact in the relevance results.
	for (const m of store.userMemories(1))
		if (!personal.some((hit) => hit.id === m.id)) personal.push(m);

	const memories = personal.map(({ id, subject, kind, origin, text }) => ({
		id,
		subject,
		kind,
		origin,
		text: excerpt(text, 240),
	}));
	// Carry the same source IDs for compacted excerpts and for full text
	// subsequently obtained with a tool.
	const readSources: { id: string; text: string }[] = [...memories];
	const pointers = matches.filter((m) => m.wiki);
	const ids = new Set([
		...pointers.map((m) => m.wiki!.id),
		...store.searchWiki(text, 4).map((note) => note.id),
	]);
	const priorResearch = [];
	for (const id of ids) {
		const note = store.readWiki(id);
		if (!note || note.id !== id) continue;
		const revision = note.revision ?? "legacy";
		// A result awaiting delivery is available through followup's selector.
		if (
			drafts.some(
				(a) =>
					a.report && a.finding?.id === id && a.finding.revision === revision,
			)
		)
			continue;
		const pointer = pointers.find(
			(m) => m.wiki!.id === id && m.wiki!.revision === revision,
		);
		if (
			!pointer &&
			!overlaps(
				terms,
				[
					note.title,
					...note.tags,
					note.summary,
					...note.openQuestions,
					note.body.slice(0, 1500),
				].join(" "),
			)
		)
			continue;
		const body = excerpt(note.body, 420);
		const sourceId = "wiki:" + note.id + "@" + revision;
		readSources.push(
			{ id: sourceId, text: body },
			{ id: sourceId, text: note.summary },
		);
		priorResearch.push({
			id,
			revision,
			title: note.title,
			origins: note.origins,
			refs: note.refs.slice(0, 3),
			summary: body.includes(note.summary) ? undefined : note.summary,
			excerpt: body,
		});
		if (priorResearch.length === 2) break;
	}

	const proposals = store.listDevProposals();
	const active = proposals.filter(
		(p) => p.status === "pending" || p.status === "approved",
	);
	const previous = related(
		proposals.filter(
			(p) => p.status === "completed" || p.status === "rejected",
		),
		(p) => [p.id, p.title, p.goal].join(" "),
	);
	const devProposals = [...active, ...previous].map((p) => ({
		id: p.id,
		status: p.status,
		title: p.title,
		goal: p.goal,
		...(question?.proposalId === p.id
			? { plan: p.plan, operations: p.operations }
			: {}),
		...(p.resultSummary && !drafts.some((a) => a.report?.requestId === p.id)
			? { resultSummary: excerpt(p.resultSummary, 240) }
			: {}),
	}));

	return {
		readSources,
		hasProposals: active.length > 0,
		context: {
			...(drive.running ||
			drive.lastStage ||
			drive.recentActions.length ||
			drive.lastError
				? {
						driveStatus: {
							running: drive.running,
							lastStage: drive.lastStage ?? undefined,
							lastInterestTopic: drive.lastInterestTopic ?? undefined,
							recentActions: drive.recentActions
								.slice(-2)
								.map((action) => excerpt(action, 120)),
							lastError: drive.lastError
								? excerpt(drive.lastError, 120)
								: undefined,
						},
					}
				: {}),
			memories,
			priorResearch,
			...store.experience.context(text, true),
			devProposals,
			interests: related(
				store.listInterests(),
				(i) => i.topic + " " + i.why,
			).map(({ axis, status, topic }) => ({ axis, status, topic })),
			sandboxFiles: related(
				files,
				(f) => f + " " + f.replace(/[_.-]/g, " "),
				4,
			),
			recentFeeds: related(
				store.recentFeedItems(12),
				(f) => f.feedName + " " + f.title,
			).map(({ feedName, title, url }) => ({ feed: feedName, title, url })),
		},
	};
}
