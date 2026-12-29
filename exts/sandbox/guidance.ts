import { isAbsolute, normalize } from "node:path";
import { DynamicBorder, keyHint, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Loader, Text } from "@earendil-works/pi-tui";
import { GuidanceError, isGuidanceError } from "../shared/approval-guidance.ts";
import { realPathOf } from "../auto-approve/realpath.ts";
import { grantIdentity } from "./policy.ts";

export interface GuidanceGrants {
	readRoots: string[];
	writeRoots: string[];
}

/** Persisted paths are already resolved; do not resolve them against the current cwd. */
export function parseGuidanceGrants(value: unknown): GuidanceGrants | undefined {
	if (!value || typeof value !== "object") return undefined;
	const { readRoots, writeRoots } = value as Partial<GuidanceGrants>;
	const valid = (roots: unknown): roots is string[] => Array.isArray(roots) && roots.every((path) =>
		typeof path === "string" && isAbsolute(path) && !path.includes("\0") && normalize(path) === path);
	if (!valid(readRoots) || !valid(writeRoots)) return undefined;
	const writes = new Set(writeRoots);
	return { readRoots: [...new Set(readRoots)].filter((path) => !writes.has(path)), writeRoots: [...writes] };
}

export type InferGrants = (ctx: ExtensionContext, text: string, signal: AbortSignal) => Promise<GuidanceGrants>;

async function inferWithProgress(ctx: ExtensionContext, text: string, signal: AbortSignal, infer: InferGrants): Promise<GuidanceGrants> {
	if (ctx.mode !== "tui") return infer(ctx, text, signal);
	const result = await ctx.ui.custom<GuidanceGrants | { error: unknown } | undefined>((tui, theme, keys, done) => {
		const controller = new AbortController();
		const combined = AbortSignal.any([signal, controller.signal]);
		const border = new DynamicBorder(s => theme.fg("border", s));
		const hint = new Text(keyHint("tui.select.cancel", "cancel"), 1, 0);
		const loader = new Loader(tui, s => theme.fg("accent", s), s => s, "Inferring sandbox permissions…");
		const cancel = () => done(undefined);
		combined.addEventListener("abort", cancel, { once: true });
		if (combined.aborted) queueMicrotask(cancel);
		else void infer(ctx, text, combined).then(
			grants => { if (!combined.aborted) done(grants); },
			error => { if (!combined.aborted) done({ error }); },
		);
		return {
			render: width => [...border.render(width), ...loader.render(width), "", ...hint.render(width), ...border.render(width)],
			invalidate() { border.invalidate(); loader.invalidate(); hint.invalidate(); },
			handleInput(data) { if (keys.matches(data, "tui.select.cancel")) controller.abort(); },
			dispose() {
				combined.removeEventListener("abort", cancel);
				controller.abort();
				loader.stop();
			},
		};
	});
	if (!result) throw new GuidanceError("REQUEST_CANCELLED", "Session guidance request cancelled");
	if ("error" in result) throw result.error;
	return result;
}

function describeRoots(grants?: GuidanceGrants): string[] {
	const literal = (path: string) => JSON.stringify(path).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
		(character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);
	return [
		...(grants?.readRoots ?? []).map((path) => `read ${literal(path)}`),
		...(grants?.writeRoots ?? []).map((path) => `read/write ${literal(path)}`),
	].sort();
}

/** Returns only confirmed grants. An undefined result applies text without grants. */
export async function reviewGuidanceGrants(
	ctx: ExtensionContext, signal: AbortSignal, text: string, previous: GuidanceGrants | undefined,
	saved: GuidanceGrants | undefined, infer: InferGrants, checkCurrent: () => void,
): Promise<GuidanceGrants | undefined> {
	const cancel = () => new GuidanceError("REQUEST_CANCELLED", "Session guidance request cancelled");
	const previousRoots = describeRoots(previous);
	const textOnly = previousRoots.length ? "Apply text only (remove current guidance grants)" : "Apply text only";
	let proposed = saved;
	if (!proposed) {
		const find = "Infer sandbox grants";
		const choice = await ctx.ui.select(
			["Infer sandbox grants from session guidance?", "The small-model provider can see guidance and private directory names and entry types, not file contents.",
				...previousRoots.map((root) => `Text only removes: ${root}`)].join("\n"),
			[find, textOnly, "Cancel"], { signal, blockedKind: "permission" },
		);
		checkCurrent();
		if (choice === textOnly) return undefined;
		if (choice !== find) throw cancel();
		try {
			const proposal = await inferWithProgress(ctx, text, signal, infer);
			checkCurrent();
			const resolveRoots = (roots: string[]) => roots.map((path) => {
				if (!isAbsolute(path) || path.includes("\0")) throw new Error("Invalid grant path");
				const resolved = grantIdentity(ctx.cwd, realPathOf(path));
				if (!resolved) throw new Error("Unresolvable grant path");
				return resolved;
			});
			proposed = parseGuidanceGrants({ readRoots: resolveRoots(proposal.readRoots), writeRoots: resolveRoots(proposal.writeRoots) });
			if (!proposed) throw new Error("Invalid grant proposal");
		} catch (error) {
			checkCurrent();
			if (isGuidanceError(error) && error.code === "REQUEST_CANCELLED") throw error;
			ctx.ui.notify("Sandbox grant inference failed; applying text without guidance grants.", "warning");
			return undefined;
		}
		checkCurrent();
	}
	const proposedRoots = describeRoots(proposed);
	const diff = [
		...proposedRoots.map((root) => `${previousRoots.includes(root) ? "Keep" : "Add"}: ${root}`),
		...previousRoots.filter((root) => !proposedRoots.includes(root)).map((root) => `Remove: ${root}`),
	];
	const confirm = "Apply guidance and confirm grants";
	const choice = await ctx.ui.select(
		["Review sandbox guidance grants", ...(diff.length ? diff : ["No extra paths"]),
			"Text only applies no guidance grants."].join("\n"),
		[confirm, textOnly, "Cancel"], { signal, blockedKind: "permission" },
	);
	checkCurrent();
	if (choice === textOnly) return undefined;
	if (choice !== confirm) throw cancel();
	if ([...proposed.readRoots, ...proposed.writeRoots].some((path) => grantIdentity(ctx.cwd, realPathOf(path)) !== path)) {
		throw new Error("A sandbox grant path changed; reopen guidance to review it again");
	}
	return proposed;
}
