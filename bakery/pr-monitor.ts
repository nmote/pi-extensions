import type { BacklogStore, StoreSnapshot } from "../exts/backlog/store.ts";
import { GitHubAuth, GitHubLimit, githubPage, lookup } from "./github.ts";
import { type Entry, type Lookup, outstanding, refreshPRs } from "./prs.ts";
import { plain } from "./display.ts";

const interval = 120_000;

export class PRMonitor {
	entries: Entry[] = [];
	refreshed?: number;
	error?: string;
	authFailed = false;
	cooldown = 0;
	private backoff = interval;
	private next = 0;
	private running?: Promise<void>;
	private cancel?: AbortController;
	private stopped = false;

	constructor(private store: BacklogStore, private changed: () => void, private fetch?: Lookup) {}

	get refreshing() { return !!this.running; }

	stop() {
		this.stopped = true;
		this.cancel?.abort();
		return this.running;
	}

	tick(snapshot: StoreSnapshot) {
		const pending = outstanding(snapshot);
		if (!pending.length) {
			this.cancel?.abort();
			this.clear();
		} else if (!this.running && Date.now() >= this.next) return this.start(snapshot, pending);
	}

	private clear() {
		this.entries = [];
		this.refreshed = this.error = undefined;
		this.next = 0;
	}

	refresh() { return this.start(); }

	private start(snapshot?: StoreSnapshot, pending?: Entry[]) {
		if (this.stopped || this.cancel?.signal.aborted || Date.now() < this.cooldown) return this.running;
		this.next = Date.now() + interval;
		if (this.running) return this.running;
		this.cancel = new AbortController();
		const { signal } = this.cancel;
		this.running = this.run(signal, snapshot, pending).catch(error => {
			if (!signal.aborted) this.error = `Refresh failed · stale: ${plain(String(error))}`;
		}).finally(() => {
			this.running = this.cancel = undefined;
			this.changed();
		});
		return this.running;
	}

	private async run(signal: AbortSignal, snapshot?: StoreSnapshot, pending?: Entry[]) {
		snapshot ??= await this.store.load();
		signal.throwIfAborted();
		pending ??= outstanding(snapshot);
		if (!pending.length) return this.clear();

		let limited: GitHubLimit | undefined, secondary = false, auth = false, success = false;
		const limit = (error: GitHubLimit) => {
			limited = error;
			secondary ||= error.kind === "secondary";
			const until = error.until ?? Date.now() + (error.kind === "secondary" ? this.backoff : interval);
			this.cooldown = Math.max(this.cooldown, until);
		};
		const page = githubPage(limit);
		const fetch: Lookup = this.fetch ?? ((ref, signal) => lookup(ref, (...args) => {
			if (limited) throw limited;
			return page(...args);
		}, signal));
		const entries = await refreshPRs(this.store, snapshot, pending, this.entries, signal, async (ref, signal) => {
			if (limited) throw limited;
			try {
				const status = await fetch(ref, signal);
				success = true;
				return status;
			} catch (error) {
				if (error instanceof GitHubLimit && error !== limited) limit(error);
				if (error instanceof GitHubAuth) this.authFailed = auth = true;
				throw error;
			}
		});
		if (secondary) this.backoff *= 2;
		else if (success) this.backoff = interval;
		if (signal.aborted) return;
		if (!auth && success) this.authFailed = false;
		this.entries = entries;
		this.error = undefined;
		if (success) this.refreshed = Date.now();
	}
}
