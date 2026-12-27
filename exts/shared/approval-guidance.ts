import { ExtensionEditorComponent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MatchInput } from "../auto-approve/rules.ts";

export const APPROVAL_GUIDANCE_CHANNEL = "auto-approve:guidance";
export const APPROVAL_DIALOG_CHANNEL = "auto-approve:dialog";

export const EDIT_GUIDANCE_CHOICE = "Approve once + edit session guidance…";
export const LOAD_GUIDANCE_CHOICE = "Approve once + load guidance preset…";
/** Choice order shared by every escalated-approval dialog (request_tool_approval and vibe request_human_review). */
export const ESCALATION_CHOICES = ["Approve once", EDIT_GUIDANCE_CHOICE, LOAD_GUIDANCE_CHOICE, "Deny"];

/** Renders a tool call for an approval dialog title. */
export function formatToolCallPreview(toolName: string, input: MatchInput, cwd: string): string {
	let details = input.subject;
	try {
		details = JSON.stringify(input.raw, null, 2);
	} catch {
		// The primary subject is still useful when arguments are not serializable.
	}
	return `cwd: ${cwd}\ntool: ${toolName}\ninput:\n${details}`;
}

/** Pi 1.9's editor() does not accept an abort signal. */
export async function cancellableEditor(
	ctx: ExtensionContext, title: string, prefill: string | undefined, signal: AbortSignal,
): Promise<string | undefined> {
	if (signal.aborted) return undefined;
	let abort: (() => void) | undefined;
	try {
		if (ctx.mode !== "tui") {
			// RPC has no close-dialog message. Release the queue and discard late answers.
			const cancelled = new Promise<undefined>((resolve) => {
				abort = () => resolve(undefined);
				signal.addEventListener("abort", abort, { once: true });
			});
			return await Promise.race([ctx.ui.editor(title, prefill), cancelled]);
		}
		return await ctx.ui.custom<string | undefined>((tui, _theme, keys, done) => {
			abort = () => done(undefined);
			const editor = new ExtensionEditorComponent(tui, keys, title, prefill, done, abort);
			if (signal.aborted) abort();
			else signal.addEventListener("abort", abort, { once: true });
			return editor;
		}, { blocked: { kind: "question", message: title.split("\n", 1)[0]! } });
	} finally { if (abort) signal.removeEventListener("abort", abort); }
}

export interface ApprovalDialogRequest {
	ctx: ExtensionContext;
	title: string;
	choices: string[];
	respond: (result: Promise<string | undefined>) => void;
}

export async function requestApprovalDialog(
	pi: ExtensionAPI, ctx: ExtensionContext, title: string, choices: string[],
): Promise<string | undefined> {
	let result: Promise<string | undefined> | undefined;
	pi.events.emit(APPROVAL_DIALOG_CHANNEL, {
		ctx, title, choices, respond: (value: Promise<string | undefined>) => { result = value; },
	} satisfies ApprovalDialogRequest);
	if (!result) throw new Error("Session approval dialog is unavailable");
	return result;
}

const GUIDANCE_ERROR_CODES = ["GUIDANCE_UNAVAILABLE", "GUIDANCE_REVISION_CONFLICT", "REQUEST_CANCELLED", "PROTOCOL_MISMATCH"] as const;
export type GuidanceErrorCode = (typeof GUIDANCE_ERROR_CODES)[number];

// Pi loads shared modules separately for each extension.
export function isGuidanceError(error: unknown): error is { code: GuidanceErrorCode; message: string } {
	if (!error || typeof error !== "object") return false;
	const value = error as Record<string, unknown>;
	return typeof value.code === "string" && GUIDANCE_ERROR_CODES.includes(value.code as GuidanceErrorCode) && typeof value.message === "string";
}

export class GuidanceError extends Error {
	constructor(readonly code: GuidanceErrorCode, message: string) {
		super(message);
	}
}

export type GuidanceResponse = { ok: true; guidance: ApprovalGuidance } | { ok: false; code: GuidanceErrorCode; message: string };

export function guidanceFailure(error: unknown): GuidanceResponse {
	return {
		ok: false,
		code: isGuidanceError(error) ? error.code : "GUIDANCE_UNAVAILABLE",
		message: isGuidanceError(error) || error instanceof Error ? error.message : "Session guidance is unavailable",
	};
}

export function decodeGuidanceResponse(response: string | undefined): ApprovalGuidance {
	if (response === undefined) throw new GuidanceError("REQUEST_CANCELLED", "Session guidance request cancelled or timed out");
	let parsed: unknown;
	try { parsed = JSON.parse(response); } catch { /* Reject malformed protocol responses. */ }
	if (parsed && typeof parsed === "object") {
		const value = parsed as Record<string, unknown>;
		if (value.ok === true && isApprovalGuidance(value.guidance)) {
			const { text, revision } = value.guidance;
			return { text, revision };
		}
		if (value.ok === false && isGuidanceError(value)) {
			throw new GuidanceError(value.code, value.message);
		}
	}
	throw new GuidanceError("PROTOCOL_MISMATCH", "Invalid session guidance response. Run /reload in the parent session, then restart the subagent.");
}

export interface ApprovalGuidance {
	text: string;
	revision: number;
}

export type GuidanceRequest = { action: "get" } | { action: "effective" } | GuidanceEdit;
export interface GuidanceEdit {
	action: "set";
	text: string;
	expectedRevision: number;
	/** Lookup hint for forwarded preset edits, never authorization to apply grants. */
	presetName?: string;
}

export function isApprovalGuidance(value: unknown): value is ApprovalGuidance {
	if (!value || typeof value !== "object") return false;
	const state = value as Partial<ApprovalGuidance>;
	return typeof state.text === "string" && Number.isSafeInteger(state.revision) && state.revision! >= 0;
}

export function isGuidanceRequest(request: unknown): request is GuidanceRequest {
	if (!request || typeof request !== "object") return false;
	const value = request as Record<string, unknown>;
	const keys = Object.keys(value);
	if (value.action === "get" || value.action === "effective") return keys.length === 1 && keys[0] === "action";
	return value.action === "set" && typeof value.text === "string" &&
		typeof value.expectedRevision === "number" && Number.isSafeInteger(value.expectedRevision) && value.expectedRevision >= 0 &&
		(value.presetName === undefined || typeof value.presetName === "string") &&
		keys.every((key) => ["action", "text", "expectedRevision", "presetName"].includes(key));
}

export function parseGuidanceRequest(text: string | undefined): GuidanceRequest | undefined {
	try {
		const value: unknown = JSON.parse(text ?? "");
		if (isGuidanceRequest(value)) return value;
	} catch {
		// Invalid requests cannot modify policy.
	}
	return undefined;
}

/** Extension-only exchange; never exposed as a model-callable tool. */
export async function requestGuidance(
	pi: ExtensionAPI, ctx: ExtensionContext, request: GuidanceRequest,
): Promise<ApprovalGuidance> {
	if (ctx.signal?.aborted) throw new GuidanceError("REQUEST_CANCELLED", "Session guidance request cancelled");
	let result: Promise<ApprovalGuidance> | undefined;
	pi.events.emit(APPROVAL_GUIDANCE_CHANNEL, {
		request, ctx, respond: (value: Promise<ApprovalGuidance>) => { result = value; },
	});
	if (!result) throw new GuidanceError("GUIDANCE_UNAVAILABLE", "Session guidance is unavailable; ensure auto-approve is loaded in the parent session");
	return result;
}

export function guidanceTitle(token: string): string {
	return `[[pi-subagent-guidance:${token}]]`;
}

export function isGuidanceTitle(title: string, token: string): boolean {
	return title === guidanceTitle(token);
}
