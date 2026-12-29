import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { protectsBacklog } from "../auto-approve/backlog-protection.ts";
import { reviewGuidanceGrants } from "./guidance.ts";
import { buildPolicy, validatePolicy, type Roots } from "./policy.ts";

const empty: Roots = { readRoots: [], writeRoots: [] };
function fixture(t: { after(fn: () => void): void }) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-policy-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const cwd = join(home, "project");
	mkdirSync(cwd);
	return { home, cwd, backlog: join(home, "backlog"), auto: empty, runtime: empty, grants: empty, config: { enabled: true, ...empty, denyReadRoots: [] }, platform: "darwin" as const };
}

test("literal file grants, writable carve-outs and source labels", t => {
	const options = fixture(t);
	const file = join(options.home, "[a]*");
	const { filesystem, provenance } = buildPolicy({ ...options, auto: { ...empty, writeRoots: [file] },
		config: { ...options.config, readRoots: ["~/[a]*"] }, runtime: { ...empty, readRoots: [file] } });
	assert.deepEqual(filesystem.allowWrite, [options.cwd, file].map(path => ({ path, literal: true })));
	assert.deepEqual(provenance.find(p => p.list === "allowRead" && p.path === file)?.sources,
		["config.readRoots", "runtime.readRoots", "auto.writeRoots"]);
	for (const path of [options.home, "/Users", "/Volumes", "/System/Volumes/Data/Users"]) {
		assert.ok(filesystem.denyRead.some(entry => entry.path === path));
	}
});

test("equal grants reopen scope; narrower denies fail closed even for dot-prefixed names", t => {
	const options = fixture(t);
	const deny = (path: string) => buildPolicy({ ...options, config: { ...options.config, denyReadRoots: [path] } });
	assert.ok(!deny(options.cwd).filesystem.denyWrite.some(entry => entry.path === options.cwd));
	assert.throws(() => deny("..private"), /nested sandbox denial/);
	assert.throws(() => deny("outer/inner"), /nested sandbox denial/);
});

test("backlog write denial covers aliases despite cwd, grants and child write roots", t => {
	const options = fixture(t);
	const target = join(options.cwd, "store");
	mkdirSync(target);
	symlinkSync(target, options.backlog);
	const policy = buildPolicy({ ...options, grants: { ...empty, writeRoots: [target] },
		runtime: { ...empty, writeRoots: [options.backlog] } });
	for (const path of [target, options.backlog, `/System/Volumes/Data${target}`]) {
		assert.ok(policy.filesystem.denyWrite.some(entry => entry.path === path && entry.literal));
	}
	rmSync(options.backlog);
	assert.throws(() => validatePolicy(policy), /root changed/);
});

test("direct mutations protect Pi path spellings, symlinks and missing descendants", t => {
	const { home, cwd } = fixture(t);
	const store = join(home, "work items");
	const saved = process.env.PI_BACKLOG_DIR;
	process.env.PI_BACKLOG_DIR = store;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_BACKLOG_DIR;
		else process.env.PI_BACKLOG_DIR = saved;
	});
	assert.ok(protectsBacklog("write", { path: pathToFileURL(join(store, "new")).href }, cwd));
	mkdirSync(store);
	writeFileSync(join(store, "item"), "");
	symlinkSync(store, join(cwd, "alias"));
	symlinkSync(join(store, "missing"), join(cwd, "dangling"));
	assert.ok(protectsBacklog("write", { path: "alias/new/item" }, cwd));
	assert.ok(protectsBacklog("write", { path: "dangling" }, cwd));
	assert.ok(protectsBacklog("edit", { path: "../work\u202fitems/item" }, cwd));
	assert.ok(!protectsBacklog("write", { path: "../work\u202fitems/item" }, cwd));
	assert.ok(!protectsBacklog("write", { path: "../work items-other/file" }, cwd));
	assert.ok(!protectsBacklog("read", { path: "alias/item" }, cwd));
});

test("symlink changes invalidate prepared policies and cannot redirect restored grants", t => {
	const options = fixture(t);
	const file = join(options.home, "grant");
	const grants = { ...empty, readRoots: [file] };
	const policy = buildPolicy({ ...options, grants });
	symlinkSync(options.home, file);
	assert.throws(() => validatePolicy(policy), /root changed/);
	assert.throws(() => buildPolicy({ ...options, grants }), /Confirmed grant changed/);
});

test("guidance follows the active logical task, never a reassigned pool slot", async t => {
	const options = fixture(t);
	const root = join(options.cwd, ".worktrees");
	const cwd = join(root, "backlog/pn7ka7");
	const slot = join(root, "pool/1");
	mkdirSync(join(root, "backlog"), { recursive: true });
	mkdirSync(slot, { recursive: true });
	symlinkSync("../pool/1", cwd);
	const ctx = { cwd, ui: { select: async (_prompt: string, choices: string[]) => choices[0] } } as unknown as ExtensionContext;
	const physical = { ...empty, writeRoots: [join(slot, "out")] };
	const grants = await reviewGuidanceGrants(ctx, new AbortController().signal, "build", undefined, undefined,
		async () => physical, () => {});
	assert.deepEqual(grants, { ...empty, writeRoots: [join(cwd, "out")] });
	const policy = buildPolicy({ ...options, cwd, grants });
	assert.throws(() => buildPolicy({ ...options, cwd, grants: physical }), /Confirmed grant changed/);
	rmSync(cwd);
	mkdirSync(join(root, "pool/2"));
	symlinkSync("../pool/2", cwd);
	assert.throws(() => validatePolicy(policy), /root changed/);
	const resumed = buildPolicy({ ...options, cwd, grants });
	assert.equal(resumed.targets.get(join(cwd, "out")), join(root, "pool/2/out"));
	assert.ok(!resumed.filesystem.allowWrite.some(({ path }) => path.startsWith(slot)));
	assert.throws(() => buildPolicy({ ...options, cwd, grants: physical }), /Confirmed grant changed/);
	symlinkSync(slot, join(cwd, "out"));
	assert.throws(() => buildPolicy({ ...options, cwd, grants }), /Confirmed grant changed/);
});

test("Linux masks personal mounts and requires an existing exact write target", t => {
	const options = fixture(t);
	const file = join(options.home, "file");
	const build = () => buildPolicy({ ...options, platform: "linux", grants: { ...empty, writeRoots: [file] } });
	assert.throws(build, /existing write root/);
	writeFileSync(file, "");
	const { filesystem } = build();
	assert.deepEqual(filesystem.allowWrite.map(entry => entry.path), [options.cwd, file]);
	for (const path of ["/home", "/mnt", "/run/media", `/run/user/${process.getuid!()}/doc`, `/run/user/${process.getuid!()}/gvfs`]) {
		assert.ok(filesystem.denyRead.some(entry => entry.path === path));
	}
});
