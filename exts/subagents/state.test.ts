import { isDeepStrictEqual } from "node:util";
import { restoreSubagents, SUBAGENT_STATE_ENTRY, subagentState, type PersistedSubagentRun } from "./state.ts";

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
const task = { task: "Work", agent: "general", cwd: "/project", systemPrompt: "Help" };
const run: PersistedSubagentRun = {
	parentCwd: task.cwd,
	sessionDir: "/sessions",
	sessionId: "session-1",
	accountedUsage: usage,
	task,
	snapshot: {
		id: "run-1", agent: task.agent, task: task.task, cwd: task.cwd, taskNumber: 1,
		status: "idle", phase: "idle", startedAt: 1, updatedAt: 2, activity: [], usage, totalUsage: usage,
	},
};
function restore(data: unknown) {
	return restoreSubagents([{
		type: "custom", customType: SUBAGENT_STATE_ENTRY, id: "entry-1", parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z", data,
	}]);
}

check("restores v1 state without backend fields", isDeepStrictEqual(restore({ version: 1, runs: [run] }), [run]));
const vibeRun: PersistedSubagentRun = {
	...run,
	vibeSessionId: "vibe-session-1",
	task: { ...run.task, backend: "vibe" },
	snapshot: { ...run.snapshot, backend: "vibe" },
};
const saved = subagentState([vibeRun]);
check("Vibe session and backend fields round-trip as v1", saved.version === 1 && isDeepStrictEqual(restore(JSON.parse(JSON.stringify(saved))), [vibeRun]));
if (failures) process.exit(1);
