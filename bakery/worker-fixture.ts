import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const arg = (name: string) => process.argv[process.argv.indexOf(name) + 1];
const sessionFile = arg("--session");
const { id: sessionId } = JSON.parse(readFileSync(sessionFile, "utf8"));
const output = (event: object) => console.log(JSON.stringify(event));
const ui = (fields: object) => output({ type: "extension_ui_request", ...fields });
const notify = (type: string) => ui({ method: "notify", message: `bakery:${JSON.stringify({ type })}` });
let active = false;
for await (const line of createInterface({ input: process.stdin })) {
	const { type, id, message, cancelled, streamingBehavior } = JSON.parse(line);
	appendFileSync("commands", `${message ?? type}\n`);
	const reply = (data?: object) => output({ type: "response", id, success: true, data });
	if (type === "get_state") {
		if (active && sessionId === "unresponsive") continue;
		if (!active && sessionId !== "missing") notify("ready");
		reply({ sessionId, model: { id: "test" }, sessionFile: sessionId === "wrong-file" ? join(arg("--session-dir"), "other.jsonl") : sessionFile });
	} else if (type === "prompt" && message.startsWith("/")) {
		ui({ method: "setStatus", statusKey: "autonomous", statusText: message === "/autonomous" ? "armed" : undefined });
		if (message === "/pause" && sessionId === "pause-idle") output({ type: "agent_settled" });
		reply({ disposition: "handled" });
	} else if (type === "prompt" && streamingBehavior === "steer") {
		if (!existsSync(join(process.env.BAKERY_RUN_DIR!, "paused"))) throw new Error("Missing run pause");
		reply({ disposition: sessionId === "pause-idle" ? "started" : "queued" });
		output({ type: "message_end", message: { role: "user", content: message } });
		appendFileSync("commands", "settling\n");
		output({ type: "agent_settled" });
	} else if (type === "prompt") {
		active = true;
		reply({ disposition: "started" });
		output({ type: "agent_start" });
		if (sessionId === "dialog") ui({ method: "confirm", id: "unexpected" });
		if (sessionId === "settle") output({ type: "agent_settled" });
		if (sessionId === "bash-crash") {
			const child = spawnSync(process.execPath, ["--import", "tsx", "worker.test.ts", "bash-crash", process.cwd()], {
				cwd: import.meta.dirname, timeout: 10_000, stdio: ["ignore", "ignore", "inherit"],
			});
			if (child.signal !== "SIGKILL") process.exit(1);
			notify("finished");
			output({ type: "agent_settled" });
		}
		if (sessionId === "exit") process.exit(0);
	} else if (type === "extension_ui_response") {
		if (!cancelled || id !== "unexpected") process.exit(1);
		notify("finished");
		output({ type: "agent_settled" });
	} else if (type === "compact") {
		if (sessionId === "pause-idle") output({ type: "response", id, success: false, error: "No compaction model" });
		else reply({ summary: "Work in progress" });
	} else if (type === "steer") {
		reply({ disposition: "queued" });
		output({ type: "agent_settled" });
	} else reply();
}
// Simulate a worker stuck during stdin EOF cleanup after its supervisor crashed.
if (sessionId === "survivor") setTimeout(() => {}, 15_000);
