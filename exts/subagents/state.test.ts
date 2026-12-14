import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
	restoreSubagentState, restoreSubagents, restoreSubagentUsage, SUBAGENT_STATE_ENTRY, subagentState,
	type PendingSubagentOutcome, type PersistedSubagentRun,
} from "./state.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

const usage = {
	input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const task = { task: "Work", cwd: "/project", systemPrompt: "Help" };
const run: PersistedSubagentRun = {
	parentCwd: task.cwd,
	sessionDir: "/sessions",
	sessionId: "session-1",
	accountedUsage: usage,
	task,
	snapshot: {
		id: "run-1", task: task.task, cwd: task.cwd, taskNumber: 1,
		status: "idle", phase: "idle", startedAt: 1, updatedAt: 2, activity: [], usage, totalUsage: usage,
	},
};
function restore(data: unknown) {
	return restoreSubagentState([{
		type: "custom", customType: SUBAGENT_STATE_ENTRY, id: "entry-1", parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z", data,
	}]);
}

const legacy = { ...run, task: { ...task, agent: "reviewer" }, snapshot: { ...run.snapshot, agent: "reviewer" } };
check("restores v1 state without retaining legacy agent labels",
	isDeepStrictEqual(restore({ version: 1, runs: [legacy] }), { runs: [run], outcomes: [] }));
const vibeRun: PersistedSubagentRun = {
	...run,
	vibeSessionId: "vibe-session-1",
	task: { ...run.task, backend: "vibe" },
	snapshot: { ...run.snapshot, backend: "vibe" },
};
const outcome: PendingSubagentOutcome = {
	taskId: "task-1", childId: "pruned-child", taskNumber: 1, dispatchEntryId: "assistant-1", toolCallId: "call-1",
	status: "idle", output: "Blocked: which option?", backend: "vibe",
};
const saved = subagentState([vibeRun], [outcome]);
check("Vibe session state and independent pending outcome round-trip as v2", saved.version === 2
	&& isDeepStrictEqual(restore(JSON.parse(JSON.stringify(saved))), { runs: [vibeRun], outcomes: [outcome] }));
const presentedOutcome: PendingSubagentOutcome = {
	...outcome, taskId: "task-2", taskNumber: 2,
	presentation: {
		task: task.task, cwd: task.cwd, phase: "task complete", startedAt: 2, updatedAt: 3,
		activity: [{ at: 3, message: "task complete" }], usage, totalUsage: usage, vibeSessionId: "vibe-session-1",
	},
};
assert.deepEqual(restore(JSON.parse(JSON.stringify(subagentState([], [outcome, presentedOutcome])))).outcomes, [outcome, presentedOutcome]);
assert.throws(() => restore({ ...saved, outcomes: [{ ...outcome, taskNumber: 0 }] }), /Invalid or unsupported/);
assert.throws(() => restoreSubagentUsage({ version: 1, taskId: "task-1", model: "mock", delta: { ...usage, cacheWrite: -1 } }), /Invalid or unsupported/);
assert.deepEqual(restoreSubagents([]), []);
if (failures) process.exit(1);
