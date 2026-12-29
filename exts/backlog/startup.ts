import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { meta, setMeta, write } from "./db.ts";
import type { CostEntry, HistoryRecord } from "./history.ts";
import { isItemId, parseItem } from "./item.ts";
import { exportLog, importLogs, verifyBaseline } from "./log.ts";
import { addCharges, rebuild, remember, transaction, versions } from "./persistence.ts";

function legacyFiles(dir: string) {
	return readdirSync(dir).filter(name => name === "costs.sqlite" || (name.endsWith(".md") && isItemId(name.slice(0, -3)))).sort();
}

function migrate(dir: string, db: DatabaseSync, files: string[]) {
	const record = transaction(db);
	record.migration = true;
	for (const name of files) {
		const path = join(dir, name);
		if (name === "costs.sqlite") {
			const source = new DatabaseSync(path, { readOnly: true });
			try {
				const rows = source.prepare("SELECT session,entry,item,cost FROM charges").all();
				record.charges = addCharges(db, rows as unknown as CostEntry[]);
			} finally { source.close(); }
		} else {
			const id = name.slice(0, -3);
			const content = readFileSync(path, "utf8");
			try { parseItem(id, content); }
			catch (error) { throw new Error(`Invalid legacy item ${path}: ${error}`); }
			record.changes[id] = { bases: [], before: null, content };
		}
	}
	remember(db, record, true);
	setMeta(db, "baseline", record.id);
	setMeta(db, "phase", "migrating");
	if (rebuild(db).length) throw new Error("Incomplete legacy backlog graph");
	const items = versions(db);
	for (const [id, change] of Object.entries(record.changes)) {
		if (items.get(id)?.content !== change.content) throw new Error(`Cannot replay legacy item ${id}`);
	}
}

function archive(dir: string) {
	const files = legacyFiles(dir);
	const sidecars = ["costs.sqlite-wal", "costs.sqlite-shm", "costs.sqlite-journal"].filter(name => existsSync(join(dir, name)));
	if (!files.length && !sidecars.length) return;
	const target = join(dir, "local", "legacy");
	mkdirSync(target, { recursive: true, mode: 0o700 });
	for (const name of [...files, ...sidecars]) {
		if (existsSync(join(target, name))) throw new Error(`Legacy archive already contains ${name}; preserve both copies before retrying`);
		renameSync(join(dir, name), join(target, name));
	}
}

export async function flush(dir: string, db: DatabaseSync) {
	await write(db, () => exportLog(dir, meta(db, "writer")!, db));
}

function ingest(dir: string, db: DatabaseSync) {
	const { records, warnings } = importLogs(dir, db);
	const initial = !meta(db, "phase");
	let baseline = meta(db, "baseline");
	for (const record of records) {
		if (!record.migration) continue;
		if (baseline && baseline !== record.id) throw new Error("Multiple migration baselines; check synced backlog history");
		baseline = record.id;
		setMeta(db, "baseline", record.id);
	}
	for (const record of records) {
		if (record.baseline && record.baseline !== baseline) throw new Error(`Missing baseline ${record.baseline}; finish syncing and retry`);
		remember(db, record, false);
		if (record.charges) addCharges(db, record.charges);
	}
	const pending: string[] = records.some(record => record.migration || !record.charges)
		? rebuild(db) : JSON.parse(meta(db, "pending") ?? "[]");
	if (pending.length) warnings.push(`Missing history for ${pending.join(", ")}; finish transferring logs and run /backlog-sync`);
	if (initial) {
		if (warnings.length || (!records.length && existsSync(join(dir, "sync")) && readdirSync(join(dir, "sync")).length)) {
			throw new Error(`Incomplete backlog bootstrap; finish syncing and retry. ${warnings.join("; ")}`);
		}
		if (records.length) archive(dir);
		setMeta(db, "phase", "ready");
	}
	return warnings;
}

/** Migration commits its outbox first. A restart resumes verification before archiving any originals. */
export async function synchronize(dir: string, db: DatabaseSync): Promise<string[]> {
	await write(db, () => {
		if (meta(db, "phase")) return;
		const sync = join(dir, "sync");
		if (existsSync(sync) && readdirSync(sync).length) return;
		const files = legacyFiles(dir);
		if (files.length) migrate(dir, db, files);
	});
	const warnings: string[] = [];
	if (meta(db, "phase")) {
		try { await flush(dir, db); }
		catch (error) {
			if (meta(db, "phase") !== "ready") throw error;
			warnings.push(`Cannot export local history: ${error}. Repair and retry /backlog-sync`);
		}
	}
	return write(db, () => {
		if (meta(db, "phase") === "migrating") {
			const row = db.prepare("SELECT body FROM history WHERE id=?").get(meta(db, "baseline")!)!;
			verifyBaseline(dir, db, JSON.parse(String(row.body)) as HistoryRecord);
			archive(dir);
			setMeta(db, "phase", "ready");
		}
		const diagnostics = [...warnings, ...ingest(dir, db)];
		if (db.prepare("SELECT 1 FROM history WHERE pending=1 LIMIT 1").get()) {
			diagnostics.push("Local exports pending; retry /backlog-sync before transferring logs");
		}
		return diagnostics;
	});
}
