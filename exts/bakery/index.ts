import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatQuestion, parseHeader } from "../../bakery/protocol.ts";
import { thoroughReview, workerInstructions } from "../../bakery/prompt.ts";
import { defaultBranch } from "../../bakery/policy.ts";
import { assigned, deliveryMode, dependencyBlock, pausedBy, schedule } from "../../bakery/model.ts";
import { assertWorkerPolicy, workerTools } from "../auto-approve/worker.ts";
import type { CompactTask } from "../background-tasks/widget.ts";
import { associatedItem, ASSOCIATION_ENTRY } from "../backlog/association.ts";
import { clearReopenedGuidance, restoreResponsibility } from "../backlog/operations.ts";
import { expandHome } from "../backlog/repo.ts";
import { assertAvailable, backlogDir, BacklogStore, type StoreSnapshot, timestamp } from "../backlog/store.ts";
import { acknowledge, briefing, descriptionKey, mutateTask, workerId } from "../backlog/task.ts";
import { autonomous } from "../backlog/pr-policy.ts";
import { describePRs, dueHold, ownedPR } from "../backlog/supervision.ts";
import { assertStoreAvailable } from "./availability.ts";
import { changeFeedback, maintain, maintenanceSchema, requestSchema, startWait } from "./supervision.ts";
import { ask, messageOwner, pending, reopenHandoff, sendMessage, suspend } from "../backlog/threads.ts";
import { runPaused, schedulerActivity } from "../shared/bakery-groups.ts";
import { registerMessage, type Steer } from "../shared/message.ts";
import { SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";
import { repository } from "../worktrees/git.ts";
import { guardSessions } from "../worktrees/guard.ts";
import { deliverySchema, deliver } from "./delivery.ts";
import { withRepoLock } from "./local.ts";
import { supervisor } from "./start.ts";

type Outcome = "suspended" | "finished";
function notify(ctx: ExtensionContext, type: Outcome | "failure" | "ready" | "waiting", reason?: string) {
	ctx.ui.notify(`bakery:${JSON.stringify({ type, reason })}`, "info");
}

function result(text: string, terminal = false, receipt?: string) {
	return { content: [{ type: "text" as const, text }], details: { terminal, receipt }, terminate: terminal };
}

const action = { executionMode: "sequential", exposure: "model-only" } as const;
const nonblank = Type.String({ pattern: "\\S" });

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
	let thorough = false;
	let ready = false;
	let stopped = false;
	let outstanding: (() => boolean) | undefined;
	let steer: Steer | undefined;
	const unsubscribeSteer = pi.events.on("subagents:steer", handler => { steer = handler as Steer; });
	const unsubscribe = pi.events.on("subagents:work-probe", probe => { outstanding = probe as () => boolean; });
	let lastSnapshot = JSON.stringify({ type: "background_tasks", tasks: [] });
	const unsubscribeTasks = pi.events.on("background-tasks:snapshot", event => {
		const { ctx, tasks } = event as { ctx: ExtensionContext; tasks: CompactTask[] };
		const snapshot = JSON.stringify({ type: "background_tasks", tasks });
		if (stopped || snapshot === lastSnapshot) return;
		lastSnapshot = snapshot;
		ctx.ui.notify(`bakery:${snapshot}`, "info");
	});
	pi.on("session_shutdown", () => { unsubscribe(); unsubscribeSteer(); unsubscribeTasks(); });

	const check = (snapshot: StoreSnapshot, signal?: AbortSignal, allowPaused = false) => {
		signal?.throwIfAborted();
		assertAvailable(snapshot, id);
		const item = snapshot.items.get(id)?.item;
		if (stopped || !item || !assigned(item) || realpathSync(expandHome(item.repos[0])) !== root ||
			!sessionId || item.bakery?.sessions?.at(-1) !== sessionId) throw new Error("Bakery assignment or session changed");
		if (!allowPaused && (runPaused() || pausedBy(snapshot, item))) throw new Error("Bakery paused; record progress and end the turn");
		if (item.bakery.wait) throw new Error(item.bakery.wait.reason);
		return item;
	};

	async function checkWorkspace() {
		const info = await repository(physical);
		const tree = info.trees.find(tree => tree.path === physical);
		if (info.root !== root || !token || tree?.managed?.token !== token || tree.managed.name !== `#${id}`) {
			throw new Error("Bakery workspace changed");
		}
	}

	function setTools(isRoot: boolean) {
		const tools = workerTools(false).filter(name => isRoot || name !== "ask");
		pi.setActiveTools(tools);
		const active = pi.getActiveTools();
		const missing = tools.filter(name => !active.includes(name));
		if (missing.length) throw new Error(`Missing Bakery tools: ${missing.join(", ")}`);
	}

	pi.on("session_start", async (_, ctx) => {
		try {
			const manager = ctx.sessionManager;
			if (!root || ctx.mode !== "rpc" || manager.getSessionId() !== sessionId || !manager.getSessionFile() ||
				manager.getSessionFile() !== process.env.BAKERY_SESSION_FILE || ctx.cwd !== join(root, ".worktrees/backlog", id) ||
				manager.getHeader()?.cwd !== ctx.cwd || realpathSync(ctx.cwd) !== physical) throw new Error("Unexpected Bakery session");
			await withRepoLock(root, checkWorkspace);
			assertWorkerPolicy(pi);
			const parent = await store.withLock(async locked => {
				const snapshot = await locked.load();
				const item = check(snapshot, undefined, true);
				thorough = item.rigor === "thorough";
				return supervisor(snapshot, item);
			});
			setTools(!parent);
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
	pi.on("before_agent_start", event => {
		event.systemPromptOptions.sections.bakery_worker = workerInstructions(process.env.BAKERY_DELIVERY === "pr");
		if (thorough) event.systemPromptOptions.sections.bakery_review = thoroughReview;
	});
	pi.on("tool_call", async (_event, ctx) => {
		if (!ready || stopped) return { block: true, reason: "Bakery worker inactive", terminate: true };
		try {
			await assertStoreAvailable(store, id, ctx.signal);
		} catch (error) {
			return { block: true, reason: `Bakery work unavailable: ${error instanceof Error ? error.message : String(error)}`, terminate: true };
		}
	});

	function complete(ctx: ExtensionContext, outcome: Outcome, reminder = "") {
		stopped = true;
		notify(ctx, outcome);
		return result(outcome + reminder, true);
	}

	registerMessage(pi, (ctx, to, text) => {
		if (!steer) throw new Error("Subagent steering unavailable");
		return steer(ctx, to, text);
	}, async ({ to, text, thread, needsReply }, signal) => {
		const sent = await mutateTask(store, snapshot => {
			const sender = check(snapshot, signal);
			assertAvailable(snapshot, to);
			if (snapshot.items.get(to)?.item.status === "done" && process.env.BAKERY_DELIVERY === "pr" && deliveryMode(snapshot, sender) === "pr") return to;
			return messageOwner(snapshot, id, to);
		}, (owner, snapshot) => {
			if (owner.status === "done") {
				reopenHandoff(snapshot, id, owner);
				clearReopenedGuidance(owner, timestamp(), sessionId);
			}
			return sendMessage(snapshot, id, to, text, thread, needsReply);
		}, restoreResponsibility);
		return `Message recorded in thread ${sent.id}. Continue independent work.`;
	});

	pi.on("message_end", async ({ message }) => {
		if (stopped) return;
		if (message.role === "toolResult") {
			if (message.isError || !["checkpoint", "deliver", "finish", "suspend"].includes(message.toolName)) return;
		} else if (!ready || message.role !== "user") return;
		const header = message.role === "user" ? parseHeader(id, message.content) : undefined;
		const receipt = message.role === "user" ? header?.receipt : (message.details as { receipt?: string } | undefined)?.receipt;
		const scope = message.role === "user" ? (header?.kind === "steer" ? "steer" : "full")
			: message.toolName === "suspend" ? "full" : "updates";
		await mutateTask(store, id, (item, snapshot) => {
			assertAvailable(snapshot, id);
			if (!assigned(item) || item.bakery?.wait || item.bakery?.sessions?.at(-1) !== sessionId) return;
			if (message.role === "user") {
				const isRoot = !supervisor(snapshot, item);
				if (pi.getActiveTools().includes("ask") !== isRoot) setTools(isRoot);
			}
			acknowledge(item, snapshot, receipt, scope);
		});
	});
	pi.on("agent_settled", (event, ctx) => {
		if (!stopped && !event.aborted && outstanding?.()) notify(ctx, "waiting");
	});
	pi.registerTool({
		...action, name: "ask", label: "Ask",
		description: "Ask via Inbox with context and a recommendation. Use guidance_change for evaluator policy and thread for follow-ups. Asking does not suspend or grant permission.",
		parameters: Type.Object({
			question: nonblank, context: nonblank, recommendation: nonblank,
			kind: Type.Optional(Type.Enum(["question", "guidance_change"])), thread: Type.Optional(Type.String()),
		}),
		async execute(_, { question, context, recommendation, kind, thread }, signal) {
			const text = formatQuestion(question, context, recommendation);
			const asked = await mutateTask(store, id, (item, snapshot) => {
				check(snapshot, signal);
				const parent = supervisor(snapshot, item);
				if (parent) throw new Error(`Only workers without a supervisor can ask. Message ${parent.id} with needsReply instead.`);
				return ask(item, text, kind ?? "question", thread);
			});
			return result(`Question recorded in thread ${asked.id}. Continue independent work.`);
		},
	});

	function checkPR(snapshot: StoreSnapshot, signal: AbortSignal | undefined, url: string) {
		const item = check(snapshot, signal);
		if (process.env.BAKERY_DELIVERY !== "pr" || deliveryMode(snapshot, item) !== "pr" || item.bakery?.landing) {
			throw new Error("PR delivery authority required");
		}
		return ownedPR(item, url);
	}

	pi.registerTool({
		...action, name: "request_feedback_authorization", label: "Request feedback authorization",
		description: "Supervised only: request authorization for exact human feedback on an owned PR. Supply comment/review links, authors, versions and applicable thread IDs. Continue independent work.",
		parameters: requestSchema,
		async execute(_, { pr, feedback }, signal) {
			return mutateTask(store, id, (item, snapshot) => {
				const owned = checkPR(snapshot, signal, pr);
				if (autonomous(item)) throw new Error("Autonomous PRs do not use feedback grants");
				changeFeedback(owned, feedback);
				return result(describePRs(item));
			});
		},
	});
	pi.registerTool({
		...action, name: "maintain_pr", label: "Maintain PR",
		description: "Set, recheck or clear a merge hold (promptly dequeue if held). Retire exact feedback or invalidate ready/merge grants (supervised only), record a stack prerequisite (cannot confer autonomous authority), or start (true) or retire (false) a bottom PR's two-hour stack CI wait. Does not suspend.",
		parameters: maintenanceSchema,
		async execute(_, input, signal) {
			return mutateTask(store, id, (item, snapshot) => {
				const owned = checkPR(snapshot, signal, input.pr);
				if (autonomous(item) && (input.retire || input.invalidate)) throw new Error("Autonomous PRs do not use grants");
				maintain(owned, snapshot, input);
				return result(describePRs(item));
			});
		},
	});

	function canStop(ctx: ExtensionContext) {
		if (outstanding?.() || ctx.hasPendingMessages()) throw new Error("Process queued messages first. If only background work remains, end the turn to await its result.");
		const entry = ctx.sessionManager.getBranch().reverse().find(e => e.type === "message" && e.message.role === "assistant");
		if (entry?.type === "message" && entry.message.role === "assistant" && entry.message.content.filter(c => c.type === "toolCall").length > 1) {
			throw new Error("Call suspend, checkpoint, deliver or finish alone");
		}
	}

	pi.registerTool({
		...action, name: "suspend", label: "Suspend",
		description: "Call alone when no independent authorized work remains. Give a reason. Requires an outstanding outbound needsReply, Inbox decision, unfinished child (including review), owned PR or unmet prerequisite. Informational sends and replies you owe cannot wake you.",
		parameters: Type.Object({ reason: nonblank, stackCiWait: Type.Optional(Type.String({ description: "Owned bottom PR URL deferred for CI above it; preserves the first deadline." })) }, { additionalProperties: false }),
		async execute(_, { reason, stackCiWait }, signal, _update, ctx) {
			let reminder = "";
			const updates = await mutateTask(store, id, (item, snapshot) => {
				check(snapshot, signal);
				canStop(ctx);
				const owed = pending(snapshot).filter(q => q.recipient === id).map(q => `${q.origin} (thread ${q.thread.id})`);
				if (owed.length) reminder = `\nYou still owe replies to ${owed.join(", ")}.`;
				const bottom = stackCiWait === undefined ? undefined : checkPR(snapshot, signal, stackCiWait);
				if (bottom) startWait(bottom);
				const unseen = briefing(item, snapshot);
				if (unseen.receipt) return unseen;
				if (bottom?.deadline !== undefined && bottom.deadline <= Date.now()) throw new Error("Stack CI wait expired; reassess before suspending");
				const due = item.bakery?.supervision?.find(pr => dueHold(pr, Date.now()));
				if (due) throw new Error(`Merge hold verification due for ${due.url}; record the attempt with maintain_pr before suspending`);
				suspend(snapshot, id, reason);
				const { active, failed } = schedulerActivity(store);
				// A worker shutting down after suspend is not a live escape.
				const running = active.filter(key => !snapshot.items.get(key)?.item.bakery?.wait);
				const { deadlocks } = schedule(snapshot, new Map(failed.map(key => [key, "failed"])), running);
				const cycle = deadlocks.find(group => group.reached.has(id));
				if (cycle) throw new Error(cycle.reason);
			}).catch(error => {
				if (reminder && error instanceof Error) error.message += reminder;
				throw error;
			});
			return updates ? result(`Not suspended.${reminder}\nContinue with:\n${updates.text}`, false, updates.receipt) : complete(ctx, "suspended", reminder);
		},
	});
	function deliveryInstructions(name: "checkpoint" | "deliver" | "finish") {
		switch (process.env.BAKERY_DELIVERY) {
			case "local": return " Bakery rebases and lands locally. Never edit the primary checkout. For an interrupted rebase inspect git status, resolve clear conflicts and continue here. Escalate unclear intent. Revalidate before retrying.";
			case "branch": return " Deliver the committed branch to your same-home supervisor, not the default branch.";
			case "pr": return " Supply pullRequests for publication. For finish verify every owned PR merged on GitHub and provide merged URLs and evidence.";
			case "findings": return name !== "checkpoint" ? " For [non-code], supply findings and evidence instead of a commit. Omit integrated." : " Unavailable for [non-code] tasks.";
			default: return "";
		}
	}

	for (const name of ["checkpoint", "deliver", "finish"] as const) pi.registerTool({
		...action, name, label: name[0].toUpperCase() + name.slice(1),
		description: (name === "finish"
			? "Call alone when responsibility is complete. Implicitly delivers if needed. Requires children done or explicitly dropped, verified merges and no pending replies."
			: name === "deliver" ? "Call alone to publish complete implementation and enter review. Requires children delivered, done or dropped and no pending replies. Continue, suspend or finish explicitly."
			: "Call alone for a validated, independently useful commit. Continue on this branch. Coordinate with your parent before rebasing onto its work.") +
			" Bakery includes the summary in automatic parent notifications; no separate message needed." + deliveryInstructions(name),
		parameters: deliverySchema,
		async execute(_, input, signal, _update, ctx) {
			const cwd = realpathSync(ctx.cwd);
			const attempt = (target?: string, prepared?: string) => mutateTask(store, id, async (item, snapshot) => {
				check(snapshot, signal);
				canStop(ctx);
				const dependency = dependencyBlock(snapshot, item);
				if (dependency) throw new Error(dependency);
				if (item.bakery?.reviewed !== descriptionKey(item)) throw new Error(`Read backlog item ${id} and reconcile the latest external description update before delivery`);
				const unseen = briefing(item, snapshot, "updates");
				if (unseen.receipt) return { updates: unseen };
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
			if ("delivered" in next) return result("Delivered in review. Continue independent work, suspend or finish.");
			if ("checkpoint" in next) return result(`Checkpoint ${next.checkpoint} published. Continue working.`);
			if ("updates" in next) return result(`Not delivered. Review:\n${next.updates.text}`, false, next.updates.receipt);
			if (!next.rebase) throw new Error(`Target changed; retry ${name}`);
			await assertStoreAvailable(store, id, signal);
			await next.rebase(signal);
			return result(`Rebased onto the local default branch. Revalidate the rebased work and call ${name} again.${next.confirm}`);
		},
	});
}
