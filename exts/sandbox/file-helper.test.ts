import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

const HELPER = fileURLToPath(new URL("./file-helper.mjs", import.meta.url));
const SENTINEL = "\n__PI_SANDBOX_HELPER_RESULT__\n";

type HelperResponse =
	| { ok: true; result: { content: Array<{ type: string; text?: string }>; details: unknown; isError: boolean } }
	| { ok: false; error: string };

function runHelper(request: unknown): Promise<HelperResponse> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [HELPER], { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => { stdout += chunk; });
		child.stderr.on("data", (chunk: string) => { stderr += chunk; });
		child.on("error", reject);
		child.on("close", () => {
			const at = stdout.lastIndexOf(SENTINEL);
			if (at === -1) return reject(new Error(`no result sentinel. stderr: ${stderr.slice(-500)}`));
			resolve(JSON.parse(stdout.slice(at + SENTINEL.length).trim()) as HelperResponse);
		});
		child.stdin.end(`${JSON.stringify(request)}\n`);
	});
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi-sandbox-helper-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const request = (dir: string, tool: string, args: Record<string, unknown>, packageDir = getPackageDir()) => ({
	packageDir, tool, cwd: dir, args, autoResizeImages: true, model: { id: "fixture-model", input: ["text"] },
});

test("helper runs read, write and edit from the installed Pi tool modules", async () => {
	await withTempDir(async (dir) => {
		const note = join(dir, "note.txt");
		await writeFile(note, "helper read works\n");
		const read = await runHelper(request(dir, "read", { path: note }));
		assert.ok(read.ok);
		assert.match(read.result.content.map((b) => b.text ?? "").join("\n"), /helper read works/);

		const out = join(dir, "out.txt");
		const write = await runHelper(request(dir, "write", { path: out, content: "persisted" }));
		assert.ok(write.ok);
		assert.equal(await readFile(out, "utf8"), "persisted");

		const edit = await runHelper(request(dir, "edit", { path: out, edits: [{ oldText: "persisted", newText: "edited" }] }));
		assert.ok(edit.ok);
		assert.equal(await readFile(out, "utf8"), "edited");
		assert.match(String((edit.result.details as { diff?: string }).diff), /edited/);
	});
});

test("helper reports native tool errors and rejects bad requests visibly", async () => {
	await withTempDir(async (dir) => {
		const missing = await runHelper(request(dir, "read", { path: join(dir, "missing.txt") }));
		assert.ok(!missing.ok);
		assert.match(missing.error, /ENOENT|no such file/i);

		const unknown = await runHelper(request(dir, "rm", {}));
		assert.ok(!unknown.ok && /unknown tool/.test(unknown.error));

		const layout = await runHelper(request(dir, "read", { path: "x" }, join(dir, "no-such-package")));
		assert.ok(!layout.ok && /unsupported Pi runtime layout/.test(layout.error));

		const malformed = await runHelper("not json");
		assert.ok(!malformed.ok && /invalid helper request/.test(malformed.error));
	});
});
