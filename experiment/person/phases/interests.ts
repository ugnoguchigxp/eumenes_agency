import type { InterestNode } from "../types.ts";

// Recency alone lets a run of conversations displace every personal project.
// Keep one example of each available starting point, then fill by recency.
export function driveInterests(nodes: readonly InterestNode[], limit: number) {
	const recent = [...nodes].reverse().sort((a, b) => b.updatedAt - a.updatedAt);
	const live = recent.filter(
		(i) => i.status === "active" || i.status === "seed",
	);
	const chosen = new Set<InterestNode>();
	for (const item of [
		live.find((i) => i.axis === "self"),
		live.find((i) => i.status === "seed"),
		recent.find((i) => i.axis === "self" && i.status === "dormant"),
		live.find((i) => i.axis === "bridge"),
		live.find((i) => i.axis === "user"),
		...live,
	]) {
		if (chosen.size >= limit) break;
		if (item) chosen.add(item);
	}
	return [...chosen];
}

// Keep the ordinary list intact. Bound extra history across the whole prompt.
export function interestContext(
	nodes: readonly InterestNode[],
	limit = nodes.length,
) {
	const visible = nodes.slice(-limit);
	const recent = visible
		.filter((i) => i.status !== "dormant" && (i.derivedFrom || i.notes.length))
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, 3);
	return visible.map((i) => {
		const include = recent.includes(i);
		const parent =
			include && i.derivedFrom
				? nodes.find((p) => p.id === i.derivedFrom)
				: null;
		return {
			id: i.id,
			axis: i.axis,
			status: i.status,
			topic: i.topic,
			why: i.why,
			steps: i.steps,
			staleSteps: i.staleSteps,
			...(include && i.notes.length ? { notes: i.notes.slice(-2) } : {}),
			...(parent
				? {
						parent: {
							id: parent.id,
							topic: parent.topic,
							note: parent.notes.at(-1),
						},
					}
				: {}),
		};
	});
}
