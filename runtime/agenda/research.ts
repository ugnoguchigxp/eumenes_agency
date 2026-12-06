import type { NoteRef } from "../../src/agenda/index.ts";
import { untilAborted } from "../../src/application/abort.ts";
import type { MockDocStore } from "./docs.ts";
import type { NoteWriter, WrittenNote } from "./web-research.ts";

interface Job {
	readonly ticketId: string;
	readonly refs: readonly string[];
	readonly returnAt: number;
	readonly result: Promise<WrittenNote | { failed: string }>;
	readonly cancel: AbortController;
	collecting: boolean;
}

export function createAgendaResearch(input: {
	readonly writer: NoteWriter;
	readonly docs: MockDocStore;
	/** A result comes back no earlier than this after the start (0: when it is written). */
	readonly delayMs: number;
	/** Changes a written note before it is saved (a planted instruction in a check). */
	readonly tamper?: (note: WrittenNote) => WrittenNote;
}) {
	let job: Job | null = null;
	return {
		running: () => job !== null,
		/** Takes one request at a time. */
		start(
			ticket: {
				id: string;
				text: string;
				refs: readonly string[];
				delegatedTo?: string;
			},
			at: number,
		): boolean {
			if (job !== null) return false;
			const cancel = new AbortController();
			const result = Promise.resolve()
				.then(() => {
					cancel.signal.throwIfAborted();
					return input.writer(ticket.text, ticket.delegatedTo, cancel.signal);
				})
				.then((n) => (input.tamper ? input.tamper(n) : n))
				.catch((e: unknown) => ({
					failed: e instanceof Error ? e.message : String(e),
				}));
			job = {
				ticketId: ticket.id,
				refs: [...ticket.refs],
				returnAt: at + input.delayMs,
				result,
				cancel,
				collecting: false,
			};
			return true;
		},
		cancel(): string | null {
			if (job === null) return null;
			const cancelled = job;
			job = null;
			cancelled.cancel.abort();
			return cancelled.ticketId;
		},
		nextAt: () => job?.returnAt ?? null,
		/** The finished research, saved as a note, when it is due. */
		async due(now: number): Promise<{
			ticketId: string;
			at: number;
			status: "succeeded" | "failed";
			note: NoteRef | null;
			error: string | null;
		} | null> {
			if (job === null || job.collecting || job.returnAt > now) return null;
			const j = job;
			j.collecting = true;
			const r = await untilAborted(j.result, j.cancel.signal).catch(
				(error: unknown) => {
					if (!j.cancel.signal.aborted) throw error;
					return null;
				},
			);
			if (job !== j || r === null) return null;
			job = null;
			if ("failed" in r)
				return {
					ticketId: j.ticketId,
					at: j.returnAt,
					status: "failed",
					note: null,
					error: r.failed,
				};
			let note: NoteRef;
			try {
				note = input.docs.save({ ...r, refs: j.refs, at: j.returnAt });
			} catch (e) {
				// A note that could not be saved is a failed research, not a stuck one.
				return {
					ticketId: j.ticketId,
					at: j.returnAt,
					status: "failed",
					note: null,
					error: e instanceof Error ? e.message : String(e),
				};
			}
			return {
				ticketId: j.ticketId,
				at: j.returnAt,
				status: "succeeded",
				note,
				error: null,
			};
		},
	};
}
export type AgendaResearch = ReturnType<typeof createAgendaResearch>;
