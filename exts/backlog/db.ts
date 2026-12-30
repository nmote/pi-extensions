import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export function open(dir: string): DatabaseSync {
	const local = join(dir, "local");
	mkdirSync(local, { recursive: true, mode: 0o700 });
	const db = new DatabaseSync(join(local, "backlog.sqlite"));
	// The last WAL connection briefly takes an exclusive lock while closing.
	db.exec("PRAGMA busy_timeout=100");
	return db;
}

export function meta(db: DatabaseSync, key: string): string | undefined {
	return db.prepare("SELECT value FROM metadata WHERE key=?").get(key)?.value as string | undefined;
}

export function setMeta(db: DatabaseSync, key: string, value: string) {
	db.prepare("INSERT OR REPLACE INTO metadata VALUES (?,?)").run(key, value);
}

/** Only retry acquisition: a callback may already have changed a Git workspace. */
async function acquire(db: DatabaseSync, sql: string, signal?: AbortSignal) {
	const deadline = Date.now() + 15_000;
	for (;;) {
		signal?.throwIfAborted();
		try {
			db.exec(sql);
			return;
		} catch (error) {
			if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw error;
			await delay(20 + Math.random() * 30, undefined, { signal });
		}
	}
}

export async function write<T>(db: DatabaseSync, fn: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
	// A contending writer can be awaiting this event loop. Yield on SQLITE_BUSY.
	db.exec("PRAGMA busy_timeout=0");
	try { await acquire(db, "BEGIN IMMEDIATE", signal); }
	finally { db.exec("PRAGMA busy_timeout=100"); }
	try {
		const result = await fn();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
}

export async function schema(dir: string, db: DatabaseSync) {
	const version = db.prepare("PRAGMA user_version").get()!.user_version;
	if (version === 2) return;
	if (version === 0) await acquire(db, "PRAGMA journal_mode=WAL");
	await write(db, () => {
		const current = db.prepare("PRAGMA user_version").get()!.user_version;
		if (current === 2) return;
		if (current === 1) {
			db.exec("PRAGMA user_version=2");
			return;
		}
		if (current !== 0) throw new Error(`Unknown backlog schema ${current}; upgrade Pi extensions`);
		db.exec(`CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE history(id TEXT PRIMARY KEY, writer TEXT, seq INTEGER, body TEXT, pending INTEGER, UNIQUE(writer,seq));
			CREATE INDEX outbox ON history(seq) WHERE pending=1;
			CREATE TABLE items(id TEXT PRIMARY KEY, content TEXT, heads TEXT NOT NULL);
			CREATE TABLE charges(session TEXT, entry TEXT, item TEXT NOT NULL, cost REAL NOT NULL,
				PRIMARY KEY(session,entry)) WITHOUT ROWID;
			PRAGMA user_version=2`);
		const identity = join(dir, "local", "identity");
		if (!existsSync(identity)) {
			const temp = `${identity}.${randomUUID()}`;
			writeFileSync(temp, randomUUID(), { mode: 0o600, flag: "wx", flush: true });
			renameSync(temp, identity);
		}
		const writer = readFileSync(identity, "utf8").trim();
		if (!/^[0-9a-f-]{36}$/.test(writer)) throw new Error(`Invalid installation ID in ${identity}`);
		setMeta(db, "writer", writer);
		setMeta(db, "hostname", hostname());
	});
}
