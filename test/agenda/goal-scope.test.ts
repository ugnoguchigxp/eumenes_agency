import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fixtureEnvironment,
	fixturePlan,
	goalInput,
} from "../../eval/agenda/goal-scenario.ts";
import {
	createAgendaAgent,
	START_PREPARATION,
} from "../../src/agenda/index.ts";
import { TOPIC_RECENT_MS } from "../../src/agenda/contracts.ts";
import { createMockDocStore } from "../../runtime/agenda/docs.ts";
import { openGoalHost, type GoalHost } from "../../runtime/agenda/goal-host.ts";
import { openClaudeCodeMock } from "../../runtime/agenda/goal-mock.ts";
import { hasGoalSource } from "../../runtime/agenda/goal-store.ts";
import { createGoalMemory } from "../../runtime/agenda/host-memory.ts";
import { openSnapshotFile } from "../../runtime/agenda/state-file.ts";

test.skipIf(!hasGoalSource())(
	"scope-specific pending work survives switching and restarting the goal host",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "agenda-goal-scope-"));
		const env = fixtureEnvironment();
		const worker = openClaudeCodeMock(dir);
		const knownScopes = createGoalMemory(async (method) =>
			method === "context"
				? {
						status: "context",
						snapshotId: "fixture",
						items: [],
						coverage: { complete: true },
					}
				: { status: "found" },
		);
		const prompts: string[] = [];
		const llm = fixturePlan((_context, prompt) => {
			prompts.push(prompt);
			return { analysis: "保留項目の確認", delegation: null };
		});
		const quiet = () => ({ speechUntil: null, allUntil: null });
		const open = () =>
			openGoalHost({
				...env.options,
				dir,
				llm,
				worker,
				reports: worker,
				shared: {
					scopeKey: "personal",
					docs: createMockDocStore(),
					quiet,
					memory: {
						...knownScopes,
						known: () => [],
						all: () => [],
						steward: async () => ({
							changed: false,
							applied: [],
							rejected: [],
							usage: null,
						}),
						close: async () => {},
					},
				},
			});
		const askResearch = (
			tools: ReturnType<GoalHost["replyTools"]>,
			text: string,
		) =>
			tools.call(
				{
					id: crypto.randomUUID(),
					name: START_PREPARATION,
					arguments: JSON.stringify({ request: text, askedByUser: true }),
				},
				new AbortController().signal,
			);
		let host: GoalHost | null = null;
		try {
			const legacy = createAgendaAgent({ llm, startedAt: env.clock.at });
			legacy.observe({
				id: "old",
				who: "user",
				text: "旧形式の依頼",
				at: env.clock.at,
			});
			legacy.requestResearch({
				text: "帰属が不明な旧形式の調査",
				at: env.clock.at,
			});
			const principalHash = createHash("sha256")
				.update(env.options.principal)
				.digest("hex")
				.slice(0, 12);
			const legacyPath = join(dir, `agenda-${principalHash}.json`);
			openSnapshotFile(legacyPath).save(legacy.snapshot(env.clock.at));
			const legacyContents = readFileSync(legacyPath, "utf8");

			host = await open();
			env.opportunity.scopeKey = "work";
			await host.register(1, goalInput("work", "work"));
			host.observe({
				id: "work",
				who: "user",
				text: "勤務先の依頼",
				at: env.clock.at,
			});
			const workTools = host.replyTools();
			expect(
				(await askResearch(workTools, "勤務先の保留調査")).content,
			).toStartWith("accepted:");

			env.opportunity.scopeKey = "personal";
			await host.register(2, goalInput("personal", "personal"));
			host.observe({
				id: "personal",
				who: "user",
				text: "個人の依頼",
				at: env.clock.at,
			});
			expect(
				(await askResearch(host.replyTools(), "個人の保留調査")).content,
			).toStartWith("accepted:");
			expect(
				(await askResearch(workTools, "スコープ切替前の追加依頼")).content,
			).toBe("refused: scope_changed");
			env.clock.at += TOPIC_RECENT_MS + 1;
			await host.tick();
			expect(prompts.at(-1)).toContain("個人の保留調査");
			expect(prompts.at(-1)).not.toContain("勤務先の保留調査");
			expect(prompts.at(-1)).not.toContain("帰属が不明な旧形式の調査");

			await host.close();
			host = await open();
			env.config.limit = 0;
			await host.tick();
			expect(prompts).toHaveLength(1);
			expect(host.nextAt() ?? env.clock.at).toBeGreaterThan(env.clock.at);
			env.config.limit = 4;
			host.infoChanged();
			await host.tick();
			expect(prompts.at(-1)).toContain("個人の保留調査");
			expect(prompts.at(-1)).not.toContain("勤務先の保留調査");

			env.opportunity.scopeKey = "work";
			await host.tick();
			expect(prompts.at(-1)).toContain("勤務先の保留調査");
			expect(prompts.at(-1)).not.toContain("個人の保留調査");
			expect(prompts.at(-1)).not.toContain("スコープ切替前の追加依頼");
			expect(readFileSync(legacyPath, "utf8")).toBe(legacyContents);
			expect(prompts).toHaveLength(3);
		} finally {
			await host?.close();
			worker.close();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
