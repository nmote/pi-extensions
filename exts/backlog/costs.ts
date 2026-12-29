import type { CostEntry } from "./history.ts";

export interface Charge {
	entry: string;
	item: string;
	cost: number;
}

export interface CostStore {
	recordCharges(charges: CostEntry[]): Promise<void>;
	readCosts(): Promise<Map<string, number>>;
}

export async function recordCosts(store: CostStore, session: string, charges: Charge[]): Promise<void> {
	if (!charges.length) return;
	await store.recordCharges(charges.map(({ entry, item, cost }) => ({ session, entry, item, cost })));
}

export async function readCosts(store: CostStore): Promise<Map<string, number>> {
	return store.readCosts();
}
