import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI, type UsageRecord } from "@earendil-works/pi-coding-agent";
import { appendUsage, usageOwner } from "../shared/background-usage.ts";
import { trackCosts } from "./accounting.ts";
import { ASSOCIATION_ENTRY } from "./association.ts";
import { readCosts, recordCosts } from "./costs.ts";

const dir = mkdtempSync(join(tmpdir(), "backlog-costs-"));
const session = SessionManager.inMemory(dir);
const sessionId = session.getSessionId();
const associate = (id: string | null) => session.appendCustomEntry(ASSOCIATION_ENTRY, { sessionId, id });
const hooks = new EventEmitter();
const pi = {
	events: new EventEmitter(), on: hooks.on.bind(hooks),
	appendUsage: ({ kind, provider, model, usage, note }: UsageRecord) => session.appendUsage(kind, provider, model, usage, note),
} as unknown as ExtensionAPI;
const tracker = trackCosts(pi, dir);
const usage = (total: number) => ({ cost: { total } }) as Usage;
const background = (total: number) => ({ kind: "subagent", provider: "test", model: "mock", usage: usage(total) });
const a = "aaaaaa", b = "bbbbbb";
try {
	associate(a);
	pi.appendUsage(background(100));
	tracker.start(session);
	hooks.emit("turn_start");
	const dispatched = usageOwner(pi);
	associate(b);
	session.appendMessage({ role: "assistant", content: [], api: "openai-completions", provider: "test", model: "mock",
		usage: usage(0.0000123), stopReason: "stop", timestamp: 1 });
	hooks.emit("tool_execution_start", { toolCallId: "nested" });
	assert.equal((await readCosts(dir)).get(a), 0.0000123, "persist before turn completion, excluding history");
	associate(null);
	const unassociated = usageOwner(pi);
	session.appendMessage({ role: "toolResult", toolCallId: "nested", toolName: "tool", content: [], isError: false, timestamp: 2, usage: usage(2) });
	pi.appendUsage(background(100));
	hooks.emit("turn_end");
	associate(b);
	hooks.emit("session_before_compact");
	appendUsage(pi, background(1), dispatched);
	appendUsage(pi, background(100), unassociated);
	associate(a);
	session.appendCompaction("summary", null, 1, undefined, true, usage(4));
	hooks.emit("session_compact");
	tracker.stop();
	assert.deepEqual(await readCosts(dir), new Map([[a, 1.0000123], [b, 6]]));

	pi.appendUsage(background(100));
	tracker.start(session);
	hooks.emit("cache_warming_decision");
	associate(null);
	const entry = session.appendUsage("cache_warm", "test", "mock", usage(8)).id;
	tracker.stop();
	assert.equal((await readCosts(dir)).get(a), 9.0000123);
	recordCosts(dir, sessionId, [{ entry, item: a, cost: 8 }]);
	recordCosts(dir, "other", [{ entry, item: a, cost: 16 }, { entry: "free", item: "cccccc", cost: 0 }]);
	assert.deepEqual(await readCosts(dir), new Map([[a, 25.0000123], [b, 6], ["cccccc", 0]]));
} finally {
	tracker.stop();
	rmSync(dir, { recursive: true, force: true });
}
