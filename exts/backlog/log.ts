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
const segmentLimit = 10 * 1024 * 1024;
const segment = (n: number) => `${String(n).padStart(6, "0")}.jsonl`;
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
const pathFor = (dir: string, writer: string, n = 1) => join(dir, "sync", writer, segment(n));

function lastSegment(dir: string, writer: string) {
	const folder = join(dir, "sync", writer);
	let last = 0;
	if (!existsSync(folder)) return last;
	for (const name of readdirSync(folder)) {
		if (name.startsWith(".")) continue;
		const n = Number.parseInt(name, 10);
		if (!Number.isSafeInteger(n) || n < 1 || name !== segment(n)) {
			throw new Error(`${folder}: unrecognized segment; check sync conflicts or upgrade`);
		}
		last = Math.max(last, n);
	}
	return last;
}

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
const cursorKey = (writer: string, n: number) => n === 1 ? `cursor:${writer}` : `cursor:${writer}:${n}`;
function cursor(db: DatabaseSync, writer: string, n = 1): Cursor | undefined {
	const value = meta(db, cursorKey(writer, n));
	return value ? JSON.parse(value) : undefined;
}

function advance(db: DatabaseSync, writer: string, n: number, next: Cursor) {
	setMeta(db, cursorKey(writer, n), JSON.stringify(next));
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
	mkdirSync(join(dir, "sync", writer), { recursive: true, mode: 0o700 });
	const last = lastSegment(dir, writer);
	const header = JSON.stringify({ version: 1, writer, hostname: meta(db, "hostname") ?? hostname() }) + "\n";
	let i = 0, seq = 0;
	for (let n = 1; i < pending.length; n++) {
		const path = pathFor(dir, writer, n);
		const prior = cursor(db, writer, n);
		const offset = prior?.offset ?? 0;
		let tail: Buffer = Buffer.alloc(0);
		if (!existsSync(path)) {
			if (prior || n <= last) throw new Error(`${path}: missing log; restore before exporting`);
		} else if (prior?.stamp !== stamp(path)) {
			const data = readFileSync(path);
			checkPrefix(path, data, prior);
			tail = data.subarray(offset);
		}
		if (prior) seq = prior.seq;
		if (cursor(db, writer, n + 1)) {
			if (tail.length) throw new Error(`${path}: closed log changed`);
			continue;
		}
		if (i === 0 && pending.some((row, j) => row.seq !== seq + j + 1)) throw new Error(`${path}: missing outbox sequence after ${seq}`);
		const lines = prior ? [] : [header];
		let size = prior ? offset : Buffer.byteLength(header);
		// An interrupted single-file export may already span several transactions past the limit.
		while (i < pending.length && (size < segmentLimit || size < offset + tail.length || (!prior && lines.length === 1))) {
			const line = `${pending[i++].body}\n`;
			lines.push(line);
			size += Buffer.byteLength(line);
			seq++;
		}
		const output = Buffer.from(lines.join(""));
		if (!output.subarray(0, tail.length).equals(tail) || (n < last && (output.length !== tail.length || i === pending.length))) {
			throw new Error(`${path}: unexpected local tail; preserve both copies and review writer identity`);
		}
		if (!output.length) continue;
		const fd = openSync(path, output.length === tail.length ? "r" : "a", 0o600);
		try {
			if (fstatSync(fd).size !== offset + tail.length) throw new Error(`${path}: changed during export`);
			if (output.length > tail.length) writeFileSync(fd, output.subarray(tail.length));
			fsyncSync(fd);
		} finally { closeSync(fd); }
		if (!prior) {
			// Persist the directory entry before acknowledging a new segment, including on retry.
			const folder = openSync(join(dir, "sync", writer), "r");
			try { fsyncSync(folder); } finally { closeSync(folder); }
		}
		advance(db, writer, n, { offset: size, seq, hash: digest(output, prior?.hash), stamp: stamp(path) });
	}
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
		if (writer === local && db.prepare("SELECT 1 FROM history WHERE pending=1 LIMIT 1").get()) continue;
		const last = lastSegment(dir, writer);
		let seq = 0;
		for (let n = 1; n <= Math.max(1, last) || cursor(db, writer, n); n++) {
			const path = pathFor(dir, writer, n);
			if (!existsSync(path)) { warnings.push(`${path}: missing log; finish transferring and retry`); break; }
			const prior = cursor(db, writer, n);
			if (prior) seq = prior.seq;
			const current = stamp(path);
			if (prior?.stamp === current) continue;
			const data = readFileSync(path);
			checkPrefix(path, data, prior);
			if (prior && prior.offset !== data.length && cursor(db, writer, n + 1)) throw new Error(`${path}: closed log changed`);
			const start = seq;
			let offset = prior?.offset ?? 0;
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
			if (!prior && seq === start) {
				if (offset && offset === data.length) warnings.push(`${path}: header without records; finish transferring and retry`);
				break;
			}
			advance(db, writer, n, { offset, seq, hash: digest(data.subarray(prior?.offset ?? 0, offset), prior?.hash),
				stamp: offset === data.length ? current : undefined });
			if (offset !== data.length) break;
		}
	}
	return { records, warnings };
}
