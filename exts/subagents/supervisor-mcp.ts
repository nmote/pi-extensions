import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const SUPERVISOR_SERVER_NAME = "pi-supervisor";
/**
 * Tool-call timeout for the supervisor MCP server. Vibe defaults MCP tool calls to
 * 60s, which would kill long-pending escalations; set it to a year so a human can
 * answer an escalation prompt after an arbitrarily long time.
 */
export const SUPERVISOR_TOOL_TIMEOUT_SEC = 365 * 24 * 3600;
export const SUPERVISOR_REVIEW_TOOL = "request_human_review";

export interface SupervisorToolHandlers {
	requestHumanReview(args: { justification: string }): Promise<string>;
}

export class SupervisorMcpHost {
	private directory?: string;
	private server?: Server;
	private readonly connections = new Set<Socket>();
	private starting?: Promise<{ socketPath: string; token: string }>;
	private stopping?: Promise<void>;

	constructor(private readonly handlers: SupervisorToolHandlers) {}

	start(): Promise<{ socketPath: string; token: string }> {
		if (this.stopping) return Promise.reject(new Error("Supervisor MCP host is stopping"));
		return this.starting ??= this.listen();
	}

	private async listen(): Promise<{ socketPath: string; token: string }> {
		let directory = await mkdtemp(join(tmpdir(), "pi-vibe-"));
		let socketPath = join(directory, "control.sock");
		if (Buffer.byteLength(socketPath) > 100) {
			await rm(directory, { recursive: true, force: true });
			directory = await mkdtemp(join("/tmp", "pi-v-"));
			socketPath = join(directory, "control.sock");
			if (Buffer.byteLength(socketPath) > 100) {
				await rm(directory, { recursive: true, force: true });
				throw new Error("Supervisor MCP socket path exceeds 100 bytes even under /tmp");
			}
		}
		this.directory = directory;
		const token = randomUUID();
		const server = createServer((socket) => this.connect(socket, token));
		this.server = server;
		try {
			await chmod(directory, 0o700);
			await new Promise<void>((resolve, reject) => {
				server.on("error", reject);
				server.listen(socketPath, resolve);
			});
			await chmod(socketPath, 0o600);
			return { socketPath, token };
		} catch {
			await this.cleanup();
			throw new Error("Could not start supervisor MCP host");
		}
	}

	mcpServerConfig(socketPath: string, token: string): { name: string; command: string; args: string[]; env: { name: string; value: string }[] } {
		if (!/^(node|bun)(\.exe)?$/.test(basename(process.execPath))) {
			throw new Error("vibe backend needs a Node.js/Bun runtime to host the supervisor MCP helper");
		}
		return {
			name: SUPERVISOR_SERVER_NAME,
			command: process.execPath,
			args: [fileURLToPath(new URL("./supervisor-mcp.mjs", import.meta.url))],
			env: [
				{ name: "PI_VIBE_CONTROL_SOCKET", value: socketPath },
				{ name: "PI_VIBE_RUN_TOKEN", value: token },
			],
		};
	}

	/**
	 * Config-layer form of the supervisor server as a VIBE_MCP_SERVERS env var. Pi must
	 * NOT also pass the server in session/new mcpServers: session-passed servers land in
	 * Vibe's overrides layer, which outranks the environment layer and would reset
	 * tool_timeout_sec to the 60s default per name. Via the env config layer the server
	 * keeps SUPERVISOR_TOOL_TIMEOUT_SEC, so escalations can pend indefinitely.
	 */
	mcpServerConfigEnv(socketPath: string, token: string): Record<string, string> {
		const config = this.mcpServerConfig(socketPath, token);
		return {
			VIBE_MCP_SERVERS: JSON.stringify([{
				transport: "stdio",
				name: config.name,
				command: config.command,
				args: config.args,
				env: Object.fromEntries(config.env.map((variable) => [variable.name, variable.value])),
				tool_timeout_sec: SUPERVISOR_TOOL_TIMEOUT_SEC,
			}]),
		};
	}

	stop(): Promise<void> {
		return this.stopping ??= this.stopAfterStart();
	}

	private async stopAfterStart(): Promise<void> {
		try {
			await this.starting?.catch(() => {});
			await this.cleanup();
		} finally {
			this.starting = undefined;
			this.stopping = undefined;
		}
	}

	private async cleanup(): Promise<void> {
		const closed = this.server?.listening ? new Promise<void>((resolve) => this.server!.close(() => resolve())) : undefined;
		for (const socket of this.connections) socket.destroy();
		await closed;
		if (this.directory) await rm(this.directory, { recursive: true, force: true });
		this.directory = undefined;
		this.server = undefined;
	}

	private connect(socket: Socket, token: string): void {
		this.connections.add(socket);
		socket.on("error", () => socket.destroy());
		socket.once("close", () => this.connections.delete(socket));
		const lines = createInterface({ input: socket, crlfDelay: Infinity });
		lines.on("error", () => socket.destroy());
		lines.once("line", (line) => {
			lines.close();
			void this.dispatch(line, token, socket);
		});
	}

	private async dispatch(line: string, token: string, socket: Socket): Promise<void> {
		let id: string | number | null = null;
		const send = (response: Record<string, unknown>) => {
			if (socket.writable) socket.end(`${JSON.stringify({ jsonrpc: "2.0", id, ...response })}\n`);
		};
		const error = (code: number, message: string) => send({ error: { code, message } });
		let request: any;
		try { request = JSON.parse(line); } catch { return error(-32700, "Parse error"); }
		if (typeof request?.id === "string" || typeof request?.id === "number") id = request.id;
		if (request?.jsonrpc !== "2.0" || id === null || typeof request.method !== "string") return error(-32600, "Invalid request");
		if (request.method !== "tools/call") return error(-32601, "Method not found");
		if (request.params?.token !== token) return error(-32602, "Invalid supervisor token");
		const { name, arguments: args } = request.params;
		if (name !== SUPERVISOR_REVIEW_TOOL) return error(-32601, "Unknown supervisor tool");
		if (!args || typeof args !== "object" || Array.isArray(args)
			|| typeof args.justification !== "string" || Array.from(args.justification).length > 2000
			|| Object.keys(args).some((key) => key !== "justification")) {
			return error(-32602, "Invalid tool arguments");
		}
		try {
			const text = await this.handlers.requestHumanReview(args);
			send({ result: { content: [{ type: "text", text }] } });
		} catch {
			error(-32603, "Supervisor tool failed");
		}
	}
}
