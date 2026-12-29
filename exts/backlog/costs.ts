import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const file = (dir: string) => join(dir, "costs.sqlite");

export interface Charge {
	entry: string;
	item: string;
	cost: number;
}

/** A Pi entry can be observed by multiple hooks or runtimes. Commit each batch atomically. */
export function recordCosts(dir: string, session: string, charges: Charge[]) {
	if (!charges.length) return;
	mkdirSync(dir, { recursive: true });
	const db = new DatabaseSync(file(dir));
	try {
		db.exec(`PRAGMA busy_timeout = 1000;
			BEGIN IMMEDIATE;
			CREATE TABLE IF NOT EXISTS charges (
				session TEXT, entry TEXT, item TEXT NOT NULL, cost REAL NOT NULL,
				PRIMARY KEY (session, entry)
			) WITHOUT ROWID`);
		const insert = db.prepare("INSERT INTO charges VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
		for (const { entry, item, cost } of charges) insert.run(session, entry, item, cost);
		db.exec("COMMIT");
	} finally {
		db.close();
	}
}

export async function readCosts(dir: string): Promise<Map<string, number>> {
	if (!existsSync(file(dir))) return new Map();
	const db = new DatabaseSync(file(dir), { readOnly: true });
	try {
		const rows = db.prepare("SELECT item, sum(cost) AS total FROM charges GROUP BY item").all();
		return new Map(rows.map(row => [String(row.item), Number(row.total)]));
	} finally {
		db.close();
	}
}
