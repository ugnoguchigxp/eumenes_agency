import type { PersonStore } from "./store.ts";

export interface ResearchMaterial {
	readonly id: string;
	readonly title: string;
	readonly summary: string;
	readonly refs: readonly string[];
}

export function observeResearchMaterials(store: PersonStore) {
	const list = (): ResearchMaterial[] => [
		...store.recentFeedItems(12).map((item) => ({
			id: `feed:${item.id}`,
			title: item.title,
			summary: item.summary.slice(0, 400),
			refs: [item.url],
		})),
		...store.listWiki().map((note) => ({
			id: `wiki:${note.id}@${note.revision ?? "legacy"}`,
			title: note.title,
			summary: note.summary,
			refs: note.refs.filter((ref) => /^https?:\/\//iu.test(ref)),
		})),
	];
	// Older sources remain searchable. Only newly observed external material
	// may wake an optional investigation, including after a process restart.
	const seen = new Set(list().flatMap((item) => item.refs));
	return {
		pending: () =>
			list()
				.filter((item) =>
					item.refs.some((ref) => !seen.has(ref) && !store.isSuppressed(ref)),
				)
				.slice(0, 8),
		consume(refs: readonly string[]) {
			for (const ref of refs) seen.add(ref);
		},
	};
}
