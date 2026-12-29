import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import "../../bakery/fixtures/proc.ts";
import { associatedItem } from "../backlog/association.ts";
import { repoLabel } from "../backlog/repo.ts";
import { BacklogStore, formatItem } from "../backlog/store.ts";
import { RpcProcess } from "../background-tasks/subagents/rpc.ts";
import { provision, releaseLocked, repository } from "./git.ts";
import { writeSession } from "./sessions.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "worktree-pi-")));
const root = join(dir, "repo");
const sessions = join(dir, "sessions");
const env = {
	PATH: process.env.PATH, HOME: dir, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(dir, "agent"),
	PI_BACKLOG_DIR: join(dir, "items"), GIT_CONFIG_GLOBAL: "/dev/null",
};
const cli = join(import.meta.dirname, "../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
async function pi(cwd: string, file?: string, run?: (rpc: RpcProcess) => Promise<void>) {
	const rpc = new RpcProcess({ command: process.execPath, argsPrefix: [cli] }, cwd, env, () => {}, () => {});
	try {
		const state = await rpc.connect(["--mode", "rpc", "--session-dir", sessions, "-e", join(import.meta.dirname, "index.ts"),
			...file ? ["--session", file] : []]);
		if (file) assert.equal(state.sessionFile, file);
		await run?.(rpc);
		return (await rpc.send({ type: "get_state" })).data;
	} finally { await rpc.stop(3000); }
}

const previous = { ...process.env };
try {
	Object.assign(process.env, env);
	execFileSync("git", ["init", "-q", "-b", "main", root]);
	execFileSync("git", ["-C", root, "-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "base"]);
	const store = new BacklogStore(env.PI_BACKLOG_DIR);
	await store.commit(new Map(["abc111", "abc222"].map(id => [id, formatItem({ id, title: id, status: "open", repos: [repoLabel(root, root)], body: "", created: "0", updated: "0" })])), []);
	const logical = join(root, ".worktrees/backlog/abc111");
	const first = await pi(root, undefined, async rpc => {
		await rpc.send({ type: "prompt", message: "/wt --fresh #abc111" });
		const tree = (await repository(root)).trees.find(t => t.path === realpathSync(logical))!;
		await assert.rejects(releaseLocked(root, tree, []), /in use by Pi/);
		const { data } = await rpc.send({ type: "get_state" });
		await rpc.send({ type: "new_session" });
		await rpc.send({ type: "switch_session", sessionPath: data.sessionFile });
		await assert.rejects(releaseLocked(root, tree, []), /in use by Pi/);
	});
	const session = SessionManager.open(first.sessionFile, sessions);
	assert.equal(session.getHeader()?.cwd, logical);
	assert.equal(associatedItem(session), "abc111");
	const repo = await repository(root);
	const slot = repo.trees.find(t => t.path === realpathSync(logical))!;
	// Pi stores a grant made via a logical link against the shared slot.
	new ProjectTrustStore(env.PI_CODING_AGENT_DIR).set(logical, true);
	await releaseLocked(root, slot, []);
	const second = await provision(repo, "#abc222");
	assert.equal(second.physical, slot.path);
	await assert.rejects(pi(root, first.sessionFile), /working directory|cwd/i);
	mkdirSync(logical);
	await assert.rejects(pi(root, first.sessionFile), /\/wt #ID/);
	rmdirSync(logical);
	await assert.rejects(pi(slot.path), /\/wt #ID/);
	mkdirSync(join(slot.path, "sub"));
	await assert.rejects(pi(join(slot.path, "sub")), /\/wt #ID/);
	mkdirSync(join(slot.path, ".pi/extensions"), { recursive: true });
	writeFileSync(join(slot.path, ".pi/extensions/probe.ts"), `export default pi => pi.registerCommand("slot-probe", { handler() {} });`);
	const physicalSession = writeSession(SessionManager.create(slot.path, sessions));
	const other = writeSession(SessionManager.create(second.cwd, sessions));
	await pi(second.physical, other, async rpc => {
		const { data } = await rpc.send({ type: "get_commands" });
		assert(!data.commands.some((c: { name: string }) => c.name === "slot-probe"));
		const result = await rpc.send({ type: "switch_session", sessionPath: physicalSession });
		assert.equal(result.data.cancelled, true);
	});
	const recreated = await provision(repo, "#abc111");
	assert.notEqual(recreated.physical, slot.path);
	const resumed = await pi(root, first.sessionFile, async rpc => {
		const { data } = await rpc.send({ type: "bash", command: "pwd -P" });
		assert.equal(data.output.trim(), recreated.physical);
	});
	assert.equal(resumed.sessionId, first.sessionId);
} finally {
	process.env = previous;
	rmSync(dir, { recursive: true, force: true });
}
