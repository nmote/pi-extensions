import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { TextDecoder } from "node:util";
import { meta, setMeta } from "./db.ts";
import type { HistoryRecord, StoredRecord } from "./history.ts";
import { isItemId, parseItem } from "./item.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const segment = "000001.jsonl";
const decoder = new TextDecoder("utf-8", { fatal: true });
// Chain complete lines so a local append need not reread the entire history.
function digest(data: Buffer, hash = "") {
	let start = 0;
	for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
		hash = createHash("sha256").update(hash).update(data.subarray(start, end + 1)).digest("hex");
		start = end + 1;
	}
	return hash;
}

function stamp(path: string) {
	const { dev, ino, size, ctimeNs, mtimeNs } = statSync(path, { bigint: true });
	return `${dev}:${ino}:${size}:${ctimeNs}:${mtimeNs}`;
}
const pathFor = (dir: string, writer: string) => join(dir, "sync", writer, segment);

function ids(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(id => typeof id === "string" && uuid.test(id));
}

function revision(value: unknown) {
	return typeof value === "string" && /^[a-f0-9]{12}$/.test(value);
}

function validate(record: StoredRecord, writer: string) {
	const { version } = record;
	if (version !== 1 && version !== 2) throw new Error(`Unsupported transaction version ${version}; upgrade Pi extensions`);
	if (record.writer !== writer || typeof record.id !== "string" || !uuid.test(record.id) ||
		!Number.isSafeInteger(record.seq) || record.seq < 1 ||
		!ids(record.requires) || !record.changes || typeof record.changes !== "object" || Array.isArray(record.changes) ||
		(record.baseline !== undefined && (typeof record.baseline !== "string" || !uuid.test(record.baseline))) ||
		(record.migration !== undefined && (record.migration !== true || record.seq !== 1 || record.baseline || record.resolution)) ||
		(record.charges !== undefined && (!Array.isArray(record.charges) || (!record.migration && Object.keys(record.changes).length)))) {
		throw new Error("Malformed backlog transaction");
	}
	if (record.resolution !== undefined) {
		const { reviewed, accepted } = record.resolution;
		if (!ids(reviewed) || !ids(accepted) || accepted.some(id => !reviewed.includes(id))) throw new Error("Invalid resolution");
	}
	let hasDelta = false;
	for (const [id, change] of Object.entries(record.changes)) {
		if (!isItemId(id) || !change || !ids(change.bases) || (change.before !== null && !revision(change.before))) {
			throw new Error(`Invalid change for ${id}`);
		}
		if ("content" in change) {
			if ("after" in change || "delta" in change || (change.content !== null && typeof change.content !== "string")) {
				throw new Error(`Invalid snapshot for ${id}`);
			}
			if (change.content !== null) parseItem(id, change.content);
		} else {
			if (record.version !== 2 || record.migration || record.resolution || change.bases.length !== 1 ||
				!change.before || !revision(change.after) || !Array.isArray(change.delta)) throw new Error(`Invalid delta for ${id}`);
			hasDelta = true;
		}
	}
	if (record.version === 2 && !hasDelta) throw new Error("Missing delta in v2 transaction");
}

interface Cursor { offset: number; seq: number; hash: string; stamp?: string }
function cursor(db: DatabaseSync, writer: string): Cursor | undefined {
	const value = meta(db, `cursor:${writer}`);
	return value ? JSON.parse(value) : undefined;
}

function advance(db: DatabaseSync, writer: string, next: Cursor) {
	setMeta(db, `cursor:${writer}`, JSON.stringify(next));
}

function checkPrefix(path: string, data: Buffer, prior?: Cursor) {
	if (prior && (data.length < prior.offset || digest(data.subarray(0, prior.offset)) !== prior.hash)) {
		throw new Error(`${path}: acknowledged log changed or shrank; restore the complete original`);
	}
}

/** The outbox fixes the exact bytes of an interrupted append. Only complete a matching prefix. */
export function exportLog(dir: string, writer: string, db: DatabaseSync) {
	const pending = db.prepare("SELECT seq,body FROM history WHERE pending=1 AND writer=? ORDER BY seq").all(writer);
	if (!pending.length) return;
	const path = pathFor(dir, writer);
	const prior = cursor(db, writer);
	const seq = prior?.seq ?? 0;
	if (pending.some((row, i) => row.seq !== seq + i + 1)) throw new Error(`${path}: missing outbox sequence after ${seq}`);
	mkdirSync(join(dir, "sync", writer), { recursive: true, mode: 0o700 });
	const offset = prior?.offset ?? 0;
	let tail: Buffer = Buffer.alloc(0);
	if (!existsSync(path)) {
		if (prior) throw new Error(`${path}: missing acknowledged log; restore before exporting`);
	} else if (!prior || prior.stamp !== stamp(path)) {
		const data = readFileSync(path);
		checkPrefix(path, data, prior);
		tail = data.subarray(offset);
	}
	const header = prior ? "" : JSON.stringify({ version: 1, writer, hostname: meta(db, "hostname") ?? hostname() }) + "\n";
	const output = Buffer.from(header + pending.map(row => `${row.body}\n`).join(""));
	if (!output.subarray(0, tail.length).equals(tail)) throw new Error(`${path}: unexpected local tail; preserve both copies and review writer identity`);
	const fd = openSync(path, "a", 0o600);
	const rest = output.subarray(tail.length);
	try {
		if (fstatSync(fd).size !== offset + tail.length) throw new Error(`${path}: changed during export`);
		writeFileSync(fd, rest);
		fsyncSync(fd);
	} finally { closeSync(fd); }
	advance(db, writer, { offset: offset + output.length, seq: seq + pending.length, hash: digest(output, prior?.hash), stamp: stamp(path) });
	db.prepare("UPDATE history SET pending=0 WHERE pending=1 AND writer=?").run(writer);
}

export function verifyBaseline(dir: string, db: DatabaseSync, record: HistoryRecord) {
	const path = pathFor(dir, record.writer);
	const bytes = readFileSync(path);
	const acknowledged = cursor(db, record.writer);
	const header = { version: 1, writer: record.writer, hostname: meta(db, "hostname") };
	if (!acknowledged || acknowledged.seq !== 1 || !bytes.equals(Buffer.from(`${JSON.stringify(header)}\n${JSON.stringify(record)}\n`))) {
		throw new Error(`${path}: exported baseline verification failed; restore the intact log before retrying`);
	}
	checkPrefix(path, bytes, acknowledged);
}

/** Cursors and new history rows commit in the caller's transaction. Never edit imported files. */
export function importLogs(dir: string, db: DatabaseSync) {
	const root = join(dir, "sync");
	const records: StoredRecord[] = [], warnings: string[] = [];
	const writers = new Set(existsSync(root) ? readdirSync(root).filter(name => !name.startsWith(".")) : []);
	for (const row of db.prepare("SELECT DISTINCT writer FROM history").all()) writers.add(String(row.writer));
	const local = meta(db, "writer");
	for (const writer of writers) {
		if (!uuid.test(writer)) throw new Error(`Unrecognized sync entry ${join(root, writer)}`);
		const path = pathFor(dir, writer);
		if (writer === local && db.prepare("SELECT 1 FROM history WHERE pending=1 LIMIT 1").get()) continue;
		if (!existsSync(path)) { warnings.push(`${path}: missing log; finish transferring and retry`); continue; }
		if (readdirSync(join(root, writer)).some(name => name !== segment && !name.startsWith("."))) {
			throw new Error(`${path}: unrecognized segment; check sync conflicts or upgrade`);
		}
		const prior = cursor(db, writer);
		const current = stamp(path);
		if (prior?.stamp === current) continue;
		const data = readFileSync(path);
		checkPrefix(path, data, prior);
		if (prior && prior.offset === data.length) {
			advance(db, writer, { ...prior, stamp: current });
			continue;
		}
		let offset = prior?.offset ?? 0, seq = prior?.seq ?? 0;
		if (!data.length) warnings.push(`${path}: empty log; finish transferring and retry`);
		while (offset < data.length) {
			const newline = data.indexOf(10, offset);
			if (newline < 0) { warnings.push(`${path}:${offset}: incomplete line; finish transferring and retry`); break; }
			try {
				const value = JSON.parse(decoder.decode(data.subarray(offset, newline)));
				if (offset === 0) {
					if (value.version !== 1 || value.writer !== writer) throw new Error("Unsupported or invalid log header; check writer and upgrade");
				} else {
					validate(value, writer);
					if (value.seq !== seq + 1) {
						warnings.push(`${path}:${offset}: expected sequence ${seq + 1}, got ${value.seq}; restore missing history`);
						break;
					}
					if (writer === local && meta(db, "phase")) throw new Error("Unexpected local records; check writer identity");
					records.push(value);
					seq++;
				}
			} catch (error) { throw new Error(`${path}:${offset}: ${error}`); }
			offset = newline + 1;
		}
		if (!seq) {
			if (offset && offset === data.length) warnings.push(`${path}: header without records; finish transferring and retry`);
			continue;
		}
		advance(db, writer, { offset, seq, hash: digest(data.subarray(prior?.offset ?? 0, offset), prior?.hash),
			stamp: offset === data.length ? current : undefined });
	}
	return { records, warnings };
}
