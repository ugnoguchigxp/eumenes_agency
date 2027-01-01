/**
 * Lightweight Japanese/English lexical search and similarity engine.
 * Combines normalized ASCII words with Japanese character bigrams (and single
 * CJK/kana characters for very short queries).
 */

const ASCII_WORD = /[a-z0-9][a-z0-9._-]{1,}/gu;
const NON_ASCII_RUN =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const STOP_WORDS = new Set([
	"the",
	"and",
	"for",
	"that",
	"this",
	"with",
	"from",
	"are",
	"was",
	"were",
	"have",
	"has",
	"had",
	"not",
	"but",
	"you",
	"your",
	"can",
	"will",
	"about",
	"into",
	"just",
	"how",
	"what",
	"when",
	"where",
	"why",
]);

export function tokenize(text: string): string[] {
	const norm = text.normalize("NFKC").toLowerCase();
	const tokens: string[] = [];

	for (const match of norm.matchAll(ASCII_WORD)) {
		const word = match[0];
		if (!STOP_WORDS.has(word)) tokens.push(word);
	}

	for (const match of norm.matchAll(NON_ASCII_RUN)) {
		const run = match[0];
		if (run.length === 1) {
			tokens.push(run);
		} else {
			for (let i = 0; i < run.length - 1; i++) {
				tokens.push(run.slice(i, i + 2));
			}
		}
	}

	return tokens;
}

export function tokenSet(text: string): Set<string> {
	return new Set(tokenize(text));
}

/**
 * Symmetric Dice coefficient over token sets (0..1).
 * Works cleanly for both Japanese bigrams and English word queries.
 */
export function textSimilarity(a: string, b: string): number {
	const sa = tokenSet(a);
	const sb = tokenSet(b);
	if (sa.size === 0 && sb.size === 0) {
		return a.trim() === b.trim() && a.trim() !== "" ? 1 : 0;
	}
	if (sa.size === 0 || sb.size === 0) return 0;

	let shared = 0;
	const [smaller, larger] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
	for (const token of smaller) {
		if (larger.has(token)) shared++;
	}
	return (2 * shared) / (sa.size + sb.size);
}

export interface SearchableDoc {
	readonly text: string;
}

export function bm25Term(
	n: number,
	df: number,
	freq: number,
	length: number,
	average: number,
) {
	const k1 = 1.2;
	const b = 0.75;
	const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
	const denom = freq + k1 * (1 - b + (b * length) / Math.max(1, average));
	return idf * ((freq * (k1 + 1)) / denom);
}

/**
 * BM25-inspired ranking for small/medium local collections (memory, wiki,
 * interests, feeds). Returns top `limit` matching documents with score > 0.
 */
export function rankByRelevance<T extends SearchableDoc>(
	query: string,
	docs: readonly T[],
	limit = 8,
): T[] {
	if (docs.length === 0 || limit <= 0) return [];
	const qTokens = tokenSet(query);
	if (qTokens.size === 0) return [];

	const docTokens = docs.map((d) => tokenize(d.text));
	const docFreq = new Map<string, number>();
	let totalLen = 0;
	for (const tokens of docTokens) {
		totalLen += tokens.length;
		const seen = new Set(tokens);
		for (const t of seen) {
			if (qTokens.has(t)) docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
		}
	}
	const avgLen = totalLen / Math.max(1, docs.length);
	const n = docs.length;

	const scored: { doc: T; score: number }[] = [];
	for (let i = 0; i < docs.length; i++) {
		const tokens = docTokens[i]!;
		if (tokens.length === 0) continue;
		const tf = new Map<string, number>();
		for (const t of tokens) {
			if (qTokens.has(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
		}
		if (tf.size === 0) continue;
		let score = 0;
		for (const [term, freq] of tf) {
			const df = docFreq.get(term) ?? 1;
			score += bm25Term(n, df, freq, tokens.length, avgLen);
		}
		scored.push({ doc: docs[i]!, score });
	}

	scored.sort((x, y) => y.score - x.score);
	return scored.slice(0, limit).map((s) => s.doc);
}
