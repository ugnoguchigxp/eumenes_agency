import type { ResponseInputItem } from "openai/resources/responses/responses";
import type { LunaClient } from "../luna.ts";
import type { Sandbox } from "../sandbox.ts";
import type { PersonStore } from "../store.ts";
import type { DriveEvent, PersonConfig, ToolSpec } from "../types.ts";

const devTools: readonly ToolSpec[] = [
	{
		name: "sandbox_list",
		description: "隔離サンドボックス内のファイル一覧を見る。",
		parameters: { type: "object", additionalProperties: false, properties: {} },
	},
	{
		name: "sandbox_read",
		description: "隔離サンドボックス内のファイルを読む。",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["path"],
			properties: { path: { type: "string" } },
		},
	},
	{
		name: "sandbox_write",
		description:
			"承認済みの開発提案（proposalId）に基づき、隔離サンドボックス内にコードや実験ファイルを書く。",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["proposalId", "path", "content"],
			properties: {
				proposalId: {
					type: "string",
					description: "承認済みの提案 ID（dev-...）",
				},
				path: { type: "string" },
				content: { type: "string" },
			},
		},
	},
	{
		name: "sandbox_run",
		description:
			"承認済みの開発提案（proposalId）に基づき、隔離サンドボックス内の .ts / .js スクリプトを実行する。",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["proposalId", "path"],
			properties: {
				proposalId: {
					type: "string",
					description: "承認済みの提案 ID（dev-...）",
				},
				path: { type: "string" },
			},
		},
	},
	{
		name: "complete_development",
		description:
			"承認済みの開発提案（proposalId）の作業を終え、結果を記録してユーザーへ報告候補を積む。",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["proposalId", "summary"],
			properties: {
				proposalId: {
					type: "string",
					description: "承認済みの提案 ID（dev-...）",
				},
				summary: { type: "string" },
				files: { type: "array", items: { type: "string" } },
			},
		},
	},
];

function safeJsonArgs(raw: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((v): v is string => typeof v === "string" && v.trim() !== "")
		: [];
}

/**
 * [dev] phase: executes ONLY user-approved development proposals inside the
 * isolated sandbox. Refuses in code if no approved proposal matches.
 */
export async function runDevPhase(input: {
	readonly store: PersonStore;
	readonly sandbox: Sandbox;
	readonly luna: LunaClient;
	readonly config: PersonConfig;
	readonly rememberAction: (line: string) => void;
	readonly emit: (event: DriveEvent) => void;
	readonly signal: AbortSignal;
	readonly now: () => number;
}): Promise<{ readonly rounds: number; readonly completed: number }> {
	const approved = input.store
		.listDevProposals()
		.filter((p) => p.status === "approved");
	if (approved.length === 0) {
		return { rounds: 0, completed: 0 };
	}

	const conversation: ResponseInputItem[] = [
		{
			role: "user",
			content: [
				"今は [dev]（承認済み開発の実行）フェーズです。",
				"<approvedProposals>",
				JSON.stringify(
					approved.map((p) => ({
						id: p.id,
						title: p.title,
						goal: p.goal,
						plan: p.plan,
					})),
					null,
					2,
				),
				"</approvedProposals>",
				`sandboxFiles: ${JSON.stringify(input.sandbox.list().slice(0, 20))}`,
			].join("\n"),
		},
	];

	let rounds = 0;
	let completed = 0;
	const maxRounds = Math.max(5, input.config.maxDriveToolRounds);

	for (let r = 0; r < maxRounds; r++) {
		input.signal.throwIfAborted();
		rounds++;
		const turn = await input.luna.completeTools(
			{
				layer: "dev",
				effort: input.config.driveEffort,
				instructions: [
					"あなたは自律エージェントの [dev]（承認済み開発）フェーズです。",
					"approvedProposals に記載された承認済みの提案だけを開発・実行し、終わったら complete_development で結果を記録してください。",
					"提案に書かれた範囲を超える操作や、未承認の開発は行いません。",
				].join("\n"),
				input: conversation,
				tools: devTools,
				maxOutputTokens: 1_500,
			},
			input.signal,
		);

		if (turn.text) {
			input.emit({
				type: "drive_thought",
				at: input.now(),
				stage: "dev",
				text: turn.text,
			});
		}
		if (turn.toolCalls.length === 0) break;

		conversation.push(...turn.opaqueOutput);
		for (const call of turn.toolCalls) {
			input.signal.throwIfAborted();
			const args = safeJsonArgs(call.arguments);
			let output = "";
			let summary = call.name;
			let blocked = false;

			try {
				switch (call.name) {
					case "sandbox_list": {
						const files = input.sandbox.list();
						summary = `sandbox_list (${files.length})`;
						output = JSON.stringify(files);
						break;
					}
					case "sandbox_read": {
						const path = String(args["path"] ?? "");
						summary = `sandbox_read: ${path}`;
						output = input.sandbox.read(path);
						break;
					}
					case "sandbox_write": {
						const proposalId = String(args["proposalId"] ?? "").trim();
						const proposal = proposalId
							? input.store.getDevProposal(proposalId)
							: null;
						if (!proposal || proposal.status !== "approved") {
							blocked = true;
							summary = "blocked sandbox_write (approval required)";
							output = "refused: development_requires_user_approval";
							break;
						}
						const written = input.sandbox.write(
							String(args["path"] ?? ""),
							String(args["content"] ?? ""),
						);
						summary = `sandbox_write: ${written.path} (${written.bytes}B)`;
						output = JSON.stringify(written);
						break;
					}
					case "sandbox_run": {
						const proposalId = String(args["proposalId"] ?? "").trim();
						const proposal = proposalId
							? input.store.getDevProposal(proposalId)
							: null;
						if (!proposal || proposal.status !== "approved") {
							blocked = true;
							summary = "blocked sandbox_run (approval required)";
							output = "refused: development_requires_user_approval";
							break;
						}
						const path = String(args["path"] ?? "");
						const result = await input.sandbox.run(path, input.signal);
						summary = `sandbox_run: ${path} (exit=${result.exitCode ?? "null"}, ${result.durationMs}ms)`;
						output = JSON.stringify(result);
						break;
					}
					case "complete_development": {
						const proposalId = String(args["proposalId"] ?? "").trim();
						const proposal = proposalId
							? input.store.getDevProposal(proposalId)
							: null;
						if (!proposal || proposal.status !== "approved") {
							blocked = true;
							summary = "blocked complete_development (approval required)";
							output = "refused: development_requires_user_approval";
							break;
						}
						const resultSummary = String(args["summary"] ?? "").trim();
						const files = asStringArray(args["files"]);
						const updated = input.store.setDevProposalStatus(
							proposalId,
							"completed",
							{
								resultSummary,
								...(files.length ? { files } : {}),
								at: input.now(),
							},
						);
						completed++;
						input.emit({
							type: "dev_completed",
							at: input.now(),
							id: proposalId,
							title: proposal.title,
							summary: resultSummary,
						});
						const askRes = input.store.enqueueAsk({
							kind: "share",
							topic: `開発完了: ${proposal.title}`,
							text: `${proposal.title} — ${resultSummary}`,
							whyForUser: "承認いただいた開発・実験の結果報告",
							origin: "sandbox",
							refs: [`dev:${proposalId}`, ...files.map((f) => `sandbox:${f}`)],
							interestId: proposal.interestId,
							at: input.now(),
						});
						if (askRes.created && askRes.ask) {
							input.emit({
								type: "ask_created",
								at: input.now(),
								id: askRes.ask.id,
								kind: askRes.ask.kind,
								topic: askRes.ask.topic,
								text: askRes.ask.text,
							});
						}
						summary = `complete_development: ${proposalId}`;
						output = JSON.stringify({ completed: true, proposal: updated });
						break;
					}
					default: {
						output = `unknown_tool: ${call.name}`;
						summary = output;
					}
				}
			} catch (error) {
				if (input.signal.aborted) throw error;
				const msg = error instanceof Error ? error.message : String(error);
				output = `error: ${msg}`;
				summary = `${call.name} error: ${msg.slice(0, 60)}`;
			}

			input.rememberAction(`[dev] ${summary}`);
			input.emit({
				type: "drive_tool",
				at: input.now(),
				stage: "dev",
				name: call.name,
				summary,
				...(blocked ? { blocked: true } : {}),
			});
			conversation.push({
				type: "function_call_output",
				call_id: call.id,
				output,
			});
		}
	}

	return { rounds, completed };
}
