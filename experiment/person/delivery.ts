import type { PersonStore } from "./store.ts";
import type { AskDraft, ChatTurn } from "./types.ts";

export function currentFinding(store: PersonStore, draft: AskDraft) {
	// A sentence may cite a versioned source without itself being a finding.
	if (!draft.report && draft.refs.some((ref) => store.isSuppressed(ref)))
		return false;
	const finding = draft.finding;
	if (!finding) return true;
	const note = store.readWiki(finding.id);
	return note?.id === finding.id && note.revision === finding.revision;
}

// Synchronous output is the commit boundary for both delivery routes. A crash
// with no receipt leaves "sending" for manual inspection, never automatic replay.
export function deliver(
	store: PersonStore,
	draft: AskDraft | undefined,
	turn: Omit<ChatTurn, "id">,
	send: () => void,
) {
	if (draft && !store.setAskStatus(draft.id, "sending", undefined, turn.at))
		throw new Error("stale_draft");
	try {
		send();
	} catch (error) {
		if (draft)
			store.setAskStatus(draft.id, "draft", "delivery_failed", turn.at);
		throw error;
	}
	const receipt = store.appendChat({
		...turn,
		...(draft ? { askId: draft.id } : {}),
		...(draft?.report ? { report: draft.report } : {}),
		...(draft?.proposalId ? { proposalId: draft.proposalId } : {}),
	});
	if (draft) store.setAskStatus(draft.id, "spoken", receipt.id, turn.at);
	return receipt;
}
