export interface CostEntry {
	session: string;
	entry: string;
	item: string;
	cost: number;
}

export interface Change {
	bases: string[];
	before: string | null;
	content: string | null;
}

export interface HistoryRecord {
	version: 1;
	id: string;
	writer: string;
	seq: number;
	baseline?: string;
	migration?: true;
	requires: string[];
	changes: Record<string, Change>;
	charges?: CostEntry[];
	resolution?: { reviewed: string[]; accepted: string[] };
}

export type Delta = (string | [number, number])[];

export interface DeltaChange {
	bases: string[];
	before: string;
	after: string;
	delta: Delta;
}

export type StoredRecord = HistoryRecord | (Omit<HistoryRecord, "version" | "changes"> & {
	version: 2;
	changes: Record<string, Change | DeltaChange>;
});

export interface Version {
	content: string | null;
	heads: string[];
}

export interface Alternative {
	accepted: string[];
	values: Record<string, Version>;
}

export interface Conflict {
	ids: string[];
	reviewed: string[];
	options: Alternative[];
}

export interface Projection {
	items: Map<string, Version>;
	conflicts: Conflict[];
	pending: string[];
}

export interface SyncReport {
	warnings: string[];
	conflicts: Conflict[];
}
