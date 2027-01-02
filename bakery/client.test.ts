import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { ProcessTerminal, stripTerminalSequences, TuiAltScreen } from "@earendil-works/pi-tui";
import { type BacklogItem, BacklogStore, formatItem } from "../exts/backlog/store.ts";
import { ask } from "../exts/backlog/threads.ts";
import { Client } from "./client.ts";
import type { Response } from "./display.ts";
import { Dashboard } from "./ui.ts";

const dir = await mkdtemp(join(tmpdir(), "bakery-client-"));
const store = new BacklogStore(join(dir, "backlog"));
const env = { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_BACKLOG_DIR: store.dir };
const url = new URL("./background.mjs", import.meta.url);
try {
	const item: BacklogItem = { id: "aaaaaa", title: "Bread", body: "Private backlog body", repos: [dir], status: "open", created: "0", updated: "0" };
	const thread = ask(item, "First?", "guidance_change");
	ask(item, "Second?", "guidance_change");
	await store.commit(new Map([[item.id, formatItem(item)]]), []);
	const gate = new Int32Array(new SharedArrayBuffer(4));
	const { port1, port2 } = new MessageChannel();
	const worker = new Worker(`
		const { workerData: { port, gate, url } } = require('node:worker_threads');
		port.once('message', () => {
			port.postMessage('blocking');
			Atomics.wait(gate, 0, 0, 10000);
			Atomics.store(gate, 0, 2);
		});
		import(url);
	`, { eval: true, env, workerData: { port: port2, gate, url: url.href }, transferList: [port2] });
	const client = new Client(worker);
	try {
		const tui = new TuiAltScreen(new class extends ProcessTerminal { get rows() { return 24; } }());
		tui.requestRender = () => {};
		const screen = new Dashboard(client, tui, () => {});
		const render = () => stripTerminalSequences(screen.render(90).join("\n"));
		await client.start();
		render();
		await screen.handleInput("\t");
		render();
		const signal = AbortSignal.timeout(10000);
		let stale: Response;
		do { [stale] = await once(worker, "message", { signal }); }
		while (stale.kind !== "frame" || !stale.frame.rows[0]?.question);
		assert(!JSON.stringify(stale).includes(item.body));
		assert.match(render(), /› .*First\?/);
		await screen.handleInput("?");
		render();
		const second = stale.frame.rows[1];
		const fallback = { ...stale.frame, rows: [second], selected: { key: second.key, detail: ["Fallback"] } };
		worker.emit("message", { ...stale, frame: fallback });
		render();
		worker.emit("message", { ...stale, frame: { ...fallback, rows: stale.frame.rows } });
		await screen.handleInput("\x1b");
		assert.match(render(), /› .*First\?[\s\S]*Loading…/);
		const prior = stale.generation;
		do { [stale] = await once(worker, "message", { signal }); }
		while (stale.kind !== "frame" || stale.generation === prior);
		assert.match(render(), /› .*First\?[\s\S]*First\?/);
		port1.postMessage("block");
		await once(port1, "message", { signal });
		await screen.handleInput("a");
		for (const key of "typing") void screen.handleInput(key);
		assert.match(render(), /typing/);
		for (const key of ["\x1b", "y", "j"]) await screen.handleInput(key);
		assert.match(render(), /› .*Second\?/);
		worker.emit("message", stale);
		assert.match(render(), /› .*Second\?[\s\S]*Loading…/);
		for (const key of ["\t", "\t"]) { await screen.handleInput(key); render(); }
		void screen.handleInput("r");
		await screen.handleInput("\t");
		assert.match(render(), /\[Tasks/);
		assert.equal(Atomics.compareExchange(gate, 0, 0, 1), 0);
		Atomics.notify(gate, 0);
		const write = client.command({ kind: "reply", id: item.id, thread: thread.id, version: 1, text: "Yes" });
		await Promise.all([write, client.quit()]);
		assert.equal((await store.load()).items.get(item.id)?.item.bakery?.threads?.[0].messages.at(-1)?.text, "Yes");
	} finally {
		port1.close();
		Atomics.store(gate, 0, 1);
		Atomics.notify(gate, 0);
		await client.quit();
	}
	const early = new Client(new Worker(url, { env }));
	await Promise.all([early.start(), early.quit()]);
	await writeFile(join(dir, "bakery.json"), "invalid");
	const broken = new Client(new Worker(url, { env }));
	await assert.rejects(broken.start(), /Cannot read/);
	await assert.rejects(broken.quit(), /Cannot read/);
} finally {
	await rm(dir, { recursive: true, force: true });
}
