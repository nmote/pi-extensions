import { parentPort } from "node:worker_threads";
import { backlogDir, BacklogStore } from "../exts/backlog/store.ts";
import { Bakery } from "./app.ts";
import { DashboardModel } from "./dashboard.ts";
import type { Interest, Request, Response } from "./display.ts";
import { ensurePolicyFile } from "./policy.ts";

const port = parentPort!;
const send = (message: Response) => port.postMessage(message);
ensurePolicyFile();
const app = new Bakery(new BacklogStore(backlogDir()));
const model = new DashboardModel(app);
let interest: Interest = { tab: "Tasks", expanded: [] };
let generation = 0;
let ready = false;
let stopping = false;
let timer: NodeJS.Timeout | undefined;
const pending = new Set<Promise<void>>();

function publish() {
	clearTimeout(timer);
	timer = undefined;
	if (!ready || stopping) return;
	const frame = model.frame(interest);
	interest.key = frame.selected?.key;
	send({ kind: "frame", generation, frame });
}

function schedule() {
	if (ready && !stopping) timer ??= setTimeout(publish, 50);
}
const unsubscribe = app.subscribe(schedule);

function stop(error?: unknown) {
	if (error !== undefined) send({ kind: "fatal", error: String(error) });
	if (stopping) return;
	stopping = true;
	unsubscribe();
	clearTimeout(timer);
	void Promise.allSettled([app.quit(), ...pending]).then(results => {
		for (const result of results) if (result.status === "rejected") send({ kind: "fatal", error: String(result.reason) });
		send({ kind: "stopped" });
		port.close();
	});
}

process.on("uncaughtException", stop);
process.on("unhandledRejection", stop);
port.on("message", (request: Request) => {
	if (stopping) return;
	if (request.kind === "stop") return stop();
	if (request.kind === "interest") {
		interest = request.interest;
		generation = request.generation;
		return schedule();
	}
	const { command, id } = request;
	const work = model.command(command).then(
		sources => send({ kind: "result", id, sources }),
		error => send({ kind: "result", id, error: error instanceof Error ? error.message : String(error) }),
	).finally(() => { pending.delete(work); schedule(); });
	pending.add(work);
});

app.start().then(() => { ready = true; publish(); }).catch(stop);
