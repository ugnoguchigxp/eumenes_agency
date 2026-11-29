import type { Said } from "./contracts.ts";
import { START_PREPARATION } from "./reply.ts";
import { asksQuestion } from "./text.ts";

/**
 * The user's words a research asked for rests on: what they said since their words were last
 * taken up, up to and with `until` (a said id). Taken up: a reply that called start_preparation, a
 * reply that asked nothing back (it answered what came before), or the newest note before them.
 * What to look into, how far and as of when may be spread over a request and the answers to the
 * agent's questions after it (spec web-note-auto-depth-2026-11-28 §12). Ids in the order said;
 * empty when `until` is not a user's line.
 */
export function wordsSinceAsked(
	said: readonly Said[],
	notes: readonly { readonly at: number }[],
	until: string,
): string[] {
	const last = said.find((s) => s.id === until && s.who === "user");
	if (!last) return [];
	const taken = said
		.filter(
			(s) =>
				s.who === "reply" &&
				s.at < last.at &&
				(s.calls?.some((c) => c.name === START_PREPARATION) ||
					!asksQuestion(s.text)),
		)
		.at(-1)?.at;
	const since = Math.max(
		taken ?? -Infinity,
		...notes.map((n) => n.at).filter((at) => at <= last.at),
	);
	return said
		.filter(
			(s) =>
				s.who === "user" && (s === last || (s.at > since && s.at < last.at)),
		)
		.map((s) => s.id);
}
