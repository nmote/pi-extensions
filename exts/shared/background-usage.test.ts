import assert from "node:assert/strict";
import { SessionManager, type ExtensionAPI, type ExtensionContext, type UsageRecord } from "@earendil-works/pi-coding-agent";
import { createBestEffortUsageReporter, reportUsageSafely, UsageLifecycle } from "./background-usage.ts";

const session = SessionManager.inMemory();
const gate = new UsageLifecycle();
const initial = gate.capture();
assert.equal(gate.allows(initial), false, "usage is closed before session start");

gate.startSession();
const active = gate.capture();
assert.equal(gate.allows(active), true);
gate.startTurn(session);
assert.equal(gate.allows(active), true, "ordinary turns preserve same-branch late usage");

gate.startNavigation("leaf");
const duringNavigation = gate.capture();
assert.equal(gate.allows(active), false);
assert.equal(gate.allows(duringNavigation), false, "new calls are also blocked during navigation");
session.appendModelChange("test", "other-model");
gate.startTurn(session);
assert.equal(gate.allows(gate.capture()), false, "an unrelated branch stays fenced");
gate.completeNavigation();
const afterNavigation = gate.capture();
assert.equal(gate.allows(duringNavigation), false, "committing navigation does not revive pending calls");
assert.equal(gate.allows(afterNavigation), true);
assert.equal(gate.allows(active), false);

gate.startNavigation(session.getLeafId());
const duringVeto = gate.capture();
session.appendModelChange("test", "new-model");
gate.startTurn(session);
const afterVeto = gate.capture();
assert.equal(gate.allows(duringVeto), false, "veto recovery does not revive pending calls");
assert.equal(gate.allows(afterVeto), true, "a model change after a veto permits fresh usage");
assert.equal(gate.allows(afterNavigation), false);

gate.startNavigation("leaf-2");
gate.completeNavigation();
gate.startNavigation("leaf-3");
gate.completeNavigation();
assert.equal(gate.allows(afterVeto), false, "navigation away and back cannot revive an old stamp");

gate.shutdown();
assert.equal(gate.allows(gate.capture()), false);
gate.startTurn(session);
assert.equal(gate.allows(gate.capture()), false, "a turn cannot reopen a shutdown runtime");
gate.startSession();
assert.equal(gate.allows(gate.capture()), true, "a new session opens a new generation");

const records: UsageRecord[] = [];
const warnings: Array<{ message: string; level: string }> = [];
const pi = {
	appendUsage(record: UsageRecord) {
		records.push(record);
	},
} as unknown as ExtensionAPI;
const ctx = {
	ui: {
		notify(message: string, level: string) {
			warnings.push({ message, level });
		},
	},
} as unknown as ExtensionContext;
const record = { kind: "test", provider: "test", model: "model", usage: {} } as UsageRecord;

const reporter = createBestEffortUsageReporter(pi, ctx, gate);
reporter(record);
assert.equal(records.length, 1);
gate.startNavigation("leaf-3");
const pendingReporter = createBestEffortUsageReporter(pi, ctx, gate);
reporter(record);
pendingReporter(record);
assert.equal(records.length, 1, "old and pending-navigation reporters are suppressed");
gate.completeNavigation();
reporter(record);
pendingReporter(record);
assert.equal(records.length, 1, "completion does not revive either reporter");
const currentReporter = createBestEffortUsageReporter(pi, ctx, gate);
currentReporter(record);
assert.equal(records.length, 2);

pi.appendUsage = () => {
	throw new Error("disk full");
};
assert.doesNotThrow(() => currentReporter(record));
assert.equal(warnings.length, 1);
assert.equal(warnings[0]?.level, "warning");
assert.match(warnings[0]?.message ?? "", /test: could not record model usage: disk full/);
ctx.ui.notify = () => {
	throw new Error("UI unavailable");
};
assert.doesNotThrow(() => currentReporter(record), "notification failures cannot change the verdict");
assert.doesNotThrow(() => reportUsageSafely(() => {
	throw new Error("reporter failed");
}, record), "reporter failures are isolated from verdict handling");

console.log("background usage lifecycle and reporter checks passed");
