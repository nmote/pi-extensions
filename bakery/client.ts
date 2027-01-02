import { Worker } from "node:worker_threads";
import type { Command, Display, Frame, Interest, Request, Response } from "./display.ts";

function latch() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

export class Client implements Display {
	private interest: Interest = { tab: "Tasks", expanded: [] };
	private generation = 0;
	private current!: Frame;
	private serial = 0;
	private pending = new Map<number, (result: Extract<Response, { kind: "result" }>) => void>();
	private started = latch();
	private exited = latch();
	private failure?: Error;
	private stopped = false;
	stopping = false;
	changed?: () => void;

	constructor(private worker = new Worker(new URL("./background.mjs", import.meta.url))) {
		worker.on("message", (message: Response) => {
			switch (message.kind) {
				case "frame":
					if (message.generation !== this.generation || this.stopping) return;
					this.current = message.frame;
					this.started.resolve();
					this.changed?.();
					break;
				case "result":
					this.pending.get(message.id)?.(message);
					this.pending.delete(message.id);
					break;
				case "fatal": this.fail(new Error(message.error)); break;
				case "stopped": this.stopped = true; break;
			}
		});
		worker.on("error", error => this.fail(error));
		worker.on("exit", code => {
			if (code || !this.stopped || !this.stopping) this.fail(new Error(`Bakery thread exited unexpectedly (${code})`));
			this.started.resolve();
			this.exited.resolve();
		});
	}

	private fail(error: Error) {
		this.failure ??= error;
		for (const [id, resolve] of this.pending) resolve({ kind: "result", id, error: error.message });
		this.pending.clear();
		this.stop();
	}

	private send(message: Request) { this.worker.postMessage(message); }
	async start() { await this.started.promise; if (this.failure) throw this.failure; }

	frame(interest: Interest) {
		const prior = this.interest;
		// A modal can retain a selection while the worker falls back to another row.
		const resolved = this.current.selected?.key;
		const reappeared = !this.current.loading && interest.key !== resolved && this.current.rows.some(row => row.key === interest.key);
		if (!this.stopping && (interest.tab !== prior.tab || reappeared || (interest.key !== prior.key && interest.key !== resolved) ||
			interest.expanded.length !== prior.expanded.length || interest.expanded.some((id, i) => id !== prior.expanded[i]))) {
			this.interest = interest;
			this.send({ kind: "interest", generation: ++this.generation, interest });
			this.current = { ...this.current, loading: true, rows: prior.tab === interest.tab ? this.current.rows : [], selected: undefined };
		} else this.interest = interest;
		return this.current;
	}

	command(command: Command): ReturnType<Display["command"]> {
		return new Promise((resolve, reject) => {
			if (this.stopping) return reject(new Error("Bakery is stopping"));
			const id = ++this.serial;
			this.pending.set(id, result => result.error !== undefined ? reject(new Error(result.error)) : resolve(result.sources));
			this.send({ kind: "command", id, command });
		});
	}

	stop = () => {
		if (this.stopping) return;
		this.stopping = true;
		this.send({ kind: "stop" });
		this.changed?.();
	};

	async quit() {
		this.stop();
		await this.exited.promise;
		if (this.failure) throw this.failure;
	}
}
