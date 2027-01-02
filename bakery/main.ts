import { Client } from "./client.ts";
import { runUI } from "./ui.ts";

if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 2) {
	console.error("Run bakery without arguments in an interactive terminal.");
	process.exitCode = 1;
} else {
	const app = new Client();
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, app.stop);
	try {
		await app.start();
		if (!app.stopping) await runUI(app);
	} finally {
		await app.quit();
	}
}
