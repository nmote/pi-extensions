import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_TOKEN_ENV, sandboxTitle } from "../shared/subagent-protocol.ts";
import { SandboxSession } from "./session.ts";
import { buildPolicy } from "./policy.ts";
import { linkedWorktree } from "./worktree.ts";
import { toolTempDir } from "./temp.ts";

const empty = { readRoots: [], writeRoots: [] };

test("tool temp reuse rejects shared directories and symlinks", t => {
	const root = mkdtempSync(join(tmpdir(), "pi-temp-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = toolTempDir(root);
	assert.equal(toolTempDir(dir), dir);
	chmodSync(dir, 0o755);
	assert.throws(() => toolTempDir(root), /private/);
	rmSync(dir, { recursive: true });
	symlinkSync(root, dir);
	assert.throws(() => toolTempDir(root), /private/);
});

test("Bakery preflight cannot restore a sandbox-off override over an unusable enabled policy", async t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bakery-sandbox-"));
	const { PI_CODING_AGENT_DIR, BAKERY_ID } = process.env;
	t.after(() => {
		for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR, BAKERY_ID })) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	});
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.BAKERY_ID = "abc123";
	mkdirSync(join(dir, "extensions"));
	writeFileSync(join(dir, "extensions/sandbox.json"), JSON.stringify({ enabled: true }));
	const sandbox = new SandboxSession({ events: { on() {} }, getAllTools: () => [{ name: "bash" }] } as unknown as ExtensionAPI);
	sandbox.start({ cwd: dir, ui: { notify() {} }, sessionManager: {
		getSessionId: () => "fixture",
		getEntries: () => [{ type: "custom", customType: "sandbox-override", data: { session: "fixture", enabled: false } }],
	} } as unknown as ExtensionContext, empty);
	await assert.rejects(sandbox.checkReady(), /cannot enforce bash/);
	sandbox.stop();
});

test("a child must get current launch authorization even for a native dispatch", async () => {
	const saved = process.env[SUBAGENT_TOKEN_ENV];
	process.env[SUBAGENT_TOKEN_ENV] = "fixture";
	const child = new SandboxSession({ events: { on() {} } } as unknown as ExtensionAPI);
	if (saved === undefined) delete process.env[SUBAGENT_TOKEN_ENV];
	else process.env[SUBAGENT_TOKEN_ENV] = saved;
	let generation = "before";
	const cwd = process.cwd();
	child.start({ cwd, mode: "rpc", ui: { async input(title: string) {
		assert.equal(title, sandboxTitle("fixture"));
		return JSON.stringify({ cwd, generation, policy: generation === "before" ? null : { config: {}, backlog: join(cwd, "backlog") } });
	} } } as unknown as ExtensionContext, empty);
	const launch = await child.prepare(cwd, "true");
	assert.equal(launch.sandboxed, false);
	generation = "after";
	await assert.rejects(launch.authorize(), /policy changed/);
	child.stop();
	await assert.rejects(child.prepare(cwd, "true"), /unavailable/);
});

async function loadSession(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-loader-")));
	const { TMPDIR, PI_CODING_AGENT_DIR, PI_BACKLOG_DIR, PI_OFFLINE, PATH } = process.env;
	process.env.TMPDIR = root;
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.PI_BACKLOG_DIR = join(root, "project", "store");
	process.env.PI_OFFLINE = "1";
	process.env.PATH = "/usr/bin:/bin";
	t.after(() => {
		for (const [key, value] of Object.entries({ TMPDIR, PI_CODING_AGENT_DIR, PI_BACKLOG_DIR, PI_OFFLINE, PATH })) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	const cwd = join(root, "project");
	mkdirSync(cwd);
	writeFileSync(join(cwd, "example"), "fixture");
	mkdirSync(join(root, "extensions"));
	writeFileSync(join(root, "extensions/auto-approve.json"), JSON.stringify({ writeRoots: [] }));
	initTheme("dark");
	const settingsManager = SettingsManager.inMemory();
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
	const loader = new DefaultResourceLoader({ cwd, agentDir: root, settingsManager,
		noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
		additionalExtensionPaths: ["auto-approve", "background-tasks"].map(name => join(import.meta.dirname, "..", name, "index.ts")),
	});
	await loader.reload();
	const { session } = await createAgentSession({ cwd, agentDir: root, settingsManager, resourceLoader: loader,
		modelRuntime, sessionManager: SessionManager.inMemory(cwd) });
	t.after(async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	});
	const errors: unknown[] = [];
	await session.bindExtensions({ mode: "json", onError: error => errors.push(error) });
	const read = (path = "example") => session.getToolDefinition("read")!.execute("read", { path }, undefined, undefined,
		{ cwd } as ExtensionToolContext);
	const bash = (command: string) => session.getToolDefinition("bash")!.execute("bash", { command }, undefined, undefined,
		{ cwd, sessionManager: session.sessionManager } as unknown as ExtensionToolContext);
	assert.deepEqual(errors, []);
	return { root, cwd, session, read, bash, errors };
}

async function enableSandbox({ root, cwd, session, errors }: Awaited<ReturnType<typeof loadSession>>) {
	mkdirSync(join(root, "bin"), { recursive: true });
	writeFileSync(join(root, "bin", "tool"), "trusted");
	writeFileSync(join(root, "private"), "denied");
	mkdirSync(join(cwd, "store"));
	symlinkSync("store", join(cwd, "alias"));
	writeFileSync(join(root, "extensions/sandbox.json"), JSON.stringify({ enabled: true, denyReadRoots: [root], writeRoots: ["alias"] }));
	await session.reload();
	assert.deepEqual(errors, []);
}

test("Pi loader keeps optional tools inactive and invalid policy blocks covered calls after reload", async t => {
	const fixture = await loadSession(t);
	const { root, session, read, bash } = fixture;
	await bash('test "$TMPDIR" = "$(dirname "$PWD")/pi" && touch "$TMPDIR/handoff"');
	assert.deepEqual(session.getActiveToolNames().filter(name => ["ls", "find", "grep"].includes(name)), []);
	assert.deepEqual((await read()).content, [{ type: "text", text: "fixture" }]);
	await enableSandbox(fixture);
	if (process.platform !== "darwin") await assert.rejects(read(), /only available on macOS/);
	writeFileSync(join(root, "extensions/sandbox.json"), "{broken");
	await session.reload();
	await assert.rejects(read(), /Sandbox unavailable/);
});

function liveSandbox(t: TestContext) {
	const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { encoding: "utf8" });
	if (probe.error) throw probe.error;
	if (!process.env.GITHUB_ACTIONS && probe.status === 71 && probe.stderr.trim() === "sandbox-exec: sandbox_apply: Operation not permitted") {
		t.skip("macOS denied sandbox_apply; run npm test -- exts/sandbox outside the outer sandbox");
		return false;
	}
	assert.equal(probe.status, 0, probe.stderr || `sandbox-exec probe failed: ${probe.signal ?? probe.status}`);
	return true;
}

test("macOS enforces the live sandbox after reload", { skip: process.platform !== "darwin" }, async t => {
	if (!liveSandbox(t)) return;
	const fixture = await loadSession(t);
	const { read, bash } = fixture;
	await bash('touch "$TMPDIR/handoff"');
	await enableSandbox(fixture);
	assert.deepEqual((await read()).content, [{ type: "text", text: "fixture" }]);
	assert.deepEqual((await read("../bin/tool")).content, [{ type: "text", text: "trusted" }]);
	await assert.rejects(read("../private"), /EPERM|EACCES|not permitted|denied/);
	await bash('test -f "$TMPDIR/handoff" && mktemp "$TMPDIR/check.XXXXXXXX"');
	await bash('touch allowed && ! touch store/item && ! touch alias/item && ! mv store renamed');
	await bash(`set -e
		git init -q _build/repo
		cd _build/repo
		git config branch.main.remote origin
		test "$(git config branch.main.remote)" = origin
		test ! -e .git/hooks/commit-msg.sample
		if mkdir -p .git/hooks && touch .git/hooks/pre-commit; then exit 1; fi`);
});

function worktrees(t: TestContext) {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-linked-")));
	const saved = { ...process.env };
	t.after(() => {
		for (const key of ["TMPDIR", "PI_CODING_AGENT_DIR", "PI_BACKLOG_DIR", "BAKERY_ID", "BAKERY_ROOT", "BAKERY_WORKTREE_TOKEN", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) {
			if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
		}
		rmSync(dir, { recursive: true, force: true });
	});
	delete process.env.BAKERY_ID;
	Object.assign(process.env, { TMPDIR: dir, PI_CODING_AGENT_DIR: dir, PI_BACKLOG_DIR: join(dir, "store"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
	mkdirSync(join(dir, "extensions"));
	writeFileSync(join(dir, "extensions/sandbox.json"), JSON.stringify({ enabled: true }));
	const root = join(dir, "main");
	const common = join(root, ".git");
	const ordinary = join(dir, "ordinary");
	const slot = join(root, ".worktrees/pool/1");
	const claim = join(root, ".worktrees/backlog/abc123");
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
	git("init", "-q", root);
	mkdirSync(join(common, "hooks"), { recursive: true });
	git("-C", root, "config", "user.name", "Fixture");
	git("-C", root, "config", "user.email", "fixture@example.org");
	git("-C", root, "commit", "-qm", "initial", "--allow-empty");
	for (const path of [ordinary, slot]) git("-C", root, "worktree", "add", "-q", "--detach", path);
	mkdirSync(join(root, ".worktrees/backlog"));
	symlinkSync("../pool/1", claim);
	const token = `pool/1\n${randomUUID()}`;
	const marker = join(common, "worktrees/1/pi-worktree");
	writeFileSync(marker, token);
	const bakery = () => Object.assign(process.env, { BAKERY_ID: "abc123", BAKERY_ROOT: root, BAKERY_WORKTREE_TOKEN: token });
	return { dir, root, common, ordinary, slot, claim, marker, bakery };
}

function startSandbox(t: TestContext, cwd: string) {
	const sandbox = new SandboxSession({ events: { on() {} }, getAllTools: () => [], getCommands: () => [] } as unknown as ExtensionAPI);
	t.after(() => sandbox.stop());
	sandbox.start({ cwd, ui: { notify() {} }, sessionManager: { getEntries: () => [] } } as unknown as ExtensionContext, empty);
	return sandbox;
}

test("shared Git authority needs reciprocal registration and cannot reopen explicit denials", t => {
	const { dir, common, ordinary, slot, claim, bakery, marker } = worktrees(t);
	const tree = linkedWorktree(ordinary)!;
	assert.equal(tree.common, common);
	const policy = (denyReadRoots: string[]) => buildPolicy({ cwd: ordinary, sharedGit: tree.common, platform: "darwin", home: dir,
		config: { ...empty, enabled: true, denyReadRoots }, auto: empty, runtime: empty, grants: empty });
	const { provenance, filesystem } = policy([]);
	assert.deepEqual(filesystem.allowWrite.map(p => p.path), [common, ordinary]);
	assert.ok(provenance.some(p => p.path === common && p.list === "allowRead" && p.sources.includes("linked worktree: shared .git")));
	assert.ok(filesystem.denyWrite.some(p => p.path === join(common, "hooks")));
	for (const denied of [common, join(common, "config"), join(dir, "main")]) {
		const restricted = policy([denied]).filesystem;
		assert.deepEqual(restricted.allowWrite.map(p => p.path), [ordinary]);
		assert.ok(restricted.denyWrite.some(p => p.path === join(common, "hooks")));
	}
	assert.equal(linkedWorktree(slot), undefined);
	assert.ok(linkedWorktree(claim));
	const redirected = join(dir, ".worktrees/backlog");
	mkdirSync(redirected, { recursive: true });
	symlinkSync(ordinary, join(redirected, "abc123"));
	assert.equal(linkedWorktree(join(redirected, "abc123")), undefined);
	const duplicate = join(claim, "../def456");
	symlinkSync("../pool/1", duplicate);
	assert.equal(linkedWorktree(claim), undefined);
	rmSync(duplicate);
	bakery();
	assert.ok(linkedWorktree(claim));
	writeFileSync(marker, `pool/1\n${randomUUID()}`);
	assert.equal(linkedWorktree(claim), undefined);
	delete process.env.BAKERY_ID;
	writeFileSync(join(ordinary, ".git"), `gitdir: ${common}/worktrees/1\n`);
	assert.equal(linkedWorktree(ordinary), undefined);
	writeFileSync(join(ordinary, ".git"), `gitdir: ${tree.admin}\n`);
	writeFileSync(join(tree.admin, "commondir"), `${dir}\n`);
	assert.equal(linkedWorktree(ordinary), undefined);
});

test("a supervisor pins the logical claim and slot token across policy refreshes and child launches", { skip: process.platform !== "darwin" }, async t => {
	const { claim, slot, marker, common, ordinary } = worktrees(t);
	const regular = startSandbox(t, ordinary);
	assert.equal(regular.snapshot(ordinary).policy?.sharedGit, common);
	writeFileSync(join(ordinary, ".git"), `gitdir: ${common}/worktrees/1\n`);
	assert.throws(() => regular.snapshot(ordinary), /worktree changed/);
	const parent = startSandbox(t, claim);
	assert.equal(parent.snapshot(slot).policy?.sharedGit, common);
	process.env[SUBAGENT_TOKEN_ENV] = "fixture";
	const child = startSandbox(t, slot);
	delete process.env[SUBAGENT_TOKEN_ENV];
	child.start({ cwd: slot, mode: "rpc", ui: { input: async () => JSON.stringify(parent.snapshot(slot)) } } as unknown as ExtensionContext, empty);
	const launch = await child.prepare(slot, "true");
	t.after(() => launch.release());
	await launch.authorize();
	rmSync(claim);
	symlinkSync(ordinary, claim);
	await assert.rejects(launch.authorize(), /root changed/);
	rmSync(claim);
	symlinkSync("../pool/1", claim);
	writeFileSync(marker, `pool/1\n${randomUUID()}`);
	await assert.rejects(launch.authorize(), /worktree changed/);
	parent.setGrants(empty);
	assert.throws(() => parent.snapshot(slot), /worktree changed/);
});

test("macOS permits linked Git commits but not shared hooks or other working files", { skip: process.platform !== "darwin" }, async t => {
	if (!liveSandbox(t)) return;
	const { root, ordinary, slot, claim, common, bakery } = worktrees(t);
	for (const cwd of [ordinary, claim]) {
		if (cwd === claim) bakery();
		const sandbox = startSandbox(t, cwd);
		assert.equal(sandbox.snapshot(cwd).policy?.sharedGit, common);
		const sibling = cwd === ordinary ? slot : ordinary;
		const launch = await sandbox.prepare(cwd, `set -e
			echo change > example
			git add example
			git commit -qm change
			git show HEAD:example
			for target in '${root}/blocked' '${sibling}/blocked' '${common}/hooks/pre-commit'; do
				if touch "$target"; then exit 1; fi
			done`);
		try {
			await launch.authorize();
			assert.equal(execFileSync("/bin/bash", ["-c", launch.command], { cwd, encoding: "utf8", stdio: "pipe" }).trim(), "change");
		} finally { launch.release(); }
	}
});
