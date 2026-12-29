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
import type { CostEntry } from "./history.ts";
import { BacklogStore } from "./store.ts";

class TestStore extends BacklogStore {
	readonly attempts: CostEntry[][] = [];
	active = 0;
	maxActive = 0;
	failNext = false;

	override async recordCharges(charges: CostEntry[]): Promise<void> {
		this.active++;
		this.maxActive = Math.max(this.maxActive, this.active);
		this.attempts.push(charges.map(charge => ({ ...charge })));
		try {
			if (this.failNext) {
				this.failNext = false;
				throw new Error("synthetic busy");
			}
			await super.recordCharges(charges);
		} finally {
			this.active--;
		}
	}
}

const dir = mkdtempSync(join(tmpdir(), "backlog-costs-"));
const session = SessionManager.inMemory(dir);
const sessionId = session.getSessionId();
const associate = (id: string | null) => session.appendCustomEntry(ASSOCIATION_ENTRY, { sessionId, id });
const hooks = new EventEmitter();
const pi = {
	events: new EventEmitter(), on: hooks.on.bind(hooks),
	appendUsage: ({ kind, provider, model, usage, note }: UsageRecord) => session.appendUsage(kind, provider, model, usage, note),
} as unknown as ExtensionAPI;
const store = new TestStore(dir);
const tracker = trackCosts(pi, store);
const usage = (total: number) => ({ cost: { total } }) as Usage;
const background = (total: number) => ({ kind: "subagent", provider: "test", model: "mock", usage: usage(total) });
const assistant = (total: number, timestamp: number) => session.appendMessage({ role: "assistant", content: [], api: "openai-completions", provider: "test", model: "mock",
	usage: usage(total), stopReason: "stop", timestamp });
const a = "aaaaaa", b = "bbbbbb", c = "cccccc", d = "dddddd", e = "eeeeee";
try {
	associate(a);
	pi.appendUsage(background(100));
	tracker.start(session);
	hooks.emit("turn_start");
	const dispatched = usageOwner(pi);
	associate(b);
	assistant(0.0000123, 1);
	hooks.emit("tool_execution_start", { toolCallId: "nested" });
	await tracker.flush();
	assert.equal((await readCosts(store)).get(a), 0.0000123, "persist before turn completion, excluding history");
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
	await tracker.stop();
	assert.deepEqual(await readCosts(store), new Map([[a, 1.0000123], [b, 6]]));

	pi.appendUsage(background(100));
	tracker.start(session);
	hooks.emit("cache_warming_decision");
	associate(null);
	const entry = session.appendUsage("cache_warm", "test", "mock", usage(8)).id;
	await tracker.stop();
	assert.equal((await readCosts(store)).get(a), 9.0000123);
	await recordCosts(store, sessionId, [{ entry, item: a, cost: 8 }]);
	await recordCosts(store, "other", [{ entry, item: a, cost: 16 }, { entry: "free", item: c, cost: 0 }]);
	assert.deepEqual(await readCosts(store), new Map([[a, 25.0000123], [b, 6], [c, 0]]));

	associate(d);
	tracker.start(session);
	hooks.emit("turn_start");
	const attemptCount = store.attempts.length;
	store.maxActive = 0;
	let stopping!: Promise<void>;
	await store.withLock(async () => {
		assistant(1, 3);
		void tracker.flush();
		assistant(2, 4);
		void tracker.flush();
		assistant(4, 5);
		stopping = tracker.stop();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(store.active, 1);
		assert.equal(store.attempts.length, attemptCount + 1, "capture and shutdown wait for the active write");
	});
	await stopping;
	assert.equal(store.maxActive, 1, "cost writes are serialized");
	assert.deepEqual(store.attempts.slice(attemptCount).map(batch => batch.map(charge => charge.cost)), [[1], [2, 4]]);
	assert.equal((await readCosts(store)).get(d), 7, "shutdown captures and drains later usage");
	await tracker.stop();
	assert.equal(store.attempts.length, attemptCount + 2, "shutdown is idempotent");

	associate(e);
	tracker.start(session);
	hooks.emit("turn_start");
	store.failNext = true;
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
	const failedAttempt = store.attempts.length;
	try {
		assistant(3, 6);
		await tracker.stop();
	} finally {
		console.error = originalError;
	}
	assert.equal(errors.length, 1);
	assert.match(errors[0], /synthetic busy/);
	assert.equal(store.attempts.length, failedAttempt + 2, "shutdown retries an unacknowledged batch");
	assert.equal((await readCosts(store)).get(e), 3, "retry preserves captured charges");
} finally {
	await tracker.stop();
	rmSync(dir, { recursive: true, force: true });
}
