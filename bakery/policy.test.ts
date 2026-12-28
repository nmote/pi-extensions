import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addPolicy, defaultBranch, ensurePolicyFile, maxWorkers, policy } from "./policy.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "bakery-policy-")));
const repo = join(home, "checkout"), origin = join(home, "upstream");
const config = join(home, "bakery.json");
const configure = (repositories: object, maxWorkers?: unknown) => writeFileSync(config, JSON.stringify({ repositories, maxWorkers }));
const git = (...args: string[]) => execFileSync("git", args, { cwd: home });
try {
	Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
	ensurePolicyFile();
	assert.throws(() => policy(repo), /Missing delivery policy/);
	assert.equal(maxWorkers(), 2);
	configure({});
	assert.equal(maxWorkers(), 2);
	for (const invalid of [null, 0, -1, 1.5, "2"]) {
		configure({}, invalid);
		assert.throws(maxWorkers, /positive integer maxWorkers/);
	}
	writeFileSync(config, "{");
	assert.throws(() => policy(repo), /bakery\.json/);
	configure({ "~/checkout": { delivery: "local" } }, 1);
	ensurePolicyFile();
	assert.throws(() => addPolicy(repo, "pr"), /already exists/);
	addPolicy(origin, "pr");
	assert.equal(maxWorkers(), 1);
	assert.equal(policy(origin), "pr");
	assert.equal(policy(repo), "local");
	configure({ [repo]: { delivery: "pr" } });
	assert.equal(policy("~/checkout"), "pr");
	configure({ [repo]: { delivery: "push" } });
	assert.throws(() => policy(repo), /delivery/);
	configure({ [repo]: { delivery: "pr" }, "~/checkout": { delivery: "local" } });
	assert.throws(() => policy(repo), /Ambiguous/);

	git("init", "-q", "-b", "main", repo);
	assert.equal(await defaultBranch(repo), "main");
	git("-C", repo, "symbolic-ref", "HEAD", "refs/heads/topic");
	await assert.rejects(defaultBranch(repo), /default branch/);
	git("init", "-q", "-b", "stable/current", origin);
	git("-C", origin, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "--allow-empty", "-m", "initial");
	git("-C", repo, "remote", "add", "pi", origin);
	assert.equal(await defaultBranch(repo), "stable/current");
	git("-C", repo, "remote", "add", "alpha", join(home, "offline"));
	await assert.rejects(defaultBranch(repo), /ls-remote.*alpha/);
	git("-C", repo, "remote", "add", "origin", origin);
	configure({ [origin]: { delivery: "local" } });
	assert.throws(() => policy(repo), /Missing/, "local remotes cannot grant delivery authority");
	assert.equal(await defaultBranch(repo), "stable/current");
	git("-C", repo, "fetch", "-q", "origin");
	git("-C", repo, "remote", "set-head", "origin", "stable/current");
	git("-C", repo, "remote", "set-url", "origin", join(home, "offline"));
	assert.equal(await defaultBranch(repo), "stable/current");
	await assert.rejects(defaultBranch(repo, AbortSignal.abort()), { name: "AbortError" });
} finally { rmSync(home, { recursive: true, force: true }); }
