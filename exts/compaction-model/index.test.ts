import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadSmallModel, saveSmallModel } from "../shared/small-model.ts";
import compactionModel from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "compaction-model-"));
const original = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;
try {
	const hooks: Record<string, (...args: any[]) => any> = {};
	const discarded: unknown[] = [];
	compactionModel({
		appendUsage: (record: unknown) => discarded.push(record),
		on: (name: string, handler: () => void) => { hooks[name] = handler; },
		registerCommand: (name: string, command: { handler: () => void }) => { hooks[name] = command.handler; },
	} as unknown as ExtensionAPI);
	const chosen = { provider: "test", id: "compact" };
	const calls: string[] = [];
	const warnings: string[] = [];
	const usage = { totalTokens: 42 };
	let truncate = false;
	const ctx = {
		hasUI: true, mode: "rpc", model: { provider: "test", id: "active" },
		ui: {
			select: async () => "test/compact",
			notify: (text: string, level: string) => { if (level === "warning") warnings.push(text); },
		},
		modelRegistry: {
			getAvailable: () => [chosen], hasConfiguredAuth: () => true, find: () => chosen,
			streamSimple: ({ id }: typeof chosen, context: unknown) => {
				calls.push(id);
				const prompt = JSON.stringify(context);
				assert.match(prompt, /previous state.*earlier messages.*split prefix/);
				assert.match(prompt, /manual focus/);
				assert.doesNotMatch(prompt, /PRESERVE all existing information/);
				return { result: async () => ({
					content: [{ type: "text", text: "handoff" }], usage,
					stopReason: truncate && id === chosen.id ? "length" : "stop",
				}) };
			},
		},
	};
	const controller = new AbortController();
	const event = {
		preparation: {
			firstKeptEntryId: "boundary", tokensBefore: 12345, previousSummary: "previous state",
			messagesToSummarize: [{ role: "user", content: "earlier messages" }],
			turnPrefixMessages: [{ role: "user", content: "split prefix" }],
		},
		signal: controller.signal, customInstructions: "manual focus",
	};
	const compact = () => hooks.session_before_compact!(event, ctx);
	saveSmallModel("test", "small");
	hooks.session_start!({}, ctx);
	assert.match(warnings[0]!, /\/compaction-model/);
	assert.equal((await compact()).compaction.details.model, "active");
	await hooks["compaction-model"]!("", ctx);
	assert.equal(loadSmallModel().model, "small");
	assert.deepEqual((await compact()).compaction, {
		summary: "handoff", usage, firstKeptEntryId: "boundary", tokensBefore: 12345,
		details: { provider: "test", model: "compact" },
	});
	truncate = true;
	assert.equal((await compact()).compaction.details.model, "active");
	assert.match(warnings.at(-1)!, /length/);
	assert.deepEqual(discarded, [{ kind: "compaction", provider: "test", model: "compact", usage, note: "Discarded summary" }]);
	controller.abort();
	assert.deepEqual(await compact(), { cancel: true });
	assert.deepEqual(calls, ["active", "compact", "compact", "active"]);
} finally {
	if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = original;
	rmSync(dir, { recursive: true, force: true });
}
