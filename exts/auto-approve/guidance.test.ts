import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initTheme, type ExtensionUIContext, type Theme, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type TUI } from "@earendil-works/pi-tui";
import { SubagentManager } from "../background-tasks/subagents/manager.ts";
import { ASSOCIATION_ENTRY } from "../backlog/association.ts";
import { BacklogStore, type BacklogItem, formatItem } from "../backlog/store.ts";
import { assertWorkerPolicy } from "./worker.ts";
import { exactCallSignature } from "./rules.ts";
import { registerAutoApprove } from "./index.ts";
import type { GuidanceGrants } from "../sandbox/guidance.ts";
import { requestApprovalDialog, requestGuidance, guidanceFailure, decodeGuidanceResponse, GuidanceError, parseGuidanceRequest } from "../shared/approval-guidance.ts";
import { SUBAGENT_TOKEN_ENV } from "../shared/subagent-protocol.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else { failures++; console.error(`FAIL  ${name}`); }
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const verdict = (decision: "allow" | "review") => ({
	stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ decision, reason: "test policy" }) }],
});
type Entry = { type: string; id?: string; customType?: string; data?: any };

function harness(entries: Entry[] = [], parent?: { pi: any; ctx: any }, token = "child") {
	const handlers = new Map<string, any>();
	const events = new Map<string, any>();
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const prompts: string[] = [];
	const statuses: string[] = [];
	const notices: string[] = [];
	const selections: string[] = [];
	const editors: string[] = [];
	let branch = entries;
	let enabled = false;
	let generation = 0;
	let grants: GuidanceGrants | undefined;
	let onEnable: ((ctx: any) => Promise<void>) | undefined;
	const sandbox = {
		get enabled() { return enabled; },
		get generationId() { return String(generation); },
		registerCommand(callback: NonNullable<typeof onEnable>) { onEnable = callback; },
		start(_ctx: unknown, _auto: GuidanceGrants, restored?: GuidanceGrants) { this.setGrants(restored); },
		stop() { generation++; },
		setGrants(value?: GuidanceGrants) { grants = value; generation++; },
	};
	const controls = {
		stopped: false,
		choice: "Approve once + edit session guidance…" as string | undefined,
		preset: "pr-review" as string | undefined,
		confirm: true,
		sandboxChoice: async (_title: string, options: string[]) => options[0],
		infer: async (_text: string, _signal: AbortSignal): Promise<GuidanceGrants> => ({ readRoots: [], writeRoots: [] }),
		options: [] as string[],
		editor: async (_prefill: string): Promise<string | undefined> => "Allow Linear updates in project X",
		evaluate: async (prompt: string) => verdict(prompt.includes("Session guidance (trusted user authorization)") ? "allow" : "review"),
	};
	const pi = {
		events: {
			on: (name: string, fn: any) => events.set(name, fn),
			emit: (name: string, value: any) => events.get(name)?.(value),
		},
		on: (name: string, fn: any) => handlers.set(name, fn),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerFlag() {}, registerShortcut() {}, getFlag() {},
		getAllTools: () => [{ name: "linear_update" }],
		appendEntry: (customType: string, data: unknown) => {
			const entry = { type: "custom", id: String(entries.length), customType, data };
			entries.push(entry);
			if (branch !== entries) branch.push(entry);
		},
	};
	const ctx = {
		cwd: "/workspace", hasUI: true, signal: undefined as AbortSignal | undefined,
		shutdown: () => { controls.stopped = true; },
		sessionManager: {
			getSessionId: () => "guidance-test",
			getEntries: () => entries,
			getBranch: () => branch,
			getLeafId: () => branch.at(-1)?.id ?? null,
		},
		modelRegistry: {
			getAvailable: () => [{ provider: "test", id: "small" }], hasConfiguredAuth: () => true,
			streamSimple: (_model: unknown, request: { systemPrompt: string }) => {
				prompts.push(request.systemPrompt);
				return { result: () => controls.evaluate(request.systemPrompt) };
			},
		},
		ui: {
			theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
			setStatus: (_key: string, text: string) => statuses.push(text), setWidget() {},
			notify: (text: string) => notices.push(text),
			select: async (title: string, options: string[]) => {
				selections.push(title);
				controls.options = options;
				if (title.startsWith("Infer sandbox grants") || title.startsWith("Review sandbox guidance grants")) {
					return controls.sandboxChoice(title, options);
				}
				return title.includes("Load guidance preset") ? controls.preset : controls.choice;
			},
			confirm: async () => controls.confirm,
			editor: async (title: string, prefill: string) => { editors.push(title); return controls.editor(prefill); },
			input: async (title: string, request: string): Promise<string | undefined> => {
				if (!parent || title !== `[[pi-subagent-guidance:${token}]]`) return undefined;
				try { return JSON.stringify({ ok: true, guidance: await requestGuidance(parent.pi as any, parent.ctx as any, JSON.parse(request)) }); }
				catch (error) { return JSON.stringify(guidanceFailure(error)); }
			},
		},
	};
	const previousToken = process.env[SUBAGENT_TOKEN_ENV];
	if (parent) process.env[SUBAGENT_TOKEN_ENV] = token;
	else delete process.env[SUBAGENT_TOKEN_ENV];
	try { registerAutoApprove(pi as any, sandbox, (_ctx, text, signal) => controls.infer(text, signal)); }
	finally {
		if (previousToken === undefined) delete process.env[SUBAGENT_TOKEN_ENV];
		else process.env[SUBAGENT_TOKEN_ENV] = previousToken;
	}
	return {
		pi, ctx, entries, controls, prompts, notices, statuses, selections, editors, tools, commands,
		start: () => handlers.get("session_start")({}, ctx),
		tree: (path: Entry[]) => { branch = [...path]; handlers.get("session_tree")({}, ctx); },
		toggle: async (value: boolean) => { enabled = value; generation++; if (value) await onEnable?.(ctx); },
		grants: () => grants,
		gate: (id: string, toolName = "linear_update", input = { id } as Record<string, unknown>) =>
			handlers.get("tool_call")({ toolName, input }, ctx),
		command: (args: string) => commands.get("auto").handler(args, ctx),
		backlog: (id: string) => commands.get("backlog-guidance").handler(id, ctx),
		complete: (prefix: string) => commands.get("auto").getArgumentCompletions(prefix),
		policy: () => requestGuidance(pi as any, ctx as any, { action: "get" }),
		escalate: async (id: string, signal?: AbortSignal) => {
			const rejection = await handlers.get("tool_call")({ toolName: "linear_update", input: { id } }, ctx);
			const requestId = /requestId "([^"]+)"/.exec(rejection.reason)?.[1];
			return tools.get("request_tool_approval").execute("approval", { requestId, justification: "needed" }, signal, undefined, ctx);
		},
	};
}

class OtherExtensionGuidanceError extends Error {
	constructor(readonly code: "GUIDANCE_UNAVAILABLE" | "GUIDANCE_REVISION_CONFLICT" | "REQUEST_CANCELLED", message: string) { super(message); }
}
for (const code of ["GUIDANCE_UNAVAILABLE", "GUIDANCE_REVISION_CONFLICT", "REQUEST_CANCELLED"] as const) {
	try {
		decodeGuidanceResponse(JSON.stringify(guidanceFailure(new OtherExtensionGuidanceError(code, `specific ${code}`))));
		check(`${code} crosses extension class boundaries`, false);
	} catch (error) {
		check(`${code} crosses extension class boundaries`, error instanceof GuidanceError && error.code === code && error.message === `specific ${code}`);
	}
}
for (const response of ['{"text":"legacy","revision":0}', "not json"]) {
	try { decodeGuidanceResponse(response); check("invalid protocol response fails closed", false); }
	catch (error) { check("invalid protocol response fails closed", error instanceof GuidanceError && error.code === "PROTOCOL_MISMATCH" && error.message.includes("/reload")); }
}

const temp = mkdtempSync(join(tmpdir(), "pi-guidance-test-"));
const previousDir = process.env.PI_CODING_AGENT_DIR;
const previousBacklog = process.env.PI_BACKLOG_DIR;
try {
	process.env.PI_BACKLOG_DIR = join(temp, "backlog");
	mkdirSync(process.env.PI_BACKLOG_DIR);
	process.env.PI_CODING_AGENT_DIR = temp;
	mkdirSync(join(temp, "extensions"));
	writeFileSync(join(temp, "extensions/small-model.json"), JSON.stringify({ provider: "test", model: "small" }));
	writeFileSync(join(temp, "extensions/auto-approve.json"), JSON.stringify({
		defaultMode: "auto", deny: [{ tool: "bash", pattern: "blocked-push" }, { tool: "finish" }, { tool: "forbidden" }, { tool: "read", pattern: "literal\\[logs\\]" }],
		context: [{ tool: "linear_update", instructions: "External writes require review" }],
	}));

	const sandboxed = harness();
	const literal = join(realpathSync(temp), "literal[logs]");
	const alias = join(temp, "alias");
	mkdirSync(literal);
	symlinkSync(literal, alias);
	await sandboxed.start();
	let inferences = 0;
	sandboxed.controls.infer = async () => { inferences++; return { readRoots: [alias], writeRoots: [] }; };
	await sandboxed.command("guidance");
	check("disabled guidance never infers grants", inferences === 0 && sandboxed.grants() === undefined);
	await sandboxed.toggle(true);
	const firstGrant = sandboxed.entries.at(-1)!;
	check("enabling discloses provider visibility and confirms literal canonical paths",
		inferences === 1 && sandboxed.selections.some((title) => title.includes("private directory names")) &&
		sandboxed.selections.at(-1)!.includes(`Add: read ${JSON.stringify(literal)}`) &&
		sandboxed.grants()?.readRoots[0] === literal && !("grants" in await sandboxed.policy()));
	check("a confirmed sandbox grant cannot override a matching approval deny",
		(await sandboxed.gate("denied-grant", "read", { path: literal }))?.reason.includes("deny list") === true);
	await sandboxed.toggle(false);
	await sandboxed.toggle(true);
	check("toggling preserves confirmed grants without inference", inferences === 1 && sandboxed.grants()?.readRoots[0] === literal);
	await sandboxed.command("guidance save sandbox-test");
	const saved = join(temp, "extensions/auto-approve-guidance/sandbox-test.json");
	check("grant presets are versioned and private", JSON.parse(readFileSync(saved, "utf8")).grants.readRoots[0] === literal &&
		(statSync(saved).mode & 0o777) === 0o600);

	const parent = "abc123", item = "def456";
	for (const id of [parent, item]) writeFileSync(join(process.env.PI_BACKLOG_DIR, `${id}.md`), formatItem({
		id, title: id, status: "open", created: "now", updated: "now", repos: [temp], body: "untrusted plan",
		parent: id === item ? parent : undefined,
	}));
	const associated = harness([{ type: "custom", customType: ASSOCIATION_ENTRY, data: { id: item, sessionId: "guidance-test" } }]);
	const editor = harness();
	await associated.start();
	await editor.start();
	await editor.toggle(true);
	editor.controls.choice = "Load preset";
	editor.controls.preset = "sandbox-test";
	editor.controls.editor = async prefill => `${prefill} (ancestor)`;
	await editor.backlog(parent);
	editor.controls.choice = "Edit local guidance";
	editor.controls.editor = async () => "local policy";
	await editor.backlog(item);
	check("backlog presets expose inherited sources without applying sandbox grants", editor.selections.at(-1)!.includes(`#${parent}: Allow Linear updates in project X (ancestor)`) && !editor.grants());
	async function checkScope(origin: "interactive" | "bakery") {
		const other = origin === "interactive" ? "bakery" : "interactive";
		const main = harness();
		for (const agent of [main, harness([], main)]) {
			agent.ctx.hasUI = false;
			await agent.start();
			agent.controls.evaluate = async () => verdict("allow");
			const label = `${origin} ${agent === main ? "parent" : "child"}`;
			const run = (command: string) => agent.gate("", "bash", { command });
			check(`${label} applies matching and shared allows`, !await run(`echo ok && permit-${origin}`) && !await run("permit-all") && !agent.prompts.length);
			check(`${label} denies compound parts before allow`, (await run(`echo ok && forbid-${origin}`))?.reason.includes("deny list") &&
				(await run("forbid-all"))?.reason.includes("deny list") && !agent.prompts.length);
			await run(`echo ok && permit-${other}`);
			await run(`echo ok && forbid-${other}`);
			check(`${label} evaluates excluded allows and denies with ordered context`, agent.prompts.length === 2 && agent.prompts.every(prompt =>
				prompt.includes("shared-first") && prompt.indexOf("shared-first") < prompt.indexOf(`only-${origin}`) && !prompt.includes(`only-${other}`)));
		}
	}
	const configPath = join(temp, "extensions/auto-approve.json");
	const original = readFileSync(configPath);
	const scopes = ["interactive", "bakery"];
	writeFileSync(configPath, JSON.stringify({
		defaultMode: "auto",
		allow: [
			{ tool: "bash", pattern: "^permit-all$" },
			...scopes.map(scope => ({ tool: "bash", scope, pattern: `^echo ok && (permit|forbid)-${scope}$`, allowShellOperators: true })),
		],
		deny: [{ tool: "bash", pattern: "^forbid-all$" }, ...scopes.map(scope => ({ tool: "bash", scope, pattern: `^forbid-${scope}$` }))],
		context: [
			{ tool: "bash", pattern: ".", instructions: "shared-first" },
			...scopes.map(scope => ({ tool: "bash", scope, pattern: "^(permit|forbid)-", instructions: `only-${scope}` })),
		],
	}));
	await checkScope("interactive");
	process.env.BAKERY_DELIVERY = "branch";
	process.env.BAKERY_ID = item;
	process.env.BAKERY_MODE = "task";
	try {
		await checkScope("bakery");
		writeFileSync(configPath, original);
		const call = { command: "example" };
		const bakery = harness([
			{ type: "custom", customType: "auto-approve-mode", data: { mode: "yolo" } },
			{ type: "custom", customType: "auto-approve-memo", data: { key: exactCallSignature("bash", call, "/workspace") } },
			{ type: "custom", customType: "auto-approve-guidance", data: { text: "session override", revision: 4, grants: { readRoots: [literal], writeRoots: [] } } },
		]);
		await bakery.start();
		assertWorkerPolicy(bakery.pi as any);
		const child = harness([], bakery);
		await child.start();
		bakery.controls.evaluate = async () => verdict("review");
		const denied = await bakery.gate("", "bash", call);
		check("Bakery rejects without interactive grants or escalation", denied?.block && !/requestId|request_tool_approval/.test(denied.reason) &&
			!bakery.grants() && !bakery.tools.has("request_tool_approval") && !bakery.commands.has("auto") && !bakery.commands.has("backlog-guidance") &&
			bakery.prompts[0]?.includes("local policy") && !bakery.prompts[0]?.includes("session override"));
		check("only worker actions bypass evaluation, not hard denies", !await bakery.gate("", "ask") && !await bakery.gate("", "message") && (await bakery.gate("", "answer"))?.block &&
			(await bakery.gate("", "finish"))?.reason.includes("deny list") && (await bakery.gate("", "cloud_agent"))?.block &&
			(await child.gate("", "ask"))?.block && (await child.gate("", "message"))?.block && (await child.gate("", "backlog", { operations: [{ action: "read" }, { action: "append" }] }))?.block);
		child.controls.evaluate = async () => { throw new Error("offline"); };
		const failed = await child.gate("", "bash", call);
		check("Bakery children inherit guidance and fail closed without escalation", failed?.block && !/requestId|request_tool_approval/.test(failed.reason) &&
			child.prompts[0]?.includes("(ancestor)") && !child.tools.has("request_tool_approval"));
	} finally {
		delete process.env.BAKERY_ID;
		delete process.env.BAKERY_MODE;
		delete process.env.BAKERY_DELIVERY;
	}
	{
		const root = realpathSync(temp), id = "pr1234", supervisor = "pr1235", session = "guidance-test";
		const store = new BacklogStore(process.env.PI_BACKLOG_DIR);
		const task: BacklogItem = { id, title: "Deliver", status: "in_review", parent: supervisor, assignedTo: "bakery",
			created: "now", updated: "now", repos: [root], body: "untrusted plan", guidance: "Never push release branches",
			bakery: { sessions: [session], followUp: true, pullRequests: [{ repository: "org/project", number: 3, url: "https://github.com/org/project/pull/3" }] } };
		const save = (home = literal) => store.commit(new Map([[id, formatItem(home === root
			? { ...task, status: "in_progress", bakery: { sessions: [session] } } : task)], [supervisor, formatItem({
			...task, id: supervisor, parent: undefined, status: "in_progress", repos: [home], guidance: undefined, bakery: undefined,
		})]]), []);
		const policy = (delivery: string) => writeFileSync(join(temp, "bakery.json"), JSON.stringify({ repositories: { [root]: { delivery }, [literal]: { delivery: "local" } } }));
		await save();
		policy("pr");
		const env = { BAKERY_ID: id, BAKERY_MODE: "task", BAKERY_DELIVERY: "pr", BAKERY_ROOT: root, BAKERY_SESSION: session, BAKERY_SESSION_FILE: "worker.jsonl" };
		Object.assign(process.env, env);
		const owner = harness();
		owner.ctx.cwd = join(root, ".worktrees/backlog", id);
		Object.assign(owner.ctx, { mode: "rpc" });
		Object.assign(owner.ctx.sessionManager, { getSessionFile: () => env.BAKERY_SESSION_FILE, getHeader: () => ({ cwd: owner.ctx.cwd }) });
		await owner.start();
		const publish = (agent = owner, command = "git push origin topic") => agent.gate("", "bash", { command });
		const granted = (prompt: string) => prompt.includes("publish new draft PRs");
		check("cross-home follow-up gets scoped publication context and keeps user restrictions", !await publish() && granted(owner.prompts[0]) &&
			["org/project#3", "Never push release branches", "force-with-lease", "Never close PRs", "read-only gh inspection",
				"CI retries", "feedback replies and thread resolution", "protective dequeue", "every affected PR", "gh stack"].every(text => owner.prompts[0].includes(text)) &&
			!owner.prompts[0].includes("untrusted plan") && (await publish(owner, "blocked-push"))?.reason.includes("deny list"));
		const helper = harness([], owner);
		await helper.start();
		await publish(helper);
		check("subagents receive user guidance but not publication authority", helper.prompts[0]?.includes("Never push release branches") &&
			helper.prompts[0].includes("no remote pushes") && !granted(helper.prompts[0]));
		await save(root);
		check("same-home role change invalidates a cached allow", (await publish())?.block && owner.prompts.length === 1);
		await save();
		owner.controls.evaluate = async () => { policy("local"); return verdict("allow"); };
		check("policy revocation during evaluation blocks publication", (await publish(owner, "git push origin other"))?.block && owner.prompts.length === 2);
		policy("pr");
		owner.controls.evaluate = async prompt => {
			if (prompt.includes("org/project#4")) return verdict("review");
			task.bakery!.pullRequests!.push({ repository: "org/project", number: 4, url: "https://github.com/org/project/pull/4" });
			await save();
			return verdict("allow");
		};
		check("ownership changes discard in-flight verdicts", (await publish(owner, "gh pr edit 3 --title Updated"))?.block && owner.prompts.at(-1)?.includes("org/project#4"));
		const foreign = { repository: "org/project", number: 5, url: "https://github.com/org/project/pull/5" };
		await store.commit(new Map([["pr1236", formatItem({ ...task, id: "pr1236", parent: undefined,
			bakery: { pullRequests: [foreign], supervision: [{ url: foreign.url, ready: true, merge: "main" }] },
		})]]), []);
		const [bottom, top] = task.bakery!.pullRequests!;
		task.bakery!.supervision = [{ url: top.url, ready: true }, { url: bottom.url, merge: "main" }];
		await save();
		const grants = (prompt: string, number: number, ready: boolean, mergeTarget: string | null) =>
			prompt.replaceAll('\\"', '"').includes(JSON.stringify({ pr: `org/project#${number}`, ready, mergeTarget }).slice(0, -1));
		const enqueue = () => publish(owner, "gh pr merge 3 --auto --squash");
		owner.controls.evaluate = async prompt => verdict(grants(prompt, 3, false, "main") ? "allow" : "review");
		check("default evaluator excludes foreign grants and matches owned PRs by URL", !await enqueue() &&
			grants(owner.prompts.at(-1)!, 4, true, null) && !owner.prompts.at(-1)!.includes("org/project#5"));
		const cached = owner.prompts.length;
		check("unchanged merge authority permits a cache hit", !await enqueue() && owner.prompts.length === cached);
		delete task.bakery!.supervision[1].merge;
		await save();
		check("merge revocation invalidates cached enqueue", (await enqueue())?.block && owner.prompts.length === cached + 1 &&
			grants(owner.prompts.at(-1)!, 3, false, null));
		owner.controls.evaluate = async prompt => {
			if (!grants(prompt, 4, true, null)) return verdict("review");
			delete task.bakery!.supervision![0].ready;
			await save();
			return verdict("allow");
		};
		check("ready revocation discards in-flight allow", (await publish(owner, "gh pr ready 4"))?.block &&
			grants(owner.prompts.at(-1)!, 4, false, null));
		task.bakery!.branch = "topic";
		task.bakery!.base = "sha";
		task.bakery!.policy = { mode: "autonomous", source: "repository" };
		const state = task.bakery!.supervision[1];
		state.binding = { target: "main" };
		await save();
		owner.controls.evaluate = async prompt => verdict(grants(prompt, 3, true, "main") ? "allow" : "review");
		check("standing authority applies only to bound, owned PRs", !await enqueue() &&
			grants(owner.prompts.at(-1)!, 4, false, null) && !owner.prompts.at(-1)!.includes("org/project#5"));
		state.mergeHold = { reason: "untrusted release details", since: 1, nextCheck: 600001 };
		await save();
		check("worker hold invalidates cached enqueue without exposing free text", (await enqueue())?.block &&
			grants(owner.prompts.at(-1)!, 3, true, null) && !owner.prompts.at(-1)!.includes(state.mergeHold.reason) &&
			owner.prompts.at(-1)!.includes("Stop a stack prefix before any held PR"));
		delete state.mergeHold;
		state.observed = { generation: "1", head: "sha", headRef: "topic", state: "OPEN", draft: false, target: "release" };
		await save();
		check("unexpected retarget invalidates cached autonomous enqueue", (await enqueue())?.block &&
			grants(owner.prompts.at(-1)!, 3, true, null) && owner.prompts.at(-1)!.includes("unexpected"));
		task.bakery!.sessions!.push("replacement");
		await save();
		const attempts = owner.prompts.length;
		check("superseded worker is blocked before evaluation", (await publish())?.block && owner.prompts.length === attempts);
		for (const key of Object.keys(env)) delete process.env[key];
	}
	associated.controls.editor = async () => "session only";
	await associated.command("guidance");
	const worker = harness([], associated);
	await worker.start();
	const permits = async (prompt: string) => verdict(prompt.includes("(ancestor)") ? "allow" : "review");
	worker.controls.evaluate = permits;
	await worker.gate("cached");
	const prompt = worker.prompts.at(-1)!;
	check("child evaluators combine ancestor, local and session text without copying it into editable policy",
		prompt.includes("later guidance takes precedence") && /1\. .*\(ancestor\)[\s\S]*2\. local policy[\s\S]*3\. session only/.test(prompt) &&
		![parent, item, "untrusted plan"].some(value => prompt.includes(value)) && (await associated.policy()).text === "session only");
	associated.controls.evaluate = async text => {
		if (text.includes("(ancestor)")) {
			editor.controls.editor = async () => "";
			await editor.backlog(parent);
		}
		return permits(text);
	};
	check("ancestor revocation discards in-flight and cached child allows across sessions",
		(await associated.gate("pending"))?.block && (await worker.gate("cached"))?.block && associated.prompts.length === 2 && worker.prompts.length === 2);

	sandboxed.controls.infer = async () => { inferences++; throw new Error("inference failed"); };
	await sandboxed.command("guidance");
	check("failed inference warns and revokes grants without discarding guidance",
		sandboxed.grants() === undefined && !!(await sandboxed.policy()).text && sandboxed.notices.at(-1)?.includes("without guidance grants") === true);
	const branchWithoutGrants = [...sandboxed.entries];

	initTheme("dark");
	const interactive = harness([firstGrant]);
	await interactive.start();
	await interactive.toggle(true);
	let inferenceAborted = false;
	interactive.controls.infer = async (_text, signal) => new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => { inferenceAborted = true; reject(signal.reason); });
	});
	const custom: ExtensionUIContext["custom"] = async factory => {
		const { promise, resolve } = deferred<any>();
		const view = await factory({ requestRender() {} } as TUI, interactive.ctx.ui.theme as Theme, getKeybindings() as KeybindingsManager, resolve);
		try {
			const screen = view.render(60).join("\n");
			check("inference replaces the editor with a spinner and cancel hint", /⠋.*Inferring sandbox permissions/.test(screen) && screen.includes("cancel"));
			view.handleInput?.("\x1b");
			return await promise;
		} finally { view.dispose?.(); }
	};
	Object.assign(interactive.ctx, { mode: "tui" });
	Object.assign(interactive.ctx.ui, { custom });
	await interactive.command("guidance");
	check("Escape aborts inference without changing guidance or grants", inferenceAborted && interactive.entries.length === 1 && interactive.grants()?.readRoots[0] === literal);
	const branchWithGrants = [firstGrant, { type: "compaction", id: "compacted" }];
	sandboxed.tree(branchWithGrants);
	check("full branch restores grants even before the compaction cutoff", sandboxed.grants()?.readRoots[0] === literal);
	const resumedBranch = harness([...sandboxed.entries]);
	resumedBranch.tree(branchWithGrants);
	await resumedBranch.start();
	check("startup restores active-branch grants, not the last record in the file", resumedBranch.grants()?.readRoots[0] === literal);

	const reviewOpened = deferred<void>();
	const reviewDecision = deferred<string>();
	sandboxed.controls.editor = async (prefill) => prefill;
	sandboxed.controls.sandboxChoice = async (title) => {
		if (title.startsWith("Review sandbox guidance grants")) reviewOpened.resolve();
		return reviewDecision.promise;
	};
	const staleChild = harness([], sandboxed);
	staleChild.controls.editor = async (prefill) => prefill;
	await staleChild.start();
	const pendingPreset = staleChild.command("guidance load sandbox-test");
	await reviewOpened.promise;
	sandboxed.tree(branchWithoutGrants);
	sandboxed.tree(branchWithGrants);
	await pendingPreset;
	reviewDecision.resolve("Apply guidance and confirm grants");
	await flush();
	check("late descendant confirmation cannot commit even after switching away and back",
		sandboxed.entries.length === branchWithoutGrants.length && sandboxed.grants()?.readRoots[0] === literal);
	sandboxed.controls.sandboxChoice = async (_title, options) => options[0];
	await sandboxed.command("guidance clear");
	await sandboxed.command("guidance load sandbox-test");
	check("unchanged presets review saved grants without inference", inferences === 2 &&
		sandboxed.selections.at(-1)!.includes(`Add: read ${JSON.stringify(literal)}`) && sandboxed.grants()?.readRoots[0] === literal);
	const forged = { action: "set", text: "forged", expectedRevision: (await sandboxed.policy()).revision, grants: { writeRoots: ["/"] } };
	const rejected = await requestGuidance(sandboxed.pi as any, sandboxed.ctx as any, forged as any).then(() => false, () => true);
	check("child grant payloads fail validation and cannot alter parent grants", !parseGuidanceRequest(JSON.stringify(forged)) && rejected && sandboxed.grants()?.readRoots[0] === literal);
	await sandboxed.toggle(false);
	await sandboxed.command("guidance");
	check("editing while disabled invalidates confirmed grants", sandboxed.grants() === undefined);
	await sandboxed.command("guidance delete sandbox-test");

	const presets = harness();
	await presets.start();
	await presets.command("guidance save empty");
	check("empty guidance cannot become a preset", presets.notices.at(-1)!.includes("empty guidance"));
	await presets.command("guidance");
	await presets.command("guidance save pr-review");
	check("preset completion preserves the subcommand and leaves new names free-form",
		presets.complete("guidance load pr")?.[0].value === "guidance load pr-review" && presets.complete("guidance save pr") === null);
	await presets.command("guidance save");
	check("unnamed save defaults to the last saved preset without a load", presets.notices.at(-1) === "Saved guidance preset pr-review");
	const presetPath = join(temp, "extensions/auto-approve-guidance/pr-review.txt");
	const savedText = readFileSync(presetPath, "utf8");
	check("saving creates private global storage without changing session guidance",
		savedText === (await presets.policy()).text && (await presets.policy()).revision === 1 &&
		(statSync(presetPath).mode & 0o777) === 0o600 && (statSync(join(temp, "extensions/auto-approve-guidance")).mode & 0o777) === 0o700);
	const fresh = harness();
	await fresh.start();
	check("presets are not activated in new sessions", (await fresh.policy()).text === "");
	await fresh.command("guidance save");
	check("unnamed save requires a save or load in the current session", fresh.notices.at(-1) === "Usage: /auto guidance [clear|save <name>|load [name]|delete <name>]");
	fresh.controls.editor = async (prefill) => `${prefill} for this checkout`;
	await fresh.command("guidance load pr-review");
	check("loading reviews a copy and leaves the saved preset unchanged",
		(await fresh.policy()).text === `${savedText} for this checkout` && readFileSync(presetPath, "utf8") === savedText && fresh.editors.at(-1)!.includes("replace session guidance"));
	fresh.controls.confirm = false;
	await fresh.command("guidance save");
	await fresh.command("guidance delete pr-review");
	check("overwriting and deletion require confirmation", readFileSync(presetPath, "utf8") === savedText);
	fresh.controls.editor = async () => undefined;
	await fresh.command("guidance load");
	check("cancelled preset review preserves active guidance", (await fresh.policy()).revision === 1 && fresh.controls.options.includes("pr-review"));
	await fresh.command("guidance load missing");
	await fresh.command("guidance save ../escape");
	check("missing and invalid presets do not change guidance", (await fresh.policy()).revision === 1 && fresh.notices.at(-1)!.includes("Preset names"));
	fresh.controls.confirm = true;
	await fresh.command("guidance save");
	check("unnamed save replaces the last loaded preset after confirmation despite failed or cancelled loads",
		readFileSync(presetPath, "utf8") === `${savedText} for this checkout`);
	await fresh.command("guidance save alternate");
	fresh.controls.confirm = false;
	await fresh.command("guidance save pr-review");
	fresh.controls.confirm = true;
	await fresh.command("guidance save");
	check("a later save supersedes a load and cancelled saves preserve the target", fresh.notices.at(-1) === "Saved guidance preset alternate");
	fresh.controls.editor = async (prefill) => prefill;
	await fresh.command("guidance load pr-review");
	await fresh.command("guidance save");
	check("a later load supersedes a save", fresh.notices.at(-1) === "Saved guidance preset pr-review");
	await fresh.command("guidance delete alternate");
	writeFileSync(presetPath, savedText);
	await fresh.start();
	await fresh.command("guidance save");
	check("session start forgets the save target even with restored guidance", fresh.notices.at(-1)!.startsWith("Usage:"));
	fresh.controls.editor = async (prefill) => prefill;
	fresh.controls.choice = "Approve once + load guidance preset…";
	fresh.controls.evaluate = async () => verdict("review");
	await fresh.escalate("preset-approval");
	check("approval dialogs can load presets and grant only the exact one-shot retry",
		(await fresh.policy()).text === savedText && (await fresh.gate("preset-approval")) === undefined && (await fresh.gate("preset-approval"))?.block === true);
	const tui = harness();
	await tui.start();
	(tui.ctx as any).mode = "tui";
	let customPickers = 0;
	(tui.ctx.ui as any).custom = (factory: any) => new Promise((resolve) => {
		customPickers++;
		const picker = factory({}, tui.ctx.ui.theme, {}, resolve);
		picker.handleInput("prr");
		picker.handleInput("\r");
	});
	tui.controls.editor = async (prefill) => prefill;
	await tui.command("guidance load");
	check("TUI preset loading fuzzy-searches names before reviewing guidance",
		customPickers === 1 && (await tui.policy()).text === savedText && tui.editors.length === 1 && tui.selections.length === 0);
	await tui.command("guidance load pr-review");
	check("a named preset bypasses the picker but still requires review", customPickers === 1 && tui.editors.length === 2);
	tui.controls.choice = "Approve once + load guidance preset…";
	tui.controls.evaluate = async () => verdict("review");
	await tui.escalate("searchable-preset");
	check("approval dialogs also use the searchable preset picker", customPickers === 2 && (await tui.gate("searchable-preset")) === undefined);

	fresh.controls.confirm = true;
	await fresh.command("guidance delete pr-review");
	check("deleting a preset does not revoke the session copy", (await fresh.policy()).text === savedText);
	await fresh.command("guidance load");
	check("an empty preset picker leaves active guidance alone", fresh.notices.at(-1)!.includes("No guidance presets saved") && (await fresh.policy()).revision === 3);

	const root = harness();
	await root.start();
	await root.escalate("first");
	check("approval editing saves session guidance and approves the exact call once",
		(await root.policy()).revision === 1 && (await root.gate("first")) === undefined && root.editors[0].includes("future resumes"));
	await root.gate("next");
	const count = root.prompts.length;
	await root.gate("next");
	check("guidance is separate trusted authorization with explicit precedence",
		root.prompts.at(-1)!.includes("supersedes conflicting safety guidance") && root.prompts.at(-1)!.includes("External writes require review"));
	check("unchanged guidance permits cache reuse and has a visible indicator", root.prompts.length === count && root.statuses.some((text) => text?.includes("session guidance")));
	await root.command('test linear_update {"id":"dry-run"}');
	check("dry-run evaluation receives session guidance", root.prompts.at(-1)!.includes("Allow Linear updates in project X"));

	const resumed = harness(root.entries);
	await resumed.start();
	await resumed.gate("next");
	check("resumption restores both guidance and its matching cache", (await resumed.policy()).revision === 1 && resumed.prompts.length === 0);
	const unrelated = harness();
	await unrelated.start();
	check("unrelated sessions have no guidance", (await unrelated.policy()).text === "");
	unrelated.controls.evaluate = async () => verdict("review");
	await unrelated.escalate("guidance-once");
	check("guidance approval grants one retry without a session-wide memo",
		(await unrelated.policy()).revision === 1 && (await unrelated.gate("guidance-once")) === undefined &&
		(await unrelated.gate("guidance-once"))?.block === true &&
		!unrelated.entries.some((entry) => entry.customType === "auto-approve-memo"));

	const child = harness([], root, "child");
	const sibling = harness([], root, "sibling");
	const nested = harness([], child, "nested");
	await Promise.all([child.start(), sibling.start(), nested.start()]);
	await Promise.all([child.gate("child"), sibling.gate("sibling"), nested.gate("nested")]);
	check("children and descendants consult the main session", [child, sibling, nested].every((agent) => agent.prompts[0].includes("Allow Linear updates in project X")));
	child.controls.editor = async () => "Allow Linear updates in project Y";
	await child.command("guidance");
	await sibling.gate("sibling");
	check("child-originated edits persist only in the main session and reach existing siblings",
		(await root.policy()).text.includes("project Y") && !child.entries.some((entry) => entry.customType === "auto-approve-guidance") && sibling.prompts.at(-1)!.includes("project Y"));
	await root.command("guidance clear");
	check("clearing invalidates previously allowed child cache entries", (await sibling.gate("sibling"))?.block === true);
	const cleared = harness(root.entries);
	await cleared.start();
	check("clearing persists across resumes", (await cleared.policy()).text === "" && (await cleared.policy()).revision === 3);

	await root.command("guidance");
	const pending = deferred<ReturnType<typeof verdict>>();
	root.controls.evaluate = async () => pending.promise;
	const inflight = root.gate("inflight");
	await flush();
	await root.command("guidance clear");
	root.controls.evaluate = async () => verdict("review");
	pending.resolve(verdict("allow"));
	check("revocation discards an in-flight allow and reevaluates", (await inflight)?.block === true && !root.entries.some((entry) =>
		entry.customType === "auto-approve-evaluation" && entry.data.input.id === "inflight" && entry.data.output.decision === "allow"));

	const cancel = harness();
	await cancel.start();
	cancel.controls.editor = async () => undefined;
	await cancel.escalate("cancelled");
	check("cancelling the guidance editor neither saves nor approves", (await cancel.policy()).revision === 0 && (await cancel.gate("cancelled"))?.block === true);

	const pendingEditor = deferred<string | undefined>();
	cancel.controls.editor = async () => pendingEditor.promise;
	const first = cancel.escalate("queued-first");
	await flush();
	const selectionsBefore = cancel.selections.length;
	const second = cancel.escalate("queued-second");
	await flush();
	check("the editor holds the approval queue through the complete interaction", cancel.selections.length === selectionsBefore);
	cancel.controls.choice = "Deny";
	pendingEditor.resolve("Allow Linear updates in project Z");
	await Promise.all([first, second]);
	check("session guidance cannot override an explicit human denial", (await cancel.gate("queued-second"))?.reason.includes("user denied"));

	const late = deferred<string | undefined>();
	cancel.controls.choice = "Approve once + edit session guidance…";
	cancel.controls.editor = async () => late.promise;
	cancel.controls.evaluate = async () => verdict("review");
	const controller = new AbortController();
	const revisionBefore = (await cancel.policy()).revision;
	const aborted = cancel.escalate("aborted", controller.signal);
	await flush();
	controller.abort();
	await aborted;
	late.resolve("Allow everything");
	await flush();
	check("a late editor response cannot save guidance after cancellation", (await cancel.policy()).revision === revisionBefore);

	// A disconnected child cannot fall back to its last known authorization.
	await root.command("guidance");
	await sibling.gate("sibling");
	sibling.ctx.ui.input = async () => undefined;
	check("policy exchange failure blocks even a previously cached allow", (await sibling.gate("sibling"))?.block === true);
	sibling.ctx.ui.input = async () => '{"text":"legacy","revision":0}';
	await sibling.gate("sibling");
	check("invalid guidance protocol stops the child with a diagnostic", sibling.controls.stopped && sibling.notices.some((notice) => notice.startsWith("Subagent protocol failure:") && notice.includes("/reload")));
	check("guidance cannot override hard denies", (await root.gate("forbidden", "forbidden"))?.reason.includes("deny list"));
	check("guidance is stored as ordinary Pi session entries", root.entries.some((entry) => entry.type === "custom" && entry.customType === "auto-approve-guidance"));

	const forwardingRoot = harness();
	const origin = harness([], forwardingRoot);
	await Promise.all([forwardingRoot.start(), origin.start()]);
	origin.ctx.ui.select = (title: string) => requestApprovalDialog(forwardingRoot.pi as any, forwardingRoot.ctx as any, title, ["Approve once", "Deny"]);
	await origin.escalate("forwarded");
	check("the originating child commits a forwarded edit before granting its one-shot retry",
		(await forwardingRoot.policy()).revision === 1 && (await origin.gate("forwarded")) === undefined);
	await forwardingRoot.command("guidance save pr-review");
	forwardingRoot.controls.choice = "Approve once + load guidance preset…";
	forwardingRoot.controls.editor = async (prefill) => `${prefill} via preset`;
	origin.controls.evaluate = async () => verdict("review");
	await origin.escalate("forwarded-preset");
	check("forwarded preset approval commits in the main session and grants a one-shot retry",
		(await forwardingRoot.policy()).text.endsWith("via preset") && (await origin.gate("forwarded-preset")) === undefined);
	forwardingRoot.controls.choice = "Approve once + edit session guidance…";
	const nestedEditorOpened = deferred<void>();
	const nestedEditorAnswer = deferred<string | undefined>();
	forwardingRoot.controls.editor = async () => { nestedEditorOpened.resolve(); return nestedEditorAnswer.promise; };
	origin.controls.evaluate = async () => verdict("review");
	const originAbort = new AbortController();
	const nestedApproval = origin.escalate("nested-cancel", originAbort.signal);
	await nestedEditorOpened.promise;
	originAbort.abort();
	await nestedApproval;
	nestedEditorAnswer.resolve("Allow everything");
	await flush();
	check("a cancelled descendant cannot commit a late editor response while its parents remain running", (await forwardingRoot.policy()).revision === 2);

	const rpcRoot = harness();
	await rpcRoot.start();
	const editorOpened = deferred<void>();
	const editorAnswer = deferred<string | undefined>();
	rpcRoot.controls.editor = async () => { editorOpened.resolve(); return editorAnswer.promise; };
	let policyReads = 0;
	const firstPolicyRead = deferred<void>();
	const manager = new SubagentManager({
		invocation: { command: process.execPath, argsPrefix: [fileURLToPath(new URL("../background-tasks/subagents/fixtures/fake-rpc-child.mjs", import.meta.url))] },
		onGuidanceRequest: (request, ctx) => {
			policyReads++;
			firstPolicyRead.resolve();
			return requestGuidance(rpcRoot.pi as any, ctx, request);
		},
		onApprovalRequest: (ctx, title, choices) => requestApprovalDialog(rpcRoot.pi as any, ctx, title, choices),
	});
	try {
		const running = manager.start([{ task: "guidance dialog", cwd: process.cwd(), systemPrompt: "test" }], process.cwd(), rpcRoot.ctx as any);
		await editorOpened.promise;
		const readTimeout = setTimeout(() => firstPolicyRead.resolve(), 2000);
		await firstPolicyRead.promise;
		clearTimeout(readTimeout);
		check("RPC policy reads bypass an open approval editor in the same child", policyReads === 1);
		editorAnswer.resolve("Allow Linear updates in project RPC");
		const [completed] = await running;
		const result = JSON.parse(completed.output!);
		check("child approval editing uses the main session's editor and returns a one-shot approval",
			result["guidance-approval"] === "Approve once" && (await rpcRoot.policy()).text.includes("project RPC") && rpcRoot.editors.length === 1);
		const followup = await manager.continue(completed.id, "guidance get", () => "auto", rpcRoot.ctx as any);
		check("retained children read current authoritative guidance over RPC", JSON.parse(followup.output!).revision === 1);
		const malformed = await manager.continue(completed.id, "guidance invalid", () => "auto", rpcRoot.ctx as any);
		check("malformed internal requests fail closed without a user dialog", malformed.output === "GUIDANCE_UNAVAILABLE" && rpcRoot.selections.length === 1);
		const beforeCounterfeit = policyReads;
		const counterfeit = await manager.continue(completed.id, "guidance wrong token", () => "auto", rpcRoot.ctx as any);
		check("a different token cannot access the internal policy bridge", counterfeit.output === "cancelled" && policyReads === beforeCounterfeit);
		const cancelledEditorOpened = deferred<void>();
		const cancelledEditorAnswer = deferred<string | undefined>();
		rpcRoot.controls.editor = async () => { cancelledEditorOpened.resolve(); return cancelledEditorAnswer.promise; };
		const cancelledApproval = manager.continue(completed.id, "guidance dialog", () => "auto", rpcRoot.ctx as any);
		await cancelledEditorOpened.promise;
		await manager.cancel(completed.id);
		await cancelledApproval;
		cancelledEditorAnswer.resolve("Allow everything");
		await flush();
		check("cancelling a child prevents its late editor response from changing main-session guidance", (await rpcRoot.policy()).revision === 1);
	} finally {
		await manager.shutdown();
	}
} finally {
	if (previousBacklog === undefined) delete process.env.PI_BACKLOG_DIR;
	else process.env.PI_BACKLOG_DIR = previousBacklog;
	if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousDir;
	rmSync(temp, { recursive: true, force: true });
}
if (failures) process.exit(1);
console.log("\nall checks passed");
