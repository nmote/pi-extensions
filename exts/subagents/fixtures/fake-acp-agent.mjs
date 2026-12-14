import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = process.env.FAKE_ACP_SCENARIO ? JSON.parse(readFileSync(process.env.FAKE_ACP_SCENARIO, "utf8")) : {};
const logPath = process.env.FAKE_ACP_LOG;
const sessionId = "fake-vibe-session";
const aliases = scenario.aliases ?? ["mistral-large-4-0", "mistral-medium-latest"];
const select = (id, values) => ({ id, category: id, type: "select", currentValue: values[0], options: values.map((value) => ({ value, name: value })) });
const configOptions = scenario.configOptions ?? [
	select("mode", ["ask", "accept-edits", "smart-approve", "auto-approve"]),
	select("model", aliases),
	{ ...select("thinking", ["low", "medium", "high"]), category: "thought_level" },
];
const script = scenario.script ?? [
	{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fake done" } } },
	{ stopReason: "end_turn" },
];
let prompt;
let finishLoad;
let nextRequestId = 0;

function log(value) {
	if (logPath) appendFileSync(logPath, `${JSON.stringify(value)}\n`);
}
function send(value) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
}
function finish(stopReason, usage) {
	send({ id: prompt.id, result: { stopReason, usage } });
	prompt = undefined;
}
function advance() {
	if (prompt.cancelled) return finish("cancelled", scenario.cancelUsage);
	while (prompt.step < script.length) {
		const step = script[prompt.step++];
		if (step.update) send({ method: "session/update", params: { sessionId, update: step.update } });
		if (step.permission) {
			const permissionRequest = {
				sessionId,
				toolCall: { toolCallId: step.permission.toolCallId ?? "fake-tool-call" },
				options: step.permission.options ?? [
					{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
					{ optionId: "reject_once", name: "Reject once", kind: "reject_once" },
				],
			};
			const id = `permission-${++nextRequestId}`;
			prompt.request = { id, permissionRequest };
			return send({ id, method: "session/request_permission", params: permissionRequest });
		}
		if (step.elicitation) {
			const id = `elicitation-${++nextRequestId}`;
			prompt.request = { id };
			return send({ id, method: "elicitation/create", params: { sessionId, ...step.elicitation } });
		}
		if (step.error) {
			send({ id: prompt.id, error: step.error });
			prompt = undefined;
			return;
		}
		if (step.stopReason) return finish(step.stopReason, step.usage);
	}
	finish("end_turn");
}

function receive(line) {
	const { id, method, params, result } = JSON.parse(line);
	const respond = (value) => send({ id, result: value });
	const error = (code, message) => send({ id, error: { code, message } });
	switch (method) {
		case "initialize":
			log({ env: {
				VIBE_ACP_LOGGING_ENABLED: process.env.VIBE_ACP_LOGGING_ENABLED ?? null,
				PI_SESSION_CUSTOM: process.env.PI_SESSION_CUSTOM ?? null,
				VIBE_SKILL_PATHS: process.env.VIBE_SKILL_PATHS,
				VIBE_MCP_SERVERS: process.env.VIBE_MCP_SERVERS ?? null,
			} });
			return respond({ protocolVersion: scenario.protocolVersion ?? 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } });
		case "session/load":
			log({ loadSessionId: params.sessionId });
			if (scenario.loadError) return error(-32602, scenario.loadError);
			if (scenario.loadPermission) {
				finishLoad = () => respond({ configOptions });
				return send({ id: "load-permission", method: "session/request_permission", params: {
					sessionId, toolCall: { toolCallId: "load-tool" },
					options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
				} });
			}
			return respond({ configOptions });
		case "session/new":
			log({ newSessionSystemPrompt: params.systemPrompt ?? null });
			return respond({ sessionId, configOptions });
		case "session/set_config_option": {
			const { configId, value } = params;
			log({ configId, value });
			if (configId === "model" && !aliases.includes(value)) {
				return error(-32602, `Unknown model: ${value}. Available: ${aliases.join(", ")}`);
			}
			const config = configOptions.find((option) => option.id === configId);
			if (config && configId !== scenario.ignoreConfigId) {
				const thinking = scenario.modelThinking?.[value];
				if (config.category === "model" && config.currentValue !== value && thinking !== undefined) {
					configOptions.find((option) => option.id === "thinking").currentValue = thinking;
				}
				config.currentValue = value;
			}
			return respond({ configOptions });
		}
		case "session/prompt":
			log({ promptText: (params.prompt ?? []).map((part) => part.text ?? "").join("\n") });
			prompt = { id, step: 0 };
			return advance();
		case "session/cancel":
			if (prompt) {
				prompt.cancelled = true;
				if (!prompt.request) finish("cancelled", scenario.cancelUsage);
			}
			return;
		case "session/close": return respond({});
		case undefined:
			if (id === "load-permission" && finishLoad) {
				log({ loadOutcome: result?.outcome });
				finishLoad();
				finishLoad = undefined;
				return;
			}
			if (prompt?.request?.id === id && prompt?.request) {
				const { permissionRequest } = prompt.request;
				log(permissionRequest ? { permissionRequest, outcome: result?.outcome } : { elicitationResult: result });
				prompt.request = undefined;
				advance();
			}
			return;
		default: return error(-32601, "Method not found");
	}
}

if (scenario.termUsage) process.on("SIGTERM", () => {
	const usage = { sessionUpdate: "usage_update", ...scenario.termUsage };
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: usage } })}\n`, () => process.exit(0));
});
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", receive);
