import { DatabaseSync } from "node:sqlite";
import type { BucketMeta, RawEvent, SleepKind, SleepRow, SleepSource, SleepState } from "./types.ts";

const EVENT_COLUMN_DEFS: [string, string][] = [
  ["id", "INTEGER PRIMARY KEY"],
  ["device", "TEXT NOT NULL"],
  ["bucket", "TEXT NOT NULL"],
  ["type", "TEXT NOT NULL"],
  ["start_ms", "INTEGER NOT NULL"],
  ["end_ms", "INTEGER NOT NULL"],
  ["start_ns", "TEXT"],
  ["end_ns", "TEXT"],
  ["duration_s", "REAL"],
  ["app", "TEXT"],
  ["title", "TEXT"],
  ["value", "REAL"],
  ["classname", "TEXT"],
  ["package", "TEXT"],
  ["url", "TEXT"],
  ["audible", "INTEGER"],
  ["incognito", "INTEGER"],
  ["tab_count", "INTEGER"],
  ["project", "TEXT"],
  ["language", "TEXT"],
  ["file", "TEXT"],
  ["status", "TEXT"],
];

const EVENT_OUTSIDE_KEYS = new Set(["id"]);

const EVENT_INSERT_COLUMNS = EVENT_COLUMN_DEFS.map(([name]) => name).filter(
  (name) => !EVENT_OUTSIDE_KEYS.has(name),
);

const IDENTITY_INDEX_SQL =
  "CREATE UNIQUE INDEX event_identity ON event(device, bucket, start_ms, end_ms, " +
  "ifnull(app,''), ifnull(title,''), ifnull(url,''), ifnull(classname,''), ifnull(package,''), ifnull(file,''))";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS event (
  id INTEGER PRIMARY KEY,
  device TEXT NOT NULL,
  bucket TEXT NOT NULL,
  type TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  start_ns TEXT,
  end_ns TEXT,
  duration_s REAL,
  app TEXT,
  title TEXT,
  value REAL,
  classname TEXT,
  package TEXT,
  url TEXT,
  audible INTEGER,
  incognito INTEGER,
  tab_count INTEGER,
  project TEXT,
  language TEXT,
  file TEXT,
  status TEXT
);
CREATE INDEX IF NOT EXISTS event_window ON event(start_ms, end_ms);
CREATE INDEX IF NOT EXISTS event_type_window ON event(type, start_ms);

CREATE TABLE IF NOT EXISTS bucket (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT '',
  client TEXT,
  hostname TEXT,
  created TEXT,
  data TEXT,
  metadata TEXT,
  last_updated TEXT
);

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

CREATE TABLE IF NOT EXISTS calendar_event (
  uid TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0,
  location TEXT
);
CREATE INDEX IF NOT EXISTS calendar_event_window ON calendar_event(start_ms, end_ms);

CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`;

export type Db = DatabaseSync;

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function ensureEventSchema(db: Db): void {
  const existing = new Set(
    (db.prepare("PRAGMA table_info(event)").all() as { name: string }[]).map((column) => column.name),
  );
  for (const [name, definition] of EVENT_COLUMN_DEFS) {
    if (existing.has(name)) continue;
    const alterDefinition = definition.replace(/\s+PRIMARY KEY$/, "");
    db.exec(`ALTER TABLE event ADD COLUMN ${name} ${alterDefinition};`);
  }
  const index = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'event_identity'")
    .get() as { sql: string } | undefined;
  if (!index || normalizeSql(index.sql) !== normalizeSql(IDENTITY_INDEX_SQL)) {
    db.exec("DROP INDEX IF EXISTS event_identity;");
    db.exec(`${IDENTITY_INDEX_SQL};`);
  }
}

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA synchronous=NORMAL;");
  db.exec("PRAGMA busy_timeout=8000;");
  db.exec(SCHEMA);
  ensureEventSchema(db);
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

export function deleteMeta(db: Db, pattern: string): void {
  db.prepare("DELETE FROM meta WHERE k LIKE ?").run(pattern);
}

export function upsertBuckets(db: Db, buckets: BucketMeta[]): void {
  if (buckets.length === 0) return;
  const stmt = db.prepare(
    `INSERT INTO bucket(id, type, client, hostname, created, data, metadata, last_updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       type = excluded.type,
       client = COALESCE(excluded.client, bucket.client),
       hostname = COALESCE(excluded.hostname, bucket.hostname),
       created = COALESCE(excluded.created, bucket.created),
       data = COALESCE(excluded.data, bucket.data),
       metadata = COALESCE(excluded.metadata, bucket.metadata),
       last_updated = COALESCE(excluded.last_updated, bucket.last_updated)`,
  );
  db.exec("BEGIN");
  try {
    for (const bucket of buckets) {
      stmt.run(
        bucket.id,
        bucket.type,
        bucket.client ?? null,
        bucket.hostname ?? null,
        bucket.created ?? null,
        bucket.data ?? null,
        bucket.metadata ?? null,
        bucket.lastUpdated ?? null,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function insertEvents(db: Db, events: RawEvent[]): number {
  if (events.length === 0) return 0;
  const columns = EVENT_INSERT_COLUMNS.join(", ");
  const placeholders = EVENT_INSERT_COLUMNS.map(() => "?").join(", ");
  const stmt = db.prepare(`INSERT OR IGNORE INTO event(${columns}) VALUES (${placeholders})`);
  let written = 0;
  db.exec("BEGIN");
  try {
    for (const event of events) {
      const value = {
        device: event.device,
        bucket: event.bucket,
        type: event.type,
        start_ms: event.startMs,
        end_ms: event.endMs,
        start_ns: event.startNs ?? null,
        end_ns: event.endNs ?? null,
        duration_s: event.durationS ?? null,
        app: event.app,
        title: event.title,
        value: event.value ?? null,
        classname: event.classname ?? null,
        package: event.package ?? null,
        url: event.url ?? null,
        audible: event.audible ?? null,
        incognito: event.incognito ?? null,
        tab_count: event.tabCount ?? null,
        project: event.project ?? null,
        language: event.language ?? null,
        file: event.file ?? null,
        status: event.status ?? null,
      } as Record<string, unknown>;
      const params = EVENT_INSERT_COLUMNS.map((name) => value[name] ?? null);
      const result = stmt.run(...(params as (string | number | null)[]));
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

export interface CalendarEventInput {
  uid: string;
  summary: string;
  startMs: number;
  endMs: number;
  allDay?: boolean;
  location?: string | null;
}

export interface CalendarEventRow {
  uid: string;
  summary: string;
  start_ms: number;
  end_ms: number;
  all_day: number;
  location: string | null;
}

export function replaceCalendarEvents(db: Db, events: CalendarEventInput[]): void {
  const stmt = db.prepare(
    "INSERT OR REPLACE INTO calendar_event(uid, summary, start_ms, end_ms, all_day, location) VALUES (?, ?, ?, ?, ?, ?)",
  );
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM calendar_event");
    for (const event of events) {
      stmt.run(
        event.uid,
        event.summary,
        event.startMs,
        event.endMs,
        event.allDay ? 1 : 0,
        event.location ?? null,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function calendarEventsBetween(db: Db, startMs: number, endMs: number): CalendarEventRow[] {
  return db
    .prepare(
      "SELECT uid, summary, start_ms, end_ms, all_day, location FROM calendar_event WHERE end_ms >= ? AND start_ms <= ? ORDER BY start_ms ASC",
    )
    .all(startMs, endMs) as unknown as CalendarEventRow[];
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
