import { describe, expect, test } from "bun:test";
import { createMockToolPort } from "../../src/application/mock-tool-port.ts";

const signal = new AbortController().signal;
const use = async (
	port: ReturnType<typeof createMockToolPort>,
	name: string,
	args: unknown,
) => {
	const { content } = await port.call(
		{ id: "x", name, arguments: JSON.stringify(args) },
		signal,
	);
	return JSON.parse(content) as Record<string, unknown>;
};
const delegateArgs = {
	mode: "execute",
	toolchain: "web.search",
	request: "明日の天気を調べる",
	impact: "none",
};

describe("createMockToolPort", () => {
	test("offers the Eumenes tool names with JSON Schema parameters", () => {
		const port = createMockToolPort();
		expect(port.tools.map((t) => t.name)).toEqual([
			"find_toolchain",
			"delegate",
			"memory",
		]);
		for (const t of port.tools) {
			expect(t.description).not.toBe("");
			expect(t.parameters.type).toBe("object");
		}
		expect(JSON.stringify(port.tools)).not.toContain("archive");
		expect(JSON.stringify(port.tools)).not.toContain("told");
	});

	test("find_toolchain returns fixed candidates", async () => {
		const port = createMockToolPort();
		const a = await use(port, "find_toolchain", { query: "天気" });
		const b = await use(port, "find_toolchain", { query: "音楽" });
		expect(a).toEqual(b);
		expect(
			(a.candidates as { toolchain: string }[]).map((c) => c.toolchain),
		).toContain("web.search");
		expect((await use(port, "find_toolchain", {})).status).toBe("error");
	});

	test("delegate gives a distinct receipt only for valid calls", async () => {
		const port = createMockToolPort();
		const accepted = await use(port, "delegate", delegateArgs);
		expect(accepted).toEqual({ status: "accepted", workRef: "work-1" });
		for (const bad of [
			{ ...delegateArgs, mode: "run" },
			{ ...delegateArgs, toolchain: "nope" },
			{ ...delegateArgs, request: " " },
		])
			expect((await use(port, "delegate", bad)).status).toBe("error");
		expect(await use(port, "delegate", delegateArgs)).toEqual({
			status: "accepted",
			workRef: "work-2",
		});
		expect((await use(port, "work", {})).error).toBe("unknown_tool");
		const { content } = await port.call(
			{ id: "y", name: "delegate", arguments: "not json" },
			signal,
		);
		expect(content).toContain("invalid_arguments");
	});

	test("memory read returns the canned result and request is accepted", async () => {
		const port = createMockToolPort({ memory: "猫が好き" });
		expect(
			await use(port, "memory", { operation: "read", query: "好み" }),
		).toEqual({
			result: "猫が好き",
		});
		expect(
			await use(port, "memory", { operation: "request", text: "覚えて" }),
		).toEqual({
			status: "accepted",
		});
		expect((await use(port, "memory", { operation: "drop" })).status).toBe(
			"error",
		);
		expect((await use(port, "nothing", {})).error).toBe("unknown_tool");
	});

	test("tool calls honour cancellation", async () => {
		const port = createMockToolPort();
		const controller = new AbortController();
		controller.abort();
		await expect(
			port.call(
				{ id: "x", name: "memory", arguments: "{}" },
				controller.signal,
			),
		).rejects.toBeDefined();
	});
});
