import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPolicy, validatePolicy, type Roots } from "./policy.ts";

const empty: Roots = { readRoots: [], writeRoots: [] };
function fixture(t: { after(fn: () => void): void }) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-policy-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const cwd = join(home, "project");
	mkdirSync(cwd);
	return { home, cwd, auto: empty, runtime: empty, grants: empty, config: { enabled: true, ...empty, denyReadRoots: [] }, platform: "darwin" as const };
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
	assert.deepEqual(deny(options.cwd).filesystem.denyWrite, []);
	assert.throws(() => deny("..private"), /nested sandbox denial/);
	assert.throws(() => deny("outer/inner"), /nested sandbox denial/);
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
