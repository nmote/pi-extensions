import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const socketPath = process.env.PI_VIBE_CONTROL_SOCKET;
const token = process.env.PI_VIBE_RUN_TOKEN;
const sockets = new Set();
const string = { type: "string" };
const tools = [
	{
		name: "request_human_review",
		description: "Request human review of the last rejected tool call. Explain why it is needed without repeating its inputs.",
		inputSchema: {
			type: "object", additionalProperties: false, required: ["justification"],
			properties: { justification: { type: "string", maxLength: 2000 } },
		},
	},
];

function validArguments(schema, args) {
	return args && typeof args === "object" && !Array.isArray(args)
		&& schema.required.every((key) => Object.hasOwn(args, key))
		&& Object.entries(args).every(([key, value]) => {
			if (!Object.hasOwn(schema.properties, key)) return false;
			const field = schema.properties[key];
			return typeof value === "string" && (field.maxLength === undefined || Array.from(value).length <= field.maxLength);
		});
}

function call(name, args) {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		sockets.add(socket);
		const lines = createInterface({ input: socket, crlfDelay: Infinity });
		const fail = () => {
			reject(new Error("Supervisor connection closed"));
			socket.destroy();
		};
		socket.on("error", fail);
		lines.on("error", fail);
		socket.once("close", () => { sockets.delete(socket); fail(); });
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { token, name, arguments: args } })}\n`);
		});
		lines.once("line", (line) => {
			try {
				const response = JSON.parse(line);
				if (response?.jsonrpc !== "2.0" || response.id !== 1) throw new Error();
				if (typeof response.error?.message === "string") reject(new Error(response.error.message));
				else if (typeof response.result?.content?.[0]?.text === "string") resolve(response.result.content[0].text);
				else throw new Error();
			} catch {
				reject(new Error("Invalid supervisor response"));
			} finally {
				lines.close();
				socket.destroy();
			}
		});
	});
}

function send(response) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...response })}\n`);
}

async function receive(line) {
	let request;
	try { request = JSON.parse(line); } catch {
		return send({ id: null, error: { code: -32700, message: "Parse error" } });
	}
	const id = typeof request?.id === "string" || typeof request?.id === "number" ? request.id : null;
	const result = (value) => send({ id, result: value });
	const error = (code, message) => send({ id, error: { code, message } });
	if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") return error(-32600, "Invalid request");
	if (id === null) return;
	switch (request.method) {
		case "initialize": return result({
			protocolVersion: typeof request.params?.protocolVersion === "string" ? request.params.protocolVersion : "2025-06-18",
			capabilities: { tools: {} },
			serverInfo: { name: "pi-supervisor", version: "1.0.0" },
		});
		case "ping": return result({});
		case "tools/list": return result({ tools });
		case "tools/call": {
			if (!socketPath || !token) return error(-32603, "Supervisor connection is not configured");
			const { name, arguments: args } = request.params ?? {};
			const tool = tools.find((tool) => tool.name === name);
			if (!tool || !validArguments(tool.inputSchema, args)) return error(-32602, "Invalid tool name or arguments");
			try {
				const text = await call(name, args);
				return result({ content: [{ type: "text", text }] });
			} catch (err) {
				return result({ content: [{ type: "text", text: err.message }], isError: true });
			}
		}
		default: return error(-32601, "Method not found");
	}
}

const stdin = createInterface({ input: process.stdin, crlfDelay: Infinity });
stdin.on("line", receive);
stdin.once("close", () => { for (const socket of sockets) socket.destroy(); });
