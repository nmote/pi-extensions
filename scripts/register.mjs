import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";

// Git preparation can inherit the global flag in a temporary checkout.
const prefix = process.env.npm_config_global_prefix;
if (process.env.npm_config_global === "true" && prefix) {
	const root = join(realpathSync(join(prefix, "lib/node_modules")), "pi-extensions");
	if (process.cwd() === root) execFileSync("pi", ["install", root], { stdio: "inherit" });
}
