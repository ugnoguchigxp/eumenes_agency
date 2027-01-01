import type { Sandbox } from "./sandbox.ts";
import type { PersonStore } from "./store.ts";
import type { DevProposal } from "./types.ts";

export const scopeOf = (p: DevProposal) =>
	JSON.stringify([p.id, p.createdAt, p.title, p.goal, p.plan, p.operations]);

export function authorized(p: DevProposal, workspace: string, at: number) {
	const a = p.approval;
	return (
		p.status === "approved" &&
		a &&
		a.proposalId === p.id &&
		a.workspace === workspace &&
		a.scope === scopeOf(p) &&
		a.expiresAt > at &&
		!!a.sourceId
	);
}

type Access =
	{ proposal: DevProposal } | { userId: string; text: string; quote: unknown };

// The model interprets intent. The host enforces the actual turn, revision,
// workspace, operation and file. No stored memory is an execution grant.
export function permit(
	store: PersonStore,
	sandbox: Sandbox,
	at: number,
	access: Access,
	operation: "write" | "run",
	path: string,
) {
	const file = sandbox.resolveSafePath(path);
	if ("userId" in access) {
		return (
			store.latestUserId() === access.userId &&
			typeof access.quote === "string" &&
			!!access.quote.trim() &&
			access.text.includes(access.quote)
		);
	}
	const p = store.getDevProposal(access.proposal.id);
	if (
		!p ||
		!authorized(p, sandbox.dir, at) ||
		p.approval?.sourceId !== access.proposal.approval?.sourceId
	)
		return false;
	// Old proposals can only touch a path stated in the explicitly approved plan.
	return p.operations
		? p.operations.some(
				(op) =>
					op.action === operation && sandbox.resolveSafePath(op.path) === file,
			)
		: p.plan.split(/\s+/u).includes(path) && !!path.trim();
}
