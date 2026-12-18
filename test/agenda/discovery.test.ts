import { expect, test } from "bun:test";
import {
	decideDiscovery,
	checkedDiscovery,
	type DiscoveryContext,
	type DiscoveryPlan,
} from "../../src/agenda";
import type { LlmPort } from "../../src/contracts/ports.ts";

const target = {
	subject: "a",
	kind: "boolean",
	predicate: "known",
	unit: null,
	period: "now",
	condition: null,
	object: null,
	many: false,
} as const;
const context: DiscoveryContext = {
	observations: [
		{
			ref: "new",
			text: "<record>",
			kind: "entry",
			fresh: true,
			origin: "record",
			at: 10,
		},
	],
	knowledge: [
		{ ref: "q", target, status: "open", answers: [], basis: ["new"] },
	],
	interests: [],
	methods: [{ ref: "m", target, description: "check" }],
	allowSharing: true,
};
const proposal: DiscoveryPlan = {
	reason: "two explanations",
	evidenceRefs: ["new"],
	interest: null,
	share: null,
	question: {
		target,
		gap: "explanation",
		needed: "independent observation",
		alternatives: [
			{ prediction: true, decision: "continue" },
			{ prediction: false, decision: "reconsider" },
		],
		sameAs: "q",
		related: null,
		methodRefs: [],
	},
};
test("an unanswerable question needs a new source, not a method, conversation or assignment", async () => {
	let calls = 0;
	const llm: LlmPort = {
		async complete(request) {
			calls++;
			expect(request.purpose).toBe("think");
			expect(request.prompt).not.toContain("<record>");
			expect(JSON.parse(request.prompt)).toEqual(context);
			return {
				value: request.schema.parse(proposal),
				model: "",
				inputTokens: 1,
				outputTokens: 1,
				cacheReadTokens: 0,
				latencyMs: 0,
			};
		},
	};
	const signal = new AbortController().signal;
	expect(await decideDiscovery(llm, context, signal)).toEqual(proposal);
	expect(
		await decideDiscovery(llm, { ...context, observations: [] }, signal),
	).toBeNull();
	expect(calls).toBe(1);
	expect(
		checkedDiscovery(context, {
			...proposal,
			question: null,
			evidenceRefs: [],
		}),
	).toBeTruthy();
});
test("the planner cannot mint sources, approvals or identities, relabel an inference or change the period of an offered target", () => {
	for (const delta of [
		{ evidenceRefs: ["agent"] },
		{ evidenceRefs: [] },
		{ evidenceRefs: ["new", "new"] },
		{ share: { finding: "q", whyNow: "interesting" } },
		{ ticket: "implicit" },
		{
			interest: {
				origin: "user_relation",
				status: "emerging",
				existing: null,
				topic: "x",
				counterexample: false,
			},
		},
		{
			interest: {
				origin: "own",
				status: "active",
				existing: null,
				topic: "x",
				counterexample: false,
			},
		},
		{ question: { ...proposal.question, methodRefs: ["unknown"] } },
		{
			question: {
				...proposal.question,
				sameAs: null,
				alternatives: [],
				target: { ...target, kind: "string", object: "not a relation" },
			},
		},
		{
			question: { ...proposal.question, target: { ...target, period: "then" } },
		},
		{
			question: {
				...proposal.question,
				sameAs: null,
				methodRefs: ["m"],
				target: { ...target, condition: "another" },
			},
		},
		{
			question: {
				...proposal.question,
				alternatives: [{ prediction: 1, decision: "wrong type" }],
			},
		},
		{
			question: {
				...proposal.question,
				alternatives: [
					{ prediction: true, decision: "go" },
					{ prediction: false, decision: "go" },
				],
			},
		},
	])
		expect(checkedDiscovery(context, { ...proposal, ...delta })).toBeNull();
});
