import {
	createBashToolDefinition,
	createLocalBashOperations,
	type BashToolInput,
	type BashToolOptions,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

export interface BashJob {
	id: string;
	command: string;
	timeout?: number;
	startedAt: number;
	endedAt?: number;
	status: "running" | "completed" | "failed" | "timeout" | "cancelled";
	output: string;
	exitCode?: number;
}

type Callbacks = {
	start: (job: BashJob, toolCallId: string) => void;
	change: () => void;
	end: (job: BashJob) => void;
};

type ActiveJob = { job: BashJob; controller: AbortController; done: Promise<void> };
type ShellSettings = Pick<BashToolOptions, "shellPath" | "commandPrefix">;
const RECENT_JOBS = 32;

export class BashJobs {
	readonly #active = new Map<string, ActiveJob>();
	readonly #recent: BashJob[] = [];
	#closed = false;

	constructor(readonly callbacks: Callbacks, private nextId = 1) {}

	start(input: BashToolInput, toolCallId: string, ctx: ExtensionToolContext, settings: ShellSettings): BashJob {
		if (this.#closed) throw new Error("Background Bash is shutting down.");
		const { command, timeout } = input;
		const job: BashJob = { id: `b${this.nextId++}`, command, timeout, startedAt: Date.now(), status: "running", output: "" };
		const controller = new AbortController();
		const done = Promise.resolve().then(async () => {
			if (!this.#active.has(job.id)) return;
			await this.#run(job, toolCallId, ctx, settings, controller.signal);
			job.endedAt = Date.now();
			this.#active.delete(job.id);
			this.#recent.unshift(job);
			if (this.#recent.length > RECENT_JOBS) this.#recent.pop();
			try {
				this.callbacks.end({ ...job });
			} finally {
				this.callbacks.change();
			}
		});
		// An observer error must not become an unhandled rejection when nobody is waiting for the job.
		void done.catch(() => {});
		this.#active.set(job.id, { job, controller, done });
		try {
			this.callbacks.start({ ...job }, toolCallId);
			this.callbacks.change();
		} catch (error) {
			this.#active.delete(job.id);
			throw error;
		}
		return { ...job };
	}

	restore(jobs: readonly BashJob[]): void {
		const recent = jobs.filter((job) => job.status !== "running")
			.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
		this.#recent.splice(0, this.#recent.length, ...recent.slice(0, RECENT_JOBS));
	}

	status(): BashJob[] {
		return [...[...this.#active.values()].reverse().map(({ job }) => job), ...this.#recent].map((job) => ({ ...job }));
	}

	async cancel(id?: string): Promise<void> {
		const jobs = id === undefined ? [...this.#active.values()] : [this.#active.get(id)];
		for (const entry of jobs) entry?.controller.abort();
		const results = await Promise.allSettled(jobs.map((entry) => entry?.done));
		for (const result of results) {
			if (result.status === "rejected") throw result.reason;
		}
	}

	async shutdown(): Promise<void> {
		this.#closed = true;
		await this.cancel();
	}

	activeCount(): number {
		return this.#active.size;
	}

	async #run(job: BashJob, toolCallId: string, ctx: ExtensionToolContext, settings: ShellSettings, signal: AbortSignal) {
		const local = createLocalBashOperations(settings);
		let errorStatus: BashJob["status"] = "failed";
		const bash = createBashToolDefinition(ctx.cwd, {
			...settings,
			operations: {
				async exec(...args) {
					try {
						const result = await local.exec(...args);
						job.exitCode = result.exitCode ?? undefined;
						return result;
					} catch (error) {
						// Inspect the backend error, not command output or the formatted tool error.
						if (error instanceof Error && error.message === "aborted") errorStatus = "cancelled";
						else if (error instanceof Error && error.message.startsWith("timeout:")) errorStatus = "timeout";
						throw error;
					}
				},
			},
		});
		try {
			const result = await bash.execute(toolCallId, job, signal, (update) => {
				const snapshot = update.content[0];
				if (snapshot?.type === "text") job.output = snapshot.text;
			}, ctx);
			const content = result.content[0];
			if (content?.type === "text") job.output = content.text;
			job.status = result.isError ? "failed" : "completed";
		} catch (error) {
			job.status = errorStatus;
			job.output = error instanceof Error ? error.message : String(error);
		}
	}
}
