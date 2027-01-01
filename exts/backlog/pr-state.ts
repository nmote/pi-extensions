import { type Static, Type } from "typebox";

const strict = { additionalProperties: false };
const text = Type.String({ pattern: "\\S" });
const optional = Type.Optional(text);
const flag = Type.Optional(Type.Boolean());
export const feedbackSchema = Type.Object({ url: text, author: text, version: text, thread: optional }, strict);
export const supervisionSchema = Type.Object({
	url: text, ready: flag, merge: optional, revision: optional,
	feedback: Type.Optional(Type.Array(Type.Object({ ...feedbackSchema.properties, granted: flag }, strict))),
	verified: Type.Optional(Type.Union([Type.Literal(true), Type.Object({ headRef: text, target: text }, strict)])),
	deadline: Type.Optional(Type.Integer({ minimum: 0 })), expired: flag,
	prerequisite: Type.Optional(Type.Object({ url: text, destination: text, merged: flag }, strict)),
	observed: Type.Optional(Type.Object({
		generation: text, state: Type.Enum(["OPEN", "CLOSED", "MERGED"]), draft: Type.Boolean(),
		head: text, headRef: text, target: text, decision: optional, feedback: optional, ci: optional,
		conflict: flag, queued: flag, queueFailed: flag,
	}, strict)),
	pending: Type.Optional(Type.Object({ version: text, categories: Type.Array(text, { minItems: 1 }) }, strict)),
}, strict);
export type Supervision = Static<typeof supervisionSchema>;
