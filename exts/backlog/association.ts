import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isItemId } from "./store.ts";

export const ASSOCIATION_ENTRY = "backlog-item";
export const AUTONOMY_PROBE = "backlog:autonomy-probe";

/** Session-wide, including across /tree navigation. Forks copy entries but have a different ID. */
export function associatedItem(session: ExtensionContext["sessionManager"]): string | undefined {
	const entry = session.getEntries().filter(e => e.type === "custom" && e.customType === ASSOCIATION_ENTRY).at(-1);
	if (entry?.type !== "custom") return;
	return associationId(entry.data, session.getSessionId());
}

export function associationId(value: unknown, sessionId: string): string | undefined {
	const data = value as { id?: unknown; sessionId?: unknown } | undefined;
	if (data?.sessionId === sessionId && isItemId(data.id)) return data.id;
}
