import { DatabaseSync } from "node:sqlite";
import type { RawEvent, SleepKind, SleepRow, SleepSource, SleepState } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS event (
  id INTEGER PRIMARY KEY,
  device TEXT NOT NULL,
  bucket TEXT NOT NULL,
  type TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  app TEXT,
  title TEXT,
  value REAL
);
CREATE UNIQUE INDEX IF NOT EXISTS event_identity
  ON event(device, bucket, start_ms, end_ms, ifnull(app,''), ifnull(title,''));
CREATE INDEX IF NOT EXISTS event_window ON event(start_ms, end_ms);
CREATE INDEX IF NOT EXISTS event_type_window ON event(type, start_ms);

CREATE TABLE IF NOT EXISTS sleep (
  id INTEGER PRIMARY KEY,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL,
  uid TEXT,
  key TEXT NOT NULL,
  score REAL,
  features TEXT,
  notified_ms INTEGER,
  decided_ms INTEGER,
  created_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sleep_key ON sleep(key);
CREATE UNIQUE INDEX IF NOT EXISTS sleep_uid ON sleep(uid) WHERE uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS sleep_window ON sleep(start_ms, end_ms);

CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`;

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA synchronous=NORMAL;");
  db.exec(SCHEMA);
  const columns = db.prepare("PRAGMA table_info(event)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "value")) {
    db.exec("ALTER TABLE event ADD COLUMN value REAL;");
  }
  return db;
}

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare("SELECT v FROM meta WHERE k = ?").get(key) as { v: string } | undefined;
  return row?.v ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare(
    "INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
  ).run(key, value);
}

export function insertEvents(db: Db, events: RawEvent[]): number {
  if (events.length === 0) return 0;
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO event(device, bucket, type, start_ms, end_ms, app, title, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  let written = 0;
  db.exec("BEGIN");
  try {
    for (const event of events) {
      const result = stmt.run(
        event.device,
        event.bucket,
        event.type,
        event.startMs,
        event.endMs,
        event.app,
        event.title,
        event.value ?? null,
      );
      written += Number(result.changes);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return written;
}

export function eventsBetween(db: Db, startMs: number, endMs: number): RawEvent[] {
  return db
    .prepare(
      "SELECT device, bucket, type, start_ms AS startMs, end_ms AS endMs, app, title, value FROM event WHERE end_ms >= ? AND start_ms <= ? ORDER BY start_ms ASC",
    )
    .all(startMs, endMs) as unknown as RawEvent[];
}

export function sleepBetween(db: Db, startMs: number, endMs: number): SleepRow[] {
  return db
    .prepare(
      "SELECT * FROM sleep WHERE end_ms >= ? AND start_ms <= ? ORDER BY start_ms ASC",
    )
    .all(startMs, endMs) as unknown as SleepRow[];
}

export function allSleep(db: Db): SleepRow[] {
  return db.prepare("SELECT * FROM sleep ORDER BY start_ms ASC").all() as unknown as SleepRow[];
}

export interface SleepInput {
  startMs: number;
  endMs: number;
  kind: SleepKind;
  source: SleepSource;
  state: SleepState;
  uid?: string | null;
  key: string;
  score?: number | null;
  features?: string | null;
  notifiedMs?: number | null;
  decidedMs?: number | null;
}

export function upsertSleep(db: Db, input: SleepInput): void {
  db.prepare(
    `INSERT INTO sleep(start_ms, end_ms, kind, source, state, uid, key, score, features, notified_ms, decided_ms, created_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       end_ms = MAX(sleep.end_ms, excluded.end_ms),
       start_ms = MIN(sleep.start_ms, excluded.start_ms),
       score = COALESCE(excluded.score, sleep.score),
       features = COALESCE(excluded.features, sleep.features)`,
  ).run(
    input.startMs,
    input.endMs,
    input.kind,
    input.source,
    input.state,
    input.uid ?? null,
    input.key,
    input.score ?? null,
    input.features ?? null,
    input.notifiedMs ?? null,
    input.decidedMs ?? null,
    Date.now(),
  );
}

export function findSleepByUid(db: Db, uid: string): SleepRow | null {
  return (db.prepare("SELECT * FROM sleep WHERE uid = ?").get(uid) as unknown as SleepRow) ?? null;
}

export function findSleepById(db: Db, id: number): SleepRow | null {
  return (db.prepare("SELECT * FROM sleep WHERE id = ?").get(id) as unknown as SleepRow) ?? null;
}

export function pendingSleep(db: Db): SleepRow[] {
  return db
    .prepare("SELECT * FROM sleep WHERE state = 'pending' ORDER BY start_ms ASC")
    .all() as unknown as SleepRow[];
}

export function setSleepState(db: Db, id: number, state: SleepState, decidedMs = Date.now()): void {
  db.prepare("UPDATE sleep SET state = ?, decided_ms = ? WHERE id = ?").run(state, decidedMs, id);
}

export function prunePending(db: Db, olderThanMs: number): number {
  const result = db
    .prepare("DELETE FROM sleep WHERE state = 'pending' AND notified_ms IS NULL AND end_ms < ?")
    .run(olderThanMs);
  return Number(result.changes);
}

export function markNotified(db: Db, ids: number[], notifiedMs = Date.now()): void {
  if (ids.length === 0) return;
  const stmt = db.prepare("UPDATE sleep SET notified_ms = ? WHERE id = ?");
  db.exec("BEGIN");
  try {
    for (const id of ids) stmt.run(notifiedMs, id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
