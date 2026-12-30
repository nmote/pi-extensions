import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export type Steer = (ctx: ExtensionContext, id: string, text: string) => Promise<number>;
type BakeryMessage = { to: string; text: string; thread?: string; needsReply?: boolean };

const nonblank = Type.String({ pattern: "\\S" });
const fields = { to: nonblank, text: nonblank };

export function registerMessage(pi: ExtensionAPI, steer: Steer, bakery?: (params: BakeryMessage, signal?: AbortSignal) => Promise<string>) {
	pi.registerTool({
		name: "message", label: "Message", executionMode: "sequential", exposure: "model-only",
		description: "Steer a running direct Pi subagent by ID with {to, text}. For idle agents or blocking questions use subagent_continue." + (bakery
			? " Or message your Bakery supervisor or child by ID. Only the owning PR root can reactivate a completed same-home handoff by message. Reply in the same thread to satisfy all requests there from the other side. For session:… use the original thread and never request a reply. Set needsReply only when a response is needed (default false)."
			: " Vibe does not support steering. Use backlog for Bakery messages."),
		parameters: bakery ? Type.Object({
			...fields, thread: Type.Optional(Type.String()), needsReply: Type.Optional(Type.Boolean()),
		}, { additionalProperties: false }) : Type.Object(fields, { additionalProperties: false }),
		async execute(_, params, signal, _update, ctx) {
			signal?.throwIfAborted();
			const { to, text } = params;
			if (bakery && !/^s[0-9a-f]{8}$/.test(to)) {
				return { content: [{ type: "text", text: await bakery(params, signal) }], details: { terminal: false }, terminate: false };
			}
			if ("thread" in params || "needsReply" in params) throw new Error("thread and needsReply are only for Bakery messages");
			const task = await steer(ctx, to, text);
			return { content: [{ type: "text", text: `Steering queued for ${to} task ${task}.` }], details: {} };
		},
	});
}
