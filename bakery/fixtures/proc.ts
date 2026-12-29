import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

export const visiblePids = new Set([process.pid]);

// Unrelated processes such as ssh-agent can deny cwd inspection, which must
// block real cleanup. Give each test process a private view of /proc instead.
if (process.platform === "linux") {
	fs.readdirSync = new Proxy(fs.readdirSync, {
		apply(target, receiver, args) {
			if (args[0] === "/proc") return Array.from(visiblePids, String);
			return Reflect.apply(target, receiver, args);
		},
	});
	syncBuiltinESMExports();
}
