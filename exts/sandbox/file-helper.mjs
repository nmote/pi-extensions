#!/usr/bin/env node
// One-shot filesystem tool helper. Runs one built-in Pi tool from the
// installed package's tool modules (not the public index), with the request
// on stdin as JSON and the result on stdout after a sentinel. One process
// per invocation.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Keep in sync with files.ts.
const RESULT_SENTINEL = "__PI_SANDBOX_HELPER_RESULT__";

const TOOLS = {
	read: ["read", "createReadToolDefinition", { autoResizeImages: true }],
	write: ["write", "createWriteToolDefinition"],
	edit: ["edit", "createEditToolDefinition"],
	ls: ["ls", "createLsToolDefinition"],
	find: ["find", "createFindToolDefinition"],
	grep: ["grep", "createGrepToolDefinition"],
};

function emit(payload) {
	process.stdout.write(`\n${RESULT_SENTINEL}\n${JSON.stringify(payload)}\n`);
}

function fail(error) {
	emit({ ok: false, error: error instanceof Error ? error.message : String(error) });
	process.exitCode = 1;
}

async function main() {
	// Require existing rg/fd; never download tools here.
	process.env.PI_OFFLINE = "1";
	let request;
	try {
		request = JSON.parse(readFileSync(0, "utf8"));
	} catch (error) {
		return fail(new Error(`invalid helper request: ${error instanceof Error ? error.message : String(error)}`));
	}
	const { packageDir, tool, cwd, args, autoResizeImages, model } = request ?? {};
	if (typeof packageDir !== "string" || typeof tool !== "string" || typeof cwd !== "string" || !args || typeof args !== "object") {
		return fail(new Error("invalid helper request fields"));
	}
	const spec = TOOLS[tool];
	if (!spec) return fail(new Error(`unknown tool: ${tool}`));
	const modulePath = join(packageDir, "dist", "core", "tools", `${spec[0]}.js`);
	if (!existsSync(modulePath)) {
		return fail(new Error(`unsupported Pi runtime layout: missing ${modulePath}`));
	}
	let mod;
	try {
		mod = await import(pathToFileURL(modulePath).href);
	} catch (error) {
		return fail(new Error(`cannot load ${modulePath}: ${error instanceof Error ? error.message : String(error)}`));
	}
	try {
		const factory = mod[spec[1]];
		const definition = tool === "read"
			? factory(cwd, { autoResizeImages: autoResizeImages ?? true })
			: factory(cwd);
		const ctx = { cwd, ...(model && typeof model.id === "string" ? { model: { id: model.id, input: model.input } } : {}) };
		const result = await definition.execute("sandbox-helper", args, undefined, undefined, ctx);
		emit({
			ok: true,
			result: {
				content: result.content,
				details: result.details === undefined ? null : result.details,
				structuredContent: result.structuredContent === undefined ? null : result.structuredContent,
				isError: result.isError === true,
			},
		});
	} catch (error) {
		fail(error);
	}
}

main().catch(fail);
