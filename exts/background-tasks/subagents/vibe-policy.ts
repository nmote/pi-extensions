import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, getDocsPath, getExamplesPath, getPackageDir, getReadmePath, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../auto-approve/config.ts";
import { evaluateSafety } from "../../auto-approve/evaluator.ts";
import { evaluateSafetyHybrid } from "../../auto-approve/hybrid-evaluator.ts";
import { realPathOf } from "../../auto-approve/realpath.ts";
import { buildMatchInput, evaluatorInstructions, matchesAny, matchesAnyDeny, matchingInstructions } from "../../auto-approve/rules.ts";
import { requestGuidance } from "../../shared/approval-guidance.ts";
import type { UsageReporter } from "../../shared/background-usage.ts";
import { ensureSmallModel } from "../../shared/small-model.ts";
import { normalizeVibeCall, type VibeCallVerdict } from "./vibe.ts";

export async function evaluateVibeCall(
	pi: ExtensionAPI, ctx: ExtensionContext, tool: string, rawInput: Record<string, unknown>, cwd: string,
	reportUsage?: UsageReporter,
): Promise<VibeCallVerdict> {
	ctx.signal?.throwIfAborted();
	const config = loadConfig();
	const normalized = normalizeVibeCall(tool, rawInput);
	const input = buildMatchInput(normalized.tool, normalized.input);
	if (matchesAnyDeny(config.deny, input)) return { decision: "reject", reason: "deny list", source: "list" };
	if (matchesAny(config.allow, input)) return { decision: "allow", reason: "allow list", source: "list" };

	const policy = await requestGuidance(pi, ctx, { action: "effective" });
	ctx.signal?.throwIfAborted();
	const model = await ensureSmallModel(ctx, { signal: ctx.signal });
	ctx.signal?.throwIfAborted();
	if (!model) return { decision: "reject", reason: "no evaluator model", source: "evaluator", evaluatorFailure: true };
	const instructions = evaluatorInstructions(input, cwd, {
		writeRoots: config.writeRoots,
		readRoots: [join(getAgentDir(), "skills"), getReadmePath(), getDocsPath(), getExamplesPath(), join(getPackageDir(), "CHANGELOG.md"), ...config.readRoots],
		matchedInstructions: matchingInstructions(config.context, input),
		homeDir: homedir(),
		realPath: realPathOf,
	});
	const evalContext = { cwd, signal: ctx.signal, modelRegistry: ctx.modelRegistry, reportUsage };
	let result;
	if (config.evaluator.backend === "jev") {
		const { provider, model: id } = config.evaluator.jev;
		const classifier = ctx.modelRegistry.findOfType("classifier", provider, id);
		if (!classifier || !ctx.modelRegistry.getProviderAuthStatus(provider).configured) {
			return { decision: "reject", reason: "no authenticated Jev classifier", source: "evaluator", evaluatorFailure: true };
		}
		result = await evaluateSafetyHybrid(classifier, model, evalContext, input.tool, input.raw, config.evaluator, instructions, policy);
	} else {
		result = await evaluateSafety(model, evalContext, input.tool, input.raw, config.evaluator, instructions, policy);
	}
	const current = await requestGuidance(pi, ctx, { action: "effective" });
	if (current.revision !== policy.revision || current.text !== policy.text) {
		return { decision: "reject", reason: "Evaluator guidance changed; retry", source: "evaluator", evaluatorFailure: true };
	}
	return {
		decision: result.decision === "allow" ? "allow" : "reject",
		reason: result.reason,
		source: "evaluator",
		evaluatorFailure: result.cacheable === false,
		fallbackUsed: result.routing?.fallbackUsed,
	};
}
