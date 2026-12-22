import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AgentToolResult,
	type BashToolDetails,
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { BACKGROUND_GUIDANCE, STATUS_GUIDANCE } from "../../shared/background-delivery.ts";
import type { SandboxAccess } from "../../sandbox/access.ts";
import type { BashJobs } from "./jobs.ts";
import { bashOutcomeType, commandPreview, jobSummary, renderBashOutcome, safeDisplay } from "./render.ts";
import { createBashOperations } from "./sandbox.ts";

const jobId = Type.String({ description: "Job ID from the Bash receipt (e.g. b1)" });
type BashDetails = BashToolDetails | (BashToolDetails & { jobId: string; command: string; timeout?: number });
const textResult = (text: string, isError = false) => ({
	content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}),
});
const displayResult = (result: AgentToolResult<unknown>) => result.content
	.map((block) => block.type === "text" ? safeDisplay(block.text) : "").join("\n");
const renderText = (result: AgentToolResult<unknown>) => new Text(displayResult(result), 0, 0);

function normalizeShellPath(path: string | undefined): string | undefined {
	if (path === "~") return homedir();
	if (path?.startsWith("~/")) return join(homedir(), path.slice(2));
	return path?.startsWith("file://") ? fileURLToPath(path) : path;
}

export function registerBashTools(pi: ExtensionAPI, getJobs: (ctx: ExtensionContext) => BashJobs, sandbox?: SandboxAccess): void {
	const native = createBashToolDefinition(process.cwd());
	const parameters = Type.Object({
		...native.parameters.properties,
		run_in_background: Type.Optional(Type.Boolean({ default: false, description: "Return immediately and report the outcome later" })),
	});
	pi.registerTool<typeof parameters, BashDetails | undefined>({
		...native,
		defaultActive: false,
		description: `${native.description} Set run_in_background to true for independent long-running work. Returns a job ID immediately. ${BACKGROUND_GUIDANCE}`,
		parameters,
		outputSchema: Type.Union([native.outputSchema!, Type.Object({ job_id: jobId, status: Type.Literal("running") })]),
		async execute(id, input, signal, onUpdate, ctx) {
			const { shellPath, shellCommandPrefix: commandPrefix } = pi.getSettings();
			const settings = { shellPath: normalizeShellPath(shellPath), commandPrefix };
			if (input.run_in_background !== true) {
				const options = sandbox ? { ...settings, operations: createBashOperations(settings, sandbox) } : settings;
				return createBashToolDefinition(ctx.cwd, options).execute(id, input, signal, onUpdate, ctx);
			}
			signal?.throwIfAborted();
			const job = getJobs(ctx).start(input, id, ctx, settings, sandbox);
			return {
				...textResult(`Started background Bash job ${job.id}. ${BACKGROUND_GUIDANCE}`),
				details: { jobId: job.id, command: job.command, timeout: job.timeout },
				structuredContent: { job_id: job.id, status: "running" },
			};
		},
		renderCall(args, theme, context) {
			if (args?.run_in_background !== true) return native.renderCall!(args, theme, context);
			return new Text(theme.fg("toolTitle", `$ ${commandPreview(typeof args.command === "string" ? args.command : "…")} [background]`), 0, 0);
		},
		renderResult(result, options, theme, context) {
			const receipt = result.details && "jobId" in result.details ? result.details : undefined;
			if (!receipt && context.args?.run_in_background !== true) return native.renderResult!(result, options, theme, context);
			const component = new Container();
			if (receipt) {
				let text = theme.fg("muted", `Started ${safeDisplay(receipt.jobId)}`);
				if (options.expanded) {
					const timeout = receipt.timeout === undefined ? "none" : `${receipt.timeout}s`;
					text += `\n$ ${safeDisplay(receipt.command)}\nTimeout: ${timeout}`;
				} else {
					const hint = context.keyHint("app.tools.expand", "to expand command");
					if (hint) text += ` (${hint})`;
				}
				component.addChild(new Text(`\n${text}`, 0, 0));
			} else {
				const text = displayResult(result);
				if (text) component.addChild(new Text(`\n${text}`, 0, 0));
			}
			return component;
		},
	});

	pi.registerTool({
		name: "bash_status",
		label: "Bash status",
		description: `List running and recent background Bash jobs, or inspect one job with up to 40 lines or 4 KiB of recent output. ${STATUS_GUIDANCE}`,
		parameters: Type.Object({ id: Type.Optional(jobId) }),
		annotations: { readOnlyHint: true },
		async execute(_id, { id }, _signal, _onUpdate, ctx) {
			const jobs = getJobs(ctx).status();
			if (id === undefined) {
				const lines = jobs.slice(0, 20).map((job) => `${jobSummary(job)}: ${commandPreview(job.command)}`);
				if (jobs.length > 20) lines.push(`… ${jobs.length - 20} more jobs`);
				return textResult(lines.join("\n") || "No background Bash jobs.");
			}
			const job = jobs.find((entry) => entry.id === id);
			if (!job) return textResult(`No background Bash job ${commandPreview(id)}.`, true);
			const output = truncateTail(job.output, { maxLines: 40, maxBytes: 4096 });
			return textResult(`${jobSummary(job)}: ${commandPreview(job.command)}\n\n${output.truncated ? "[Recent output only]\n" : ""}${output.content || "(no output)"}`);
		},
		renderResult: renderText,
	});

	pi.registerTool({
		name: "bash_cancel",
		label: "Cancel Bash job",
		description: "Cancel a running background Bash job by ID.",
		parameters: Type.Object({ id: jobId }),
		async execute(_id, { id }, _signal, _onUpdate, ctx) {
			const jobs = getJobs(ctx);
			const job = jobs.status().find((entry) => entry.id === id);
			if (!job) return textResult(`No background Bash job ${commandPreview(id)}.`, true);
			if (job.status !== "running") return textResult(`${jobSummary(job)}; not running.`);
			await jobs.cancel(id);
			const final = jobs.status().find((entry) => entry.id === id);
			return textResult(final ? jobSummary(final) : `Background Bash job ${job.id} stopped.`);
		},
		renderResult: renderText,
	});

	pi.registerMessageRenderer(bashOutcomeType, renderBashOutcome);
}
