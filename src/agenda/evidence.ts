import type { AgendaItem, NoteRef, ReplyCall } from "./contracts.ts";
import type { ReportRef } from "../contracts/ports.ts";

export function resultRef(requestId: string, note: NoteRef): ReportRef {
	return {
		requestId,
		resultRef: "note:" + note.id,
		resultRevision: note.revision ?? String(note.at),
	};
}
export function sameResult(a: ReportRef, b: ReportRef) {
	return (
		a.requestId === b.requestId &&
		a.resultRef === b.resultRef &&
		a.resultRevision === b.resultRevision
	);
}

/** The candidate must be a pending promise with the very same source revision. */
export function reportItem(items: readonly AgendaItem[], ref: ReportRef) {
	return items.find(
		(i) =>
			i.status === "open" &&
			i.kind === "talk" &&
			i.promised &&
			i.report &&
			sameResult(i.report, ref),
	);
}

/** IDs only. Tool bodies and model-generated prose are never parsed as provenance. */
export function replyRefs(calls: readonly ReplyCall[]): string[] {
	return calls.flatMap((c) => {
		if (c.refs?.length) return c.refs;
		if (c.name !== "read_note" && c.name !== "show_note") return [];
		try {
			const args: unknown = JSON.parse(c.arguments);
			if (
				args &&
				typeof args === "object" &&
				"id" in args &&
				typeof args.id === "string"
			)
				return ["note:" + args.id.replace(/^note:/u, "")];
		} catch {
			/* malformed requests never received a note */
		}
		return [];
	});
}
