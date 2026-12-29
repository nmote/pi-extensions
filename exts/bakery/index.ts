import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { defaultBranch } from "../../bakery/policy.ts";
import { assigned, dependencyBlock, pausedBy, schedule } from "../../bakery/model.ts";
import { assertWorkerPolicy, workerTools } from "../auto-approve/worker.ts";
import type { CompactTask } from "../background-tasks/widget.ts";
import { associatedItem, ASSOCIATION_ENTRY } from "../backlog/association.ts";
import { expandHome } from "../backlog/repo.ts";
import { assertAvailable, backlogDir, BacklogStore, type StoreSnapshot } from "../backlog/store.ts";
import { acknowledge, briefing, descriptionKey, mutateTask, workerId } from "../backlog/task.ts";
import { assertStoreAvailable } from "./availability.ts";
import { ask, preview, respond, suspend, takeUpdates } from "../backlog/threads.ts";
import { runPaused, schedulerActivity } from "../shared/bakery-groups.ts";
import { SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";
import { repository } from "../worktrees/git.ts";
import { guardSessions } from "../worktrees/guard.ts";
import { deliverySchema, deliver } from "./delivery.ts";
import { withRepoLock } from "./local.ts";

type Outcome = "suspended" | "finished";
function notify(ctx: ExtensionContext, type: Outcome | "failure" | "ready" | "waiting", reason?: string) {
	ctx.ui.notify(`bakery:${JSON.stringify({ type, reason })}`, "info");
}

function result(text: string, terminal = false) {
	return { content: [{ type: "text" as const, text }], details: { terminal }, terminate: terminal };
}

const action = { executionMode: "sequential", exposure: "model-only" } as const;

export default function bakery(pi: ExtensionAPI) {
	const id = workerId();
	if (!id) return;
	guardSessions(pi);
	if (process.env[SUBAGENT_TOKEN_ENV]) return;
	const store = new BacklogStore(backlogDir());
	const sessionId = process.env.BAKERY_SESSION;
	const root = process.env.BAKERY_ROOT;
	const token = process.env.BAKERY_WORKTREE_TOKEN;
	const physical = process.cwd();
	let ready = false;
	let stopped = false;
	let outstanding: (() => boolean) | undefined;
	const unsubscribe = pi.events.on("subagents:work-probe", probe => { outstanding = probe as () => boolean; });
	let lastSnapshot = JSON.stringify({ type: "background_tasks", tasks: [] });
	const unsubscribeTasks = pi.events.on("background-tasks:snapshot", event => {
		const { ctx, tasks } = event as { ctx: ExtensionContext; tasks: CompactTask[] };
		const snapshot = JSON.stringify({ type: "background_tasks", tasks });
		if (stopped || snapshot === lastSnapshot) return;
		lastSnapshot = snapshot;
		ctx.ui.notify(`bakery:${snapshot}`, "info");
	});
	pi.on("session_shutdown", () => { unsubscribe(); unsubscribeTasks(); });

	const check = (snapshot: StoreSnapshot, signal?: AbortSignal, allowPaused = false) => {
		signal?.throwIfAborted();
		assertAvailable(snapshot, id);
		const item = snapshot.items.get(id)?.item;
		if (stopped || !item || !assigned(item) || item.repos.length !== 1 || realpathSync(expandHome(item.repos[0])) !== root ||
			!sessionId || item.bakery?.sessions?.at(-1) !== sessionId) throw new Error("Bakery assignment or session changed");
		if (!allowPaused && (runPaused() || pausedBy(snapshot, item))) throw new Error("Bakery paused; record progress and end the turn");
		if (item.bakery.wait) throw new Error(item.bakery.wait.reason);
	};

	async function checkWorkspace() {
		const info = await repository(physical);
		const tree = info.trees.find(tree => tree.path === physical);
		if (info.root !== root || !token || tree?.managed?.token !== token || tree.managed.name !== `#${id}`) {
			throw new Error("Bakery workspace changed");
		}
	}

	pi.on("session_start", async (_, ctx) => {
		try {
			const manager = ctx.sessionManager;
			if (!root || ctx.mode !== "rpc" || manager.getSessionId() !== sessionId || !manager.getSessionFile() ||
				manager.getSessionFile() !== process.env.BAKERY_SESSION_FILE || ctx.cwd !== join(root, ".worktrees/backlog", id) ||
				manager.getHeader()?.cwd !== ctx.cwd || realpathSync(ctx.cwd) !== physical) throw new Error("Unexpected Bakery session");
			await withRepoLock(root, checkWorkspace);
			assertWorkerPolicy(pi);
			await store.withLock(async locked => check(await locked.load(), undefined, true));
			const tools = workerTools(false);
			pi.setActiveTools(tools);
			const active = pi.getActiveTools();
			const missing = tools.filter(name => !active.includes(name));
			if (missing.length) throw new Error(`Missing Bakery tools: ${missing.join(", ")}`);
			if (!outstanding || !pi.getCommands().some(c => c.name === "autonomous")) {
				throw new Error("Missing background tasks or autonomy");
			}
			if (associatedItem(ctx.sessionManager) !== id) pi.appendEntry(ASSOCIATION_ENTRY, { id, sessionId });
			ready = true;
			notify(ctx, "ready");
		} catch (error) {
			notify(ctx, "failure", String(error));
		}
	});
	pi.on("tool_call", async (_event, ctx) => {
		if (!ready || stopped) return { block: true, reason: "Bakery worker inactive", terminate: true };
		try {
			await assertStoreAvailable(store, id, ctx.signal);
		} catch (error) {
			return { block: true, reason: `Bakery work unavailable: ${error instanceof Error ? error.message : String(error)}`, terminate: true };
		}
	});

	function complete(ctx: ExtensionContext, outcome: Outcome) {
		stopped = true;
		notify(ctx, outcome);
		return result(outcome, true);
	}

	for (const name of ["answer", "escalate"] as const) {
		pi.registerTool({
			...action, name, label: name,
			description: `${name === "answer" ? "Answer" : "Forward to your supervisor"} a question routed to you. Use the originating item ID, thread ID and current message count as version.`,
			parameters: Type.Object({
				origin: Type.String(), thread: Type.String(), version: Type.Integer({ minimum: 1 }),
				text: name === "answer" ? Type.String() : Type.Optional(Type.String()),
			}),
			async execute(_, { origin, thread, version, text }, signal) {
				await mutateTask(store, origin, (_item, snapshot) => {
					check(snapshot, signal);
					assertAvailable(snapshot, origin);
					respond(snapshot, origin, thread, version, id, name, text ?? "");
				});
				return result("Response recorded. Continue task execution.");
			},
		});
	}

	pi.on("message_end", async ({ message }) => {
		if (stopped) return;
		if (message.role === "toolResult") {
			if (message.isError || !["checkpoint", "finish", "suspend"].includes(message.toolName)) return;
		} else if (!ready || message.role !== "user") return;
		const text = typeof message.content === "string" ? message.content :
			message.content.map(part => part.type === "text" ? part.text : "").join("\n");
		await mutateTask(store, id, (item, snapshot) => {
			assertAvailable(snapshot, id);
			if (!assigned(item) || item.bakery?.wait || item.bakery?.sessions?.at(-1) !== sessionId) return;
			if (message.role === "user" || message.toolName === "suspend") acknowledge(item, snapshot, text);
			else {
				const updates = preview(snapshot, id).join("\n");
				if (updates && text.endsWith(`\n${updates}`)) takeUpdates(snapshot, id);
			}
		});
	});
	pi.on("agent_settled", (event, ctx) => {
		if (!stopped && !event.aborted && outstanding?.()) notify(ctx, "waiting");
	});
	pi.registerTool({
		...action, name: "ask", label: "Ask",
		description: "Ask your supervisor or request a guidance_change from Nat. Use thread for follow-ups. Continue independent work; asking does not suspend or grant permission.",
		parameters: Type.Object({
			question: Type.String({ pattern: "\\S" }), context: Type.Optional(Type.String()), recommendation: Type.Optional(Type.String()),
			kind: Type.Optional(Type.Enum(["question", "guidance_change"])), thread: Type.Optional(Type.String()),
		}),
		async execute(_, { question, context, recommendation, kind, thread }, signal) {
			const text = [question, context, recommendation && `Recommendation: ${recommendation}`].filter(Boolean).join("\n");
			const asked = await mutateTask(store, id, (item, snapshot) => {
				check(snapshot, signal);
				return ask(item, text, kind ?? "question", thread);
			});
			return result(`Question recorded in thread ${asked.id}. Continue independent work.`);
		},
	});

	function canStop(ctx: ExtensionContext) {
		if (outstanding?.() || ctx.hasPendingMessages()) throw new Error("Wait for background work and queued messages first");
		const entry = ctx.sessionManager.getBranch().reverse().find(e => e.type === "message" && e.message.role === "assistant");
		if (entry?.type === "message" && entry.message.role === "assistant" && entry.message.content.filter(c => c.type === "toolCall").length > 1) {
			throw new Error("Call suspend, checkpoint or finish alone");
		}
	}

	pi.registerTool({
		...action, name: "suspend", label: "Suspend",
		description: "Call alone when no independent authorized work remains. Give a reason. Requires a pending request for an answer, unfinished direct child or unmet prerequisite. You may defer routed questions if another event can wake you.",
		parameters: Type.Object({ reason: Type.String({ pattern: "\\S" }) }),
		async execute(_, { reason }, signal, _update, ctx) {
			const updates = await mutateTask(store, id, (item, snapshot) => {
				check(snapshot, signal);
				canStop(ctx);
				const unseen = briefing(item, snapshot);
				if (unseen) return unseen;
				suspend(snapshot, id, reason);
				const { active, failed } = schedulerActivity(store);
				// A worker shutting down after suspend is not a live escape.
				const running = active.filter(key => !snapshot.items.get(key)?.item.bakery?.wait);
				const { deadlocks } = schedule(snapshot, new Map(failed.map(key => [key, "failed"])), running);
				const cycle = deadlocks.find(group => group.reached.has(id));
				if (cycle) throw new Error(cycle.reason);
			});
			return updates ? result(`Not suspended. Continue with:\n${updates}`) : complete(ctx, "suspended");
		},
	});
	for (const name of ["checkpoint", "finish"] as const) pi.registerTool({
		...action, name, label: name === "finish" ? "Finish" : "Checkpoint",
		description: name === "finish"
			? "Call alone for final delivery, including an unchanged checkpoint or non-code findings. Requires completed dependencies, terminal children and answered questions. Local roots land locally."
			: "Call alone to publish a validated, independently useful commit to your parent or land a local root. Continue working; only finish completes the task.",
		parameters: deliverySchema,
		async execute(_, input, signal, _update, ctx) {
			const cwd = realpathSync(ctx.cwd);
			const attempt = (target?: string, prepared?: string) => mutateTask(store, id, async (item, snapshot) => {
				check(snapshot, signal);
				canStop(ctx);
				const dependency = dependencyBlock(snapshot, item);
				if (dependency) throw new Error(dependency);
				if (item.bakery?.reviewed !== descriptionKey(item)) throw new Error("Reconcile the latest external description update before delivery");
				const unseen = preview(snapshot, id);
				if (unseen.length) return { updates: unseen };
				return deliver(item, snapshot, cwd, input, name, target, prepared);
			});
			if (!root) throw new Error("Missing Bakery repository");
			const next = await withRepoLock(root, async () => {
				if (ready) {
					if (cwd !== physical) throw new Error("Bakery workspace changed");
					await checkWorkspace();
				}
				if (process.env.BAKERY_DELIVERY !== "local") return attempt();
				const first = await attempt(await defaultBranch(root, signal));
				if (!first || !("prepare" in first)) return first;
				return attempt(await defaultBranch(root, signal), first.prepare);
			}, signal);
			if (!next) return complete(ctx, "finished");
			if ("checkpoint" in next) return result(`Checkpoint ${next.checkpoint} published. Continue working.`);
			if ("updates" in next) return result(`Not delivered. Review:\n${next.updates.join("\n")}`);
			if (!next.rebase) throw new Error(`Target changed; retry ${name}`);
			await assertStoreAvailable(store, id, signal);
			await next.rebase(signal);
			return result(`Rebased onto the local default branch. Revalidate the rebased work and call ${name} again.${next.confirm}`);
		},
	});
}
