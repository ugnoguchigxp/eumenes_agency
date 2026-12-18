/**
 * Standalone tool discovery, simulated delegation receipts and memory requests.
 * Acceptance never implies the work ran. A real host passes its own ToolPort.
 */
import type {
	ReplyToolCall,
	ToolDefinition,
	ToolPort,
} from "../contracts/ports.ts";

export interface MockToolchain {
	readonly toolchain: string;
	readonly description: string;
}

export interface MockToolPortOptions {
	/** Candidates `find_toolchain` returns (fixed, whatever the query). */
	readonly toolchains?: readonly MockToolchain[];
	/** What `memory` `read` returns. */
	readonly memory?: string;
}

export type MockToolPort = ToolPort;

export const defaultMockToolchains: readonly MockToolchain[] = [
	{
		toolchain: "web.search",
		description: "Webを検索して現在の情報を調べる",
	},
	{
		toolchain: "music.generate",
		description: "指定した雰囲気の楽曲を生成する",
	},
];

const object = (
	properties: Record<string, unknown>,
	required: readonly string[],
): Record<string, unknown> => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});

const definitions: readonly ToolDefinition[] = [
	{
		name: "find_toolchain",
		description:
			"仕事を任せられる専門の担当（toolchain）を探す。必要な仕事の内容を query に書く。",
		parameters: object({ query: { type: "string" } }, ["query"]),
	},
	{
		name: "delegate",
		description:
			"見つけた担当への依頼を模擬する。受付IDだけを返し、実行や結果の通知は行わない。",
		parameters: object(
			{
				mode: { type: "string", enum: ["execute", "confirm", "approve"] },
				toolchain: { type: "string" },
				request: { type: "string" },
				announcement: { type: "string" },
				impact: { type: "string" },
			},
			["mode", "toolchain", "request", "impact"],
		),
	},
	{
		name: "memory",
		description:
			"記憶の操作。read=覚えていることを読む、request=記憶への依頼（覚える・直す）。",
		parameters: object(
			{
				operation: { type: "string", enum: ["read", "request"] },
				query: { type: "string" },
				text: { type: "string" },
			},
			["operation"],
		),
	},
];

const modes = ["execute", "confirm", "approve"];

const json = (value: unknown): { content: string } => ({
	content: JSON.stringify(value),
});
const failure = (error: string, detail?: string) =>
	json({ status: "error", error, ...(detail === undefined ? {} : { detail }) });

const str = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() !== "" ? v : undefined;

export const createMockToolPort = (
	options: MockToolPortOptions = {},
): MockToolPort => {
	const toolchains = options.toolchains ?? defaultMockToolchains;
	const memory = options.memory ?? "該当する記憶はありません。";
	let counter = 0;

	const run = (call: ReplyToolCall): { content: string } => {
		let args: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(call.arguments);
			if (
				typeof parsed !== "object" ||
				parsed === null ||
				Array.isArray(parsed)
			)
				return failure("invalid_arguments", "object expected");
			args = parsed as Record<string, unknown>;
		} catch {
			return failure("invalid_arguments", "not JSON");
		}
		switch (call.name) {
			case "find_toolchain": {
				if (str(args.query) === undefined)
					return failure("invalid_arguments", "query");
				return json({ candidates: toolchains });
			}
			case "delegate": {
				const request = str(args.request);
				const toolchain = str(args.toolchain);
				if (
					!modes.includes(String(args.mode)) ||
					request === undefined ||
					toolchain === undefined ||
					str(args.impact) === undefined
				)
					return failure(
						"invalid_arguments",
						"mode, toolchain, request, impact",
					);
				if (!toolchains.some((t) => t.toolchain === toolchain))
					return failure("unknown_toolchain", toolchain);
				return json({ status: "accepted", workRef: `work-${++counter}` });
			}
			case "memory": {
				if (args.operation === "read") return json({ result: memory });
				if (args.operation === "request" && str(args.text) !== undefined)
					return json({ status: "accepted" });
				return failure("invalid_arguments", "operation");
			}
			default:
				return failure("unknown_tool", call.name);
		}
	};

	return {
		tools: definitions,
		call: async (call, signal) => {
			signal.throwIfAborted();
			return run(call);
		},
	};
};
