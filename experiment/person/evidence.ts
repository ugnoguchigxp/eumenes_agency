import type { GatheredEvidence } from "./types.ts";
import {
	independentRefs,
	type ObsInfo,
} from "../../src/domains/agency/settle-interests.ts";
// Only real tool observations enter this count. Several links from one
// response and revisits to the same source do not independently corroborate it.
export function evidenceRefs(evidence: readonly GatheredEvidence[]) {
	const obs = new Map<string, ObsInfo>();
	for (const [index, item] of evidence.entries()) {
		for (const ref of item.sources ?? []) {
			if (!obs.has(ref))
				obs.set(ref, { actor: "tool", causationId: String(index) });
		}
	}
	return independentRefs([...obs.keys()], [], obs);
}
