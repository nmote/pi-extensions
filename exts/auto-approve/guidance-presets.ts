import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type GuidanceGrants, parseGuidanceGrants } from "../sandbox/guidance.ts";

export interface GuidancePreset {
	text: string;
	grants?: GuidanceGrants;
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function directory(): string {
	return join(getAgentDir(), "extensions", "auto-approve-guidance");
}

export function validatePresetName(name: string): void {
	if (!NAME.test(name)) throw new Error("Preset names must be 1–64 letters, digits, underscores, or hyphens, starting with a letter or digit");
}

function presetPath(name: string, extension: "txt" | "json"): string {
	validatePresetName(name);
	return join(directory(), `${name}.${extension}`);
}

export function listGuidancePresets(): string[] {
	try {
		return [...new Set(readdirSync(directory()).flatMap((file) => {
			const match = /^(.+)\.(txt|json)$/.exec(file);
			return match && NAME.test(match[1]) ? [match[1]] : [];
		}))].sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export function loadGuidancePreset(name: string): GuidancePreset {
	let payload: string;
	try {
		payload = readFileSync(presetPath(name, "json"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return { text: readFileSync(presetPath(name, "txt"), "utf8") };
	}
	const value = JSON.parse(payload) as { version?: number; text?: string; grants?: unknown } | null;
	const grants = parseGuidanceGrants(value?.grants);
	if (value?.version !== 1 || typeof value.text !== "string" || (value.grants !== undefined && !grants)) {
		throw new Error(`Invalid guidance preset ${name}`);
	}
	return { text: value.text, grants };
}

export function saveGuidancePreset(name: string, { text, grants }: GuidancePreset): void {
	if (!text.trim()) throw new Error("Cannot save empty guidance as a preset");
	const versionedPath = presetPath(name, "json");
	const versioned = grants !== undefined || existsSync(versionedPath);
	const path = versioned ? versionedPath : presetPath(name, "txt");
	mkdirSync(directory(), { recursive: true, mode: 0o700 });
	const temp = join(directory(), `.${randomUUID()}.tmp`);
	try {
		writeFileSync(temp, versioned ? JSON.stringify({ version: 1, text, grants }) : text, { flag: "wx", mode: 0o600 });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

export function deleteGuidancePreset(name: string): void {
	const versionedPath = presetPath(name, "json");
	const versioned = existsSync(versionedPath);
	rmSync(presetPath(name, "txt"), { force: versioned });
	if (versioned) rmSync(versionedPath);
}
