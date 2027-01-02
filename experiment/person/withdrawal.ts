// This pass runs only on an explicit withdrawal. Persist identities, never a
// permanent banned word: the user can supply new information later.
import type { ChatTurn, MemoryEntry, WikiNote } from "./types.ts";

export function withdrawal(
	query: string,
	rows: readonly MemoryEntry[],
	chat: readonly ChatTurn[],
	notes: readonly WikiNote[],
	turnId?: string,
	fragments: readonly string[] = [],
) {
	const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
	const key = normalize(query.trim());
	const exact =
		rows.find((m) => !m.forgotten && normalize(m.id) === key) ??
		chat.find((m) => normalize(m.id) === key);
	const terms = new Set<string>();
	if (!exact) terms.add(key);
	const targets = rows.filter(
		(row) =>
			!row.forgotten &&
			(exact
				? row.id === exact.id
				: [row.text, ...row.tags].some((text) =>
						normalize(text).includes(key),
					)),
	);
	// Exact fragments supplied by the model must occur in a source. For older
	// unlinked replies also follow quoted literals and distinctive identifiers.
	const userSources = new Set(
		chat.filter((m) => m.role === "user").map((m) => m.id),
	);
	const sourceRefs = new Set(targets.flatMap((r) => r.refs));
	const originals = [
		...chat
			.filter(
				(m) =>
					m.id !== turnId &&
					(sourceRefs.has(m.id) || (!exact && normalize(m.text).includes(key))),
			)
			.map((m) => m.text),
		...targets.map((r) => r.text),
		...(exact ? [exact.text] : []),
	];
	for (const text of originals) {
		terms.add(normalize(text));
		const literals = [
			...text.matchAll(
				/[「『“"]([^」』”"\n]{2,100})[」』”"]|[a-zA-Z0-9_-]{6,}/gu,
			),
		]
			.filter((m) => m[1] || /\d/u.test(m[0]))
			.map((m) => normalize(m[1] ?? m[0]));
		// A mixed message can quote facts about different subjects. Only expand
		// an unambiguous literal, or one attested by the selected record itself.
		for (const literal of literals) {
			const supported = targets.some((r) =>
				normalize(r.text).includes(literal),
			);
			if (
				supported ||
				(!targets.length && literals.length === 1) ||
				(literals.length === 1 && exact?.text === text)
			)
				terms.add(literal);
		}
	}
	for (const value of fragments) {
		if (value.trim() && originals.some((t) => t.includes(value)))
			terms.add(normalize(value));
	}
	terms.delete("");
	const matches = (text: string) => {
		const value = normalize(text);
		for (const term of terms) if (value.includes(term)) return true;
		return false;
	};
	// Inspect field values, not property names, timestamps or arbitrary UUIDs.
	const ids = new Set<string>();
	const contains = (value: unknown): boolean => {
		if (typeof value === "string") return matches(value);
		if (Array.isArray(value)) return value.some(contains);
		if (!value || typeof value !== "object") return false;
		return Object.entries(value).some(
			([name, v]) =>
				![
					"id",
					"role",
					"replyTo",
					"userTurnId",
					"proposalId",
					"interestId",
					"requestId",
					"resultRevision",
					"status",
					"kind",
					"origin",
					"mode",
					"revision",
					"version",
					"axis",
					"notify",
				].includes(name) &&
				((name === "refs" || name === "localRefs") && Array.isArray(v)
					? v.some((ref) => ids.has(ref))
					: contains(v)),
		);
	};
	// Build the reverse reference graph only on withdrawal. A source message
	// can contain multiple independent facts. Withdrawing one of them hides
	// the message, but does not revoke every sibling memory based on it.
	const children = new Map<string, Set<string>>();
	const link = (ref: string, child: string) => {
		if (!children.has(ref)) children.set(ref, new Set());
		children.get(ref)!.add(child);
	};
	for (const row of targets) {
		ids.add(row.id);
		for (const ref of row.refs) if (ref.startsWith("msg-")) ids.add(ref);
	}
	for (const m of chat) {
		if (m.id === turnId) continue;
		if (m.id === exact?.id || matches(m.text)) ids.add(m.id);
		for (const ref of m.refs) link(ref, m.id);
	}
	for (const note of notes) {
		const alias = "wiki:" + note.id;
		const pointer = alias + "@" + (note.revision ?? "legacy");
		if (contains(note)) ids.add(pointer);
		for (const ref of note.refs) link(ref, pointer);
		// Resolve old unversioned citations to the *current* note only.
		link(pointer, alias);
	}
	for (const row of rows) {
		if (row.forgotten) continue;
		if (matches(row.text)) ids.add(row.id);
		for (const ref of row.refs)
			if (!row.wiki && (!userSources.has(ref) || ref === exact?.id))
				link(ref, row.id);
	}
	// Set iteration visits newly added entries once, including in cycles.
	for (const id of ids)
		for (const child of children.get(id) ?? []) ids.add(child);
	return { ids, matches, contains };
}
