import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { SupervisorMcpHost, type SupervisorToolHandlers } from "./supervisor-mcp.ts";

let failures = 0;
function check(name: string, condition: boolean): void {
	if (condition) console.log(`  ok  ${name}`);
	else {
		failures++;
		console.error(`FAIL  ${name}`);
	}
}

let received: Parameters<SupervisorToolHandlers["requestHumanReview"]>[0] | undefined;
const host = new SupervisorMcpHost({
	async requestHumanReview(args) {
		if (args.justification === "fail") throw new Error("No rejected call");
		received = args;
		return "Approved once.";
	},
});
const { socketPath, token } = await host.start();

{
	const envConfig = host.mcpServerConfigEnv(socketPath, "helper-token");
	const parsed = JSON.parse(envConfig.VIBE_MCP_SERVERS);
	check("config-env form declares the supervisor server with a year-long tool timeout",
		parsed[0]?.transport === "stdio" && parsed[0]?.name === "pi-supervisor"
		&& parsed[0]?.tool_timeout_sec === 365 * 24 * 3600
		&& parsed[0]?.env?.PI_VIBE_CONTROL_SOCKET === socketPath && parsed[0]?.env?.PI_VIBE_RUN_TOKEN === "helper-token"
		&& Array.isArray(parsed[0]?.args) && parsed[0]?.args[0]?.endsWith("supervisor-mcp.mjs"));
}

async function withHelper(helperToken: string, run: (request: (method: string, params?: unknown) => Promise<any>) => Promise<void>): Promise<void> {
	const config = host.mcpServerConfig(socketPath, helperToken);
	const child = spawn(config.command, config.args, {
		env: Object.fromEntries(config.env.map(({ name, value }) => [name, value])),
		stdio: ["pipe", "pipe", "ignore"],
	});
	const closed = once(child, "close");
	child.stdin.on("error", () => {});
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
	const responses = lines[Symbol.asyncIterator]();
	let id = 0;
	try {
		await run(async (method, params) => {
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
			const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
			try {
				const line = await responses.next();
				if (line.done) throw new Error(`MCP helper stopped before responding to ${method}`);
				const response = JSON.parse(line.value);
				if (response.id !== id) throw new Error(`Unexpected response for ${method}`);
				return response;
			} finally {
				clearTimeout(timer);
			}
		});
	} finally {
		child.stdin.end();
		await closed;
		lines.close();
	}
}

const args = { justification: "Needed" };
const call = { name: "request_human_review", arguments: args };
try {
	check("control socket and directory have private modes", (statSync(socketPath).mode & 0o777) === 0o600
		&& (statSync(dirname(socketPath)).mode & 0o777) === 0o700);
	await withHelper(token, async (request) => {
		const initialized = await request("initialize", { protocolVersion: "2025-03-26" });
		check("MCP initialize echoes protocol version and advertises tools", initialized.result?.protocolVersion === "2025-03-26"
			&& initialized.result?.serverInfo?.name === "pi-supervisor" && !!initialized.result?.capabilities?.tools);
		const listing = await request("tools/list");
		const tools = listing.result?.tools;
		check("MCP exposes human review only", tools?.length === 1 && tools[0].name === "request_human_review");
		const review = tools?.find((tool: { name: string }) => tool.name === "request_human_review");
		check("review schema takes only the justification", review?.inputSchema?.additionalProperties === false
			&& Object.keys(review.inputSchema.properties).join(",") === "justification"
			&& review.inputSchema.required.join(",") === "justification");
		const response = await request("tools/call", call);
		check("human review arguments and result round-trip", JSON.stringify(received) === JSON.stringify(args)
			&& response.result?.content?.[0]?.text === "Approved once.");
		received = undefined;
		const extra = await request("tools/call", { name: "request_human_review", arguments: { justification: "Needed", tool: "bash" } });
		check("the removed tool field is rejected without dispatching", extra.error?.code === -32602 && received === undefined);
		const missing = await request("tools/call", { name: "request_human_review", arguments: { justification: "fail" } });
		check("host handler failures become MCP tool errors", missing.result?.isError === true
			&& missing.result?.content?.[0]?.text === "Supervisor tool failed");
	});
	await withHelper("wrong-token", async (request) => {
		received = undefined;
		const response = await request("tools/call", call);
		check("wrong token returns a tool error without dispatching", response.result?.isError === true && received === undefined);
	});
} finally {
	await host.stop();
}
check("host stop removes socket and private directory", !existsSync(socketPath) && !existsSync(dirname(socketPath)));

const temp = mkdtempSync(join(tmpdir(), "pi-vibe-socket-test-"));
const oldTmp = process.env.TMPDIR;
try {
	const longTmp = join(temp, "é".repeat(32));
	mkdirSync(longTmp);
	process.env.TMPDIR = longTmp;
	const fallback = await host.start();
	check("an oversized temporary socket path falls back to /tmp", fallback.socketPath.startsWith("/tmp/pi-v-")
		&& Buffer.byteLength(fallback.socketPath) <= 100);
} finally {
	await host.stop();
	if (oldTmp === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = oldTmp;
	rmSync(temp, { recursive: true, force: true });
}

if (failures) process.exitCode = 1;
