import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import "../../bakery/fixtures/proc.ts";
import { injectBlocked } from "../../bakery/fixtures/blocked.ts";
import { repoLabel } from "../backlog/repo.ts";
import { BacklogStore, formatItem } from "../backlog/store.ts";
import { mutateTask } from "../backlog/task.ts";
import { checkout } from "../bakery/local.ts";
import { cleanup } from "./cleanup.ts";
import { provision, repository } from "./git.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-cleanup-")));
const root = join(dir, "repo");
const store = new BacklogStore(join(dir, "items"));
const id = "abc123";
Object.assign(process.env, { PI_BACKLOG_DIR: store.dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test",
	GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org" });

async function select(confirm: (title: string) => boolean | Promise<boolean>) {
	const messages: string[] = [];
	const ctx = {
		mode: "tui", cwd: root,
		sessionManager: { getSessionDir: () => dir, getSessionFile: () => undefined },
		ui: {
			confirm,
			notify: (message: string) => messages.push(message),
			custom: (build: (tui: unknown, theme: unknown, kb: unknown, done: unknown) => { handleInput(data: string): void }) => {
				let result: unknown = [];
				const menu = build({ requestRender() {} }, {}, { matches: (data: string, key: string) => data === key }, (value: unknown) => { result = value; });
				menu.handleInput(" ");
				menu.handleInput("tui.select.confirm");
				return result;
			},
		},
	} as unknown as ExtensionCommandContext;
	await cleanup(ctx, await repository(root));
	return messages;
}

try {
	mkdirSync(root);
	const git = checkout(root);
	git("init", "-b", "main");
	writeFileSync(join(root, ".gitignore"), "build\n");
	git("add", ".gitignore");
	git("commit", "-m", "base");
	await store.commit(new Map([[id, formatItem({ id, title: id, status: "open", repos: [repoLabel(root, root)], body: "", created: "0", updated: "0" })]]), []);
	const { cwd, physical } = await provision(await repository(root), `#${id}`);
	const build = join(physical, "build");
	writeFileSync(build, "keep");
	const blocked = new Map<string, string>();
	const restore = injectBlocked(blocked);
	const conflicted = await select(title => {
		if (title.includes("unfinished")) blocked.set(id, "synthetic conflict");
		return true;
	}).finally(restore);
	assert.match(conflicted.join("\n"), /synthetic conflict/, "the final locked recheck reports the conflict");
	assert.ok(existsSync(cwd), "a conflict arriving after selection prevents release");
	await select(title => !title.includes("unfinished"));
	assert.ok(existsSync(cwd));
	const errors = await select(async () => {
		await mutateTask(store, id, item => { item.assignedTo = "bakery"; });
		return true;
	});
	assert.match(errors[0], /Task changed/);
	await select(() => assert.fail("Bakery work should not be selectable"));
	assert.ok(existsSync(cwd));
	await mutateTask(store, id, item => { delete item.assignedTo; });
	assert.deepEqual(await select(() => true), [`Released #${id}`]);
	assert.ok(!existsSync(cwd));
	assert.ok(existsSync(build));
	await select(title => !title.includes("ignored files"));
	assert.ok(existsSync(build));
	assert.deepEqual(await select(() => true), [`Removed ${physical}`]);
	assert.ok(!existsSync(physical));
} finally { rmSync(dir, { recursive: true, force: true }); }
