import type { GuidanceSource } from "../exts/backlog/guidance.ts";
import type { Supervision } from "../exts/backlog/supervision.ts";
import type { Run } from "./model.ts";
import type { Delivery } from "./policy.ts";
import type { PRAction } from "./prs.ts";
import type { Detail, Row } from "./views.ts";

// Backlog and worker output may contain terminal commands, including OSC clipboard writes.
export const plain = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");

export function age(time: number) {
	const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
	return seconds < 60 ? `${seconds}s ago` : `${Math.floor(seconds / 60)}m ago`;
}

export const tabs = ["Tasks", "Inbox", "Workers", "PRs"] as const;
export type Interest = { tab: typeof tabs[number]; key?: string; expanded: string[] };
export type WorkerTarget = { id: string; dispatch?: number; failure?: number; error?: string };
export type WorkerAction = "Interrupt" | "Retry";
export type DisplayRow = Pick<Row, "key" | "id" | "label" | "parent" | "branch" | "taskStatus"> & {
	pausedAt?: string;
	question?: { thread: string; version: number };
	worker?: WorkerTarget & { active: boolean; latest: boolean };
};

type PRScope = { id: string; url: string; generation: number; displayed?: Supervision };
export type PRSelection = {
	scope: PRScope;
	autonomous: boolean;
	canAccept: boolean;
	options: Record<PRAction, string[] | string>;
};
export interface Frame {
	loading?: boolean;
	counts: { Tasks: number; Inbox: number; Workers: number };
	requests: boolean;
	active: string[];
	remaining: number;
	globalPaused: boolean;
	missingPolicies: Set<string>;
	warning?: { key: string; text: string };
	notice?: string;
	monitor: { refreshing: boolean; refreshed?: number; error?: string; failed: number; cooldown: number; authFailed: boolean };
	rows: DisplayRow[];
	selected?: {
		key: string;
		detail: Detail[];
		pr?: PRSelection;
		run?: Pick<Run, "discarded" | "backgroundTasks">;
	};
}

export type Command =
	| { kind: "pauseAll"; paused: boolean }
	| { kind: "pause"; id: string; expected: string | null }
	| { kind: "policy"; repo: string; choice: Delivery }
	| { kind: "worker"; action: WorkerAction; target: WorkerTarget }
	| { kind: "reply"; id: string; thread: string; version: number; text: string }
	| { kind: "guidance"; id: string }
	| { kind: "save"; sources: GuidanceSource[]; text: string }
	| { kind: "refresh" }
	| { kind: "confirm"; scope: PRScope; action: PRAction };

export interface Display {
	frame(interest: Interest): Frame;
	command(command: Command): Promise<GuidanceSource[] | void>;
}

export type Request =
	| { kind: "interest"; generation: number; interest: Interest }
	| { kind: "command"; id: number; command: Command }
	| { kind: "stop" };
export type Response =
	| { kind: "frame"; generation: number; frame: Frame }
	| { kind: "result"; id: number; error?: string; sources?: GuidanceSource[] | void }
	| { kind: "fatal"; error: string }
	| { kind: "stopped" };
