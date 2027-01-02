import type {
	NoteWriter,
	WrittenNote,
} from "../../runtime/agenda/web-research.ts";
import { untilAborted } from "../../src/application/abort.ts";
import { settle } from "./research.ts";
import type { PersonStore } from "./store.ts";
import type { AskDraft, Finding, Research } from "./types.ts";
import { isBlockedHost } from "./web.ts";

export function publicSourceUrl(raw: string) {
	if (!/^https?:\/\/\S+$/u.test(raw)) return;
	const url = URL.parse(raw);
	if (url && !url.username && !url.password && !isBlockedHost(url.hostname))
		return url.href;
}

export function sourceUrls(markdown: string) {
	const sections = markdown.split(/^#{1,6}[ \t]+(.+)$/mu);
	const heading = sections.findIndex(
		(text, index) => index % 2 === 1 && text.trim() === "出典",
	);
	if (heading === -1) return [];
	const refs = new Set<string>();
	for (const line of sections[heading + 1]?.split(/\r?\n/u) ?? []) {
		const match = /^\s*[-*]\s+\[[^\]]+\]\(<?(https?:\/\/\S+?)>?\)\s*$/u.exec(
			line,
		);
		const href = match && publicSourceUrl(match[1]!);
		if (href) refs.add(href);
	}
	return [...refs].slice(0, 8);
}

function saveFinding(
	store: PersonStore,
	task: Research,
	result: WrittenNote | null,
	at: number,
): Finding | undefined {
	if (!result) return;
	const refs = sourceUrls(result.markdown);
	if (!refs.length || refs.some((ref) => store.isSuppressed(ref))) return;
	const note = store.writeWiki({
		id: `research-${task.id}`,
		title: result.title,
		summary: result.summary,
		body: result.markdown,
		lookup: [task.goal],
		origins: ["web"],
		refs: [task.userTurnId!, ...refs],
		at,
	});
	return {
		id: note.id,
		revision: note.revision!,
		title: note.title,
		summary: note.summary,
		change: note.summary,
		refs,
	};
}

function reportResult(
	store: PersonStore,
	task: Research,
	finding: Finding | undefined,
	received: boolean,
	at: number,
) {
	if (!finding)
		return settle(store, task, [], at, undefined, {
			status: "failed",
			summary: received
				? "出典を確認できる調査結果が得られませんでした。"
				: "Codex の検索担当から調査結果を取得できませんでした。",
			remaining: "",
			waitMinutes: 0,
		});
	const { id, summary, refs } = finding;
	return settle(
		store,
		task,
		[{ tool: "codex_web_research", summary, snippet: summary, sources: refs }],
		at,
		finding,
		{
			status: "complete",
			summary,
			remaining: [
				...refs.filter((ref) => ref.length <= 330).slice(0, 3),
				`調査メモを読むには /read ${id}`,
			].join("\n"),
			waitMinutes: 0,
		},
	);
}

export function createDelegatedResearch(input: {
	readonly store: PersonStore;
	readonly writer: NoteWriter;
	readonly canStart: () => boolean;
	readonly now: () => number;
	readonly onReady: (draft?: AskDraft, checked?: readonly string[]) => void;
	readonly canShare: () => boolean;
	readonly onError: (error: unknown) => void;
}) {
	let active: { task: Research; cancel: AbortController } | undefined;
	const eligible = (task: Research) =>
		task.web && task.userTurnId && !input.store.isSuppressed(task.userTurnId);
	const current = (task: Research) =>
		input.store
			.research()
			.find(
				(candidate) =>
					candidate.id === task.id &&
					candidate.userTurnId === task.userTurnId &&
					candidate.goal === task.goal &&
					eligible(candidate),
			);

	async function run(task: Research, signal: AbortSignal) {
		// The completed report may already be durable if the process exited
		// between saving the report and removing the request from the queue.
		if (
			input.store
				.listAsks()
				.some(
					(ask) =>
						ask.status !== "dropped" &&
						ask.request?.web &&
						ask.request.id === task.id &&
						ask.request.goal === task.goal &&
						ask.request.userTurnId === task.userTurnId,
				)
		) {
			input.store.saveResearch(
				input.store.research().filter((item) => item !== task),
			);
			input.onReady();
			return;
		}
		let result: WrittenNote | null;
		try {
			const work = Promise.resolve().then(() => {
				signal.throwIfAborted();
				return current(task)
					? input.writer(task.goal, undefined, signal)
					: null;
			});
			result = await untilAborted(work, signal);
		} catch {
			result = null;
		}
		if (signal.aborted) return;
		const live = current(task);
		if (!live) return;
		const at = input.now();
		const finding = saveFinding(input.store, live, result, at);
		let report: AskDraft | null | undefined;
		let share: AskDraft | undefined;
		if (live.verification) {
			// A private check never acquires the delivery privileges of a promise.
			// Keep the sourced note even if the user has since changed the subject.
			input.store.saveResearch(
				input.store.research().filter((item) => item !== live),
			);
			const { wait, speechDelay } = input.store.conversation();
			const reply = input.store.recentChat(1)[0];
			if (
				finding &&
				live.userTurnId === input.store.latestUserId() &&
				reply?.role === "assistant" &&
				reply.replyTo === live.userTurnId &&
				(!wait || (wait.mode === "question" && wait.sourceId === reply.id)) &&
				input.canShare() &&
				!input.store.hasTurnDraft()
			) {
				const saved = input.store.enqueueAsk({
					kind: "share",
					verifiesReply: reply.id,
					topic: finding.title,
					text: finding.summary,
					whyForUser:
						"直前の回答を公開資料で照合。誤りがあれば出典を添えて訂正する。",
					origin: "web",
					finding,
					at,
					refs: [
						live.userTurnId!,
						reply.id,
						`wiki:${finding.id}@${finding.revision}`,
						...finding.refs,
					],
					...(speechDelay && speechDelay.userId === live.userTurnId
						? { notBefore: speechDelay.until }
						: {}),
				});
				if (saved.created && saved.ask) share = saved.ask;
			}
		} else {
			report = reportResult(input.store, live, finding, !!result, at);
			if (!report) return;
		}
		input.store.experience.record({
			at,
			action: "knowledge",
			initiative: live.verification ? "unknown" : "request",
			goal: live.goal,
			outcome: finding ? "complete" : "failed",
			result: finding?.summary ?? report?.text ?? "出典を確認できなかった",
			remaining: "",
			sources: finding?.refs ?? [],
			refs: report?.refs ?? [live.userTurnId!, ...(finding?.refs ?? [])],
			...(finding
				? { wiki: { id: finding.id, revision: finding.revision } }
				: {}),
			...(report ? { reportAskId: report.id } : {}),
		});
		input.onReady(share, live.verification ? finding?.refs : undefined);
	}

	function verify(userTurnId: string, goal: string) {
		// Refresh the reports first: a stale report may be put back in the queue.
		if (input.store.draftAsks().some((a) => a.report)) return false;
		const tasks = input.store.research();
		if (
			!goal ||
			goal.length > 300 ||
			userTurnId !== input.store.latestUserId() ||
			input.store.isSuppressed(userTurnId) ||
			tasks.some((r) => r.web || r.userTurnId === userTurnId) ||
			tasks.filter((r) => r.userTurnId).length >= 4
		)
			return false;
		input.store.saveResearch([
			...tasks,
			{
				id: crypto.randomUUID(),
				goal,
				userTurnId,
				web: true,
				verification: true,
			},
		]);
		sync();
		return true;
	}

	function sync() {
		if (active) {
			if (!current(active.task)) active.cancel.abort();
			return;
		}
		if (!input.canStart()) return;
		const task = input.store.research().find(eligible);
		if (!task) return;
		const cancel = new AbortController();
		active = { task, cancel };
		void run(task, cancel.signal).then(
			() => {
				active = undefined;
				sync();
			},
			(error) => {
				active = undefined;
				input.onError(error);
			},
		);
	}

	return { verify, sync, stop: () => active?.cancel.abort() };
}
