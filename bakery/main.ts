import { backlogDir, BacklogStore } from "../exts/backlog/store.ts";
import { Bakery } from "./app.ts";
import { ensurePolicyFile } from "./policy.ts";
import { runUI } from "./ui.ts";

if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 2) {
	console.error("Run bakery without arguments in an interactive terminal.");
	process.exitCode = 1;
} else {
	ensurePolicyFile();
	const app = new Bakery(new BacklogStore(backlogDir()));
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => void app.quit());
	await app.start();
	try {
		await runUI(app);
	} finally {
		await app.quit();
	}
}
