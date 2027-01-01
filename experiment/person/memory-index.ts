import { bm25Term, tokenSet, tokenize } from "./search.ts";
import type { MemoryEntry, MemorySubject } from "./types.ts";

interface Document {
	readonly entry: MemoryEntry;
	readonly order: number;
	readonly length: number;
	readonly terms: Set<string>;
}

// This is a rebuildable view. JSONL remains the only durable copy.
export function createMemoryIndex(rows: readonly MemoryEntry[]) {
	const all: MemoryEntry[] = [];
	const personalSelf: MemoryEntry[] = [];
	const bySubject = { user: [] as MemoryEntry[], self: [] as MemoryEntry[] };
	const lengths = { all: 0, user: 0, self: 0 };
	const docs = new Map<MemoryEntry, Document>();
	const postings = new Map<string, Map<Document, number>>();
	let order = 0;

	function add(entry: MemoryEntry) {
		if (entry.forgotten || entry.supersededBy) return;
		all.push(entry);
		if (entry.subject === "self" && !entry.wiki) personalSelf.push(entry);
		bySubject[entry.subject].push(entry);
		const words = tokenize(entry.text);
		const terms = new Set(words);
		words.push(...tokenize(entry.tags.join(" ")));
		const doc = { entry, order: order++, length: words.length, terms };
		docs.set(entry, doc);
		lengths.all += words.length;
		lengths[entry.subject] += words.length;
		for (const word of words) {
			let matches = postings.get(word);
			if (!matches) {
				matches = new Map();
				postings.set(word, matches);
			}
			matches.set(doc, (matches.get(doc) ?? 0) + 1);
		}
	}
	for (const row of rows) add(row);

	// Replacements mark old rows inactive and append their successors.
	// Forgetting can invalidate several rows in one write.
	function remove(entries: readonly MemoryEntry[]) {
		for (const entry of entries) {
			const doc = docs.get(entry);
			if (!doc) continue;
			docs.delete(entry);
			lengths.all -= doc.length;
			lengths[entry.subject] -= doc.length;
			for (const term of [...doc.terms, ...tokenize(entry.tags.join(" "))]) {
				const matches = postings.get(term);
				matches?.delete(doc);
				if (!matches?.size) postings.delete(term);
			}
		}
		for (const list of [all, bySubject.user, bySubject.self, personalSelf]) {
			let keep = 0;
			for (const entry of list) if (docs.has(entry)) list[keep++] = entry;
			list.length = keep;
		}
	}

	function search(query: string, limit: number, subject?: MemorySubject) {
		const n = subject ? bySubject[subject].length : all.length;
		if (!n || limit <= 0) return [];
		const average = lengths[subject ?? "all"] / n;
		const scores = new Map<Document, number>();
		for (const term of tokenSet(query)) {
			const matches = postings.get(term);
			if (!matches) continue;
			let df = matches.size;
			if (subject) {
				df = 0;
				for (const doc of matches.keys())
					if (doc.entry.subject === subject) df++;
			}
			for (const [doc, tf] of matches) {
				if (subject && doc.entry.subject !== subject) continue;
				const score = bm25Term(n, df, tf, doc.length, average);
				scores.set(doc, (scores.get(doc) ?? 0) + score);
			}
		}
		return [...scores]
			.sort(([x, a], [y, b]) => b - a || x.order - y.order)
			.slice(0, limit)
			.map(([doc]) => doc.entry);
	}

	// Same Dice threshold as textSimilarity, excluding tags.
	function duplicate(subject: MemorySubject, text: string, threshold: number) {
		const q = tokenSet(text);
		if (!q.size)
			return bySubject[subject].find(
				(m) => !m.wiki && text !== "" && m.text.trim() === text,
			);
		const common = new Map<Document, number>();
		let first: Document | undefined;
		for (const term of q) {
			const matches = postings.get(term);
			if (!matches) continue;
			for (const doc of matches.keys()) {
				if (
					doc.entry.wiki ||
					(first && doc.order >= first.order) ||
					doc.entry.subject !== subject ||
					!doc.terms.has(term)
				)
					continue;
				const shared = (common.get(doc) ?? 0) + 1;
				common.set(doc, shared);
				if ((2 * shared) / (doc.terms.size + q.size) >= threshold) first = doc;
			}
		}
		return first?.entry;
	}
	return { all, personalSelf, bySubject, add, remove, search, duplicate };
}
