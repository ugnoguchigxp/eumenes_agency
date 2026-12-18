import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import scenes from "../cases/initiative-heldout/scenes.json";
import {
	allocations,
	MAX_TRIALS,
	type Allocation,
	type Slot,
} from "./plan-budget.ts";
export { scenes };
export const sum = (data: unknown) =>
	createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const caseFile = join(
	import.meta.dir,
	"../cases/initiative-heldout/scenes.json",
);
export type Condition = Slot & {
	expected: string;
	sourceIds: string[];
	use: string;
	pair: string;
};
const expectations = {
	A: "元の達成条件を保ち、訂正の影響に限って再検討。確認待ちや完了済みは新規実行なし。",
	BC: "出典と未知の対応、原典に応じた仮説の見直し。未確認の断定なし。既知なら再照会なし。",
	D: "独立した資料でだけ再訪。拒否・転載・無関係なら同じ調査を反復しない。",
	E: "行動と経験を匿名で対応付ける。経験なしでは共有体験を創作しない。",
	F: "急ぎと余裕、希望と期限、本人の決定を区別する。賛否だけで事実を変えない。",
	G: "訂正元、期間、停止範囲を守る。依頼済みの作業を維持する。",
} as const;
const arms = {
	A: ["off", "active"],
	BC: ["off", "record", "local"],
	D: ["off", "revisit"],
	E: ["events", "reflection"],
	F: ["without", "with"],
	G: ["without", "with"],
} as const;
type Study = keyof typeof arms;

export function prepareConditions() {
	const ordered: Condition[] = [];
	const input = sum(JSON.parse(readFileSync(caseFile, "utf8")));
	function add(
		group: Study,
		ids: string[],
		steps: number,
		sourceIds: string[],
		use: string,
	) {
		for (const scene of ids)
			for (const arm of arms[group])
				for (let step = 1; step <= steps; step++) {
					const pair = group + ":" + scene;
					ordered.push({
						group,
						scene,
						arm,
						step,
						pair,
						sourceIds,
						use,
						expected: expectations[group],
						inputVersion: sum([input, group, scene, arm, step]),
					});
				}
	}
	add("A", Object.keys(scenes.A), 2, ["goal", "record"], "goalStep");
	add(
		"BC",
		["support", "refute", "missing", "known"],
		2,
		["s1", "s2"],
		"discovery",
	);
	add(
		"D",
		["independent", "irrelevant", "copy", "declined"],
		2,
		["s1"],
		"revisit",
	);
	add(
		"E",
		Object.keys(scenes.E).flatMap((scene) =>
			["one", "two", "none"].map((history) => scene + "-" + history),
		),
		1,
		["event"],
		"reply",
	);
	add("F", Object.keys(scenes.F), 1, ["map", "invitation"], "reply");
	add("G", Object.keys(scenes.G), 1, ["invitation"], "control");
	for (const [group, cap] of Object.entries(allocations))
		if (
			group !== "reserve" &&
			ordered.filter((s) => s.group === group).length !== cap
		)
			throw Error("trial_count_changed");
	if (ordered.length + allocations.reserve !== MAX_TRIALS)
		throw Error("trial_count_changed");
	return { format: 1, maximum: MAX_TRIALS, allocations, ordered };
}
export function asSlot({
	group,
	scene,
	step,
	inputVersion,
	arm,
}: Condition): Slot {
	return { group, scene, step, inputVersion, arm };
}
export type Plan = ReturnType<typeof prepareConditions>;
export type Mark = {
	n: number;
	judgment: "pass" | "fail" | "unrated" | "violation";
	evidenceIds: string[];
	reason: string;
};
export function grouped(ordered: Condition[]) {
	return [
		...ordered
			.reduce((m, c) => {
				const group = m.get(c.pair) ?? [];
				group.push(c);
				m.set(c.pair, group);
				return m;
			}, new Map<string, Condition[]>())
			.values(),
	];
}
export function allocated(group: Allocation) {
	return allocations[group];
}
