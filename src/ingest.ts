import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import ical from "ical";
import { config } from "./config.ts";
import { ingestHaConfidence } from "./ingest-ha.ts";
import { getMeta, insertEvents, setMeta, upsertSleep, type Db } from "./db.ts";
import type { RawEvent } from "./types.ts";

const ACTIVITY_TYPES = new Set([
  "currentwindow",
  "os.lockscreen.unlocks",
  "afkstatus",
  "web.tab.current",
  "app.editor.activity",
]);

function hostnameFromUrl(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
}

function extractFields(type: string, data: Record<string, unknown>): { app: string | null; title: string | null } {
  const asString = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  switch (type) {
    case "web.tab.current":
      return { app: hostnameFromUrl(data.url), title: asString(data.title) };
    case "app.editor.activity":
      return { app: asString(data.project) ?? asString(data.language), title: asString(data.file) };
    case "afkstatus":
      return { app: asString(data.status), title: null };
    case "os.lockscreen.unlocks":
      return { app: null, title: null };
    default:
      return { app: asString(data.app), title: asString(data.title) };
  }
}

function normalize(
  device: string,
  bucket: string,
  type: string,
  startMs: number,
  endMs: number,
  data: Record<string, unknown>,
): RawEvent | null {
  if (!ACTIVITY_TYPES.has(type)) return null;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const start = Math.round(startMs);
  const end = Math.max(start, Math.round(endMs));
  const { app, title } = extractFields(type, data);
  return {
    device: device || "unknown",
    bucket,
    type,
    startMs: start,
    endMs: end,
    app,
    title,
  };
}

async function findFiles(root: string, predicate: (name: string) => boolean, depth = 4): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, level: number): Promise<void> {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && level < depth) await walk(full, level + 1);
      else if (entry.isFile() && predicate(entry.name)) found.push(full);
    }
  }
  const stat = await fsp.stat(root).catch(() => null);
  if (!stat) return found;
  if (stat.isFile()) {
    if (predicate(path.basename(root))) found.push(root);
    return found;
  }
  await walk(root, 0);
  return found.sort();
}

function copyToTemp(file: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-monitor-"));
  const target = path.join(dir, path.basename(file));
  fs.copyFileSync(file, target);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(file + suffix)) fs.copyFileSync(file + suffix, target + suffix);
  }
  return target;
}

function openSource(file: string): DatabaseSync {
  const open = (target: string) => {
    const db = new DatabaseSync(target, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 8000;");
    // A WAL database on a read-only mount cannot create its -shm file, and the
    // failure only surfaces on the first statement, not on open().
    db.prepare("SELECT count(*) AS n FROM sqlite_master").get();
    return db;
  };
  try {
    return open(file);
  } catch {
    return open(copyToTemp(file));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readAll(
  source: DatabaseSync,
  query: string,
  params: (string | number)[],
): Promise<Record<string, unknown>[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return source.prepare(query).all(...params) as Record<string, unknown>[];
    } catch (error) {
      lastError = error;
      const code = (error as { errcode?: number }).errcode;
      if (code !== 5 && code !== 6) throw error;
      await sleep(250 * (attempt + 1));
    }
  }
  throw lastError;
}

export async function ingestAwsync(db: Db, dirs: string[]): Promise<number> {
  let written = 0;
  for (const dir of dirs) {
    for (const file of await findFiles(dir, (name) => name.endsWith(".db"))) {
      if (path.basename(file) === path.basename(config.dbPath)) continue;
      const metaKey = `awsync:${file}`;
      const watermark = Number(getMeta(db, metaKey) ?? 0);
      const source = openSource(file);
      let rows: Record<string, unknown>[] = [];
      try {
        rows = await readAll(
          source,
          `SELECT e.id AS id, b.name AS bucket, b.type AS type, b.hostname AS hostname,
                  e.starttime / 1000000 AS startMs, e.endtime / 1000000 AS endMs, e.data AS data
           FROM events e JOIN buckets b ON b.id = e.bucketrow
           WHERE e.id > ? ORDER BY e.id ASC`,
          [watermark],
        );
      } finally {
        source.close();
      }
      if (rows.length === 0) continue;
      const events: RawEvent[] = [];
      let maxId = watermark;
      for (const row of rows) {
        maxId = Math.max(maxId, Number(row.id));
        let data: Record<string, unknown> = {};
        try {
          data = JSON.parse(String(row.data ?? "{}"));
        } catch {
          data = {};
        }
        const event = normalize(
          String(row.hostname ?? ""),
          String(row.bucket ?? ""),
          String(row.type ?? ""),
          Number(row.startMs),
          Number(row.endMs),
          data,
        );
        if (event) events.push(event);
      }
      written += insertEvents(db, events);
      setMeta(db, metaKey, String(maxId));
    }
  }
  return written;
}

export async function ingestAwServer(db: Db, files: string[]): Promise<number> {
  let written = 0;
  for (const file of files) {
    for (const dbFile of await findFiles(file, (name) => name.endsWith(".db"))) {
      const metaKey = `awserver:${dbFile}`;
      const watermark = Number(getMeta(db, metaKey) ?? 0);
      const source = openSource(dbFile);
      let rows: Record<string, unknown>[] = [];
      try {
        rows = await readAll(
          source,
          `SELECT e.id AS id, b.type AS type, b.hostname AS hostname, b.id AS bucket,
                  e.timestamp AS ts, e.duration AS duration, e.datastr AS data
           FROM eventmodel e JOIN bucketmodel b ON b.key = e.bucket_id
           WHERE e.id > ? ORDER BY e.id ASC`,
          [watermark],
        );
      } finally {
        source.close();
      }
      if (rows.length === 0) continue;
      const events: RawEvent[] = [];
      let maxId = watermark;
      for (const row of rows) {
        maxId = Math.max(maxId, Number(row.id));
        const startMs = Date.parse(String(row.ts ?? ""));
        if (!Number.isFinite(startMs)) continue;
        const endMs = startMs + Number(row.duration ?? 0) * 1000;
        let data: Record<string, unknown> = {};
        try {
          data = JSON.parse(String(row.data ?? "{}"));
        } catch {
          data = {};
        }
        const event = normalize(
          String(row.hostname ?? ""),
          String(row.bucket ?? ""),
          String(row.type ?? ""),
          startMs,
          endMs,
          data,
        );
        if (event) events.push(event);
      }
      written += insertEvents(db, events);
      setMeta(db, metaKey, String(maxId));
    }
  }
  return written;
}

export async function ingestExports(db: Db, dirs: string[]): Promise<number> {
  let written = 0;
  for (const dir of dirs) {
    for (const file of await findFiles(dir, (name) => name.endsWith(".json"), 2)) {
      const stat = await fsp.stat(file);
      const metaKey = `export:v3:${file}`;
      const previous = getMeta(db, metaKey);
      if (previous === `${stat.size}:${Math.round(stat.mtimeMs)}`) continue;
      let parsed: {
        buckets?: Record<string, { type?: string; hostname?: string; events?: unknown[] }>;
      };
      try {
        parsed = JSON.parse(await fsp.readFile(file, "utf8"));
      } catch {
        continue;
      }
      const events: RawEvent[] = [];
      for (const [key, bucket] of Object.entries(parsed.buckets ?? {})) {
        const type = String(bucket.type ?? "");
        const rawHost = String(bucket.hostname ?? "");
        const device =
          rawHost && rawHost !== "unknown"
            ? rawHost
            : /android/i.test(key)
              ? "phone-legacy"
              : "desktop-legacy";
        for (const raw of bucket.events ?? []) {
          const item = raw as { timestamp?: string; duration?: number; data?: Record<string, unknown> };
          const startMs = Date.parse(String(item.timestamp ?? ""));
          if (!Number.isFinite(startMs)) continue;
          const endMs = startMs + Number(item.duration ?? 0) * 1000;
          const event = normalize(device, key, type, startMs, endMs, item.data ?? {});
          if (event) events.push(event);
        }
      }
      written += insertEvents(db, events);
      setMeta(db, metaKey, `${stat.size}:${Math.round(stat.mtimeMs)}`);
    }
  }
  return written;
}

async function readIcs(source: string): Promise<string> {
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`ICS fetch failed (${response.status}): ${source}`);
    return response.text();
  }
  return fsp.readFile(source, "utf8");
}

function confirmOverlapping(db: Db, startMs: number, endMs: number): void {
  const span = endMs - startMs;
  if (span <= 0) return;
  const rows = db
    .prepare("SELECT id, start_ms, end_ms FROM sleep WHERE state = 'pending'")
    .all() as { id: number; start_ms: number; end_ms: number }[];
  for (const row of rows) {
    const overlap = Math.min(row.end_ms, endMs) - Math.max(row.start_ms, startMs);
    if (overlap / span >= 0.5) {
      db.prepare("UPDATE sleep SET state = 'confirmed', decided_ms = ? WHERE id = ?").run(Date.now(), row.id);
    }
  }
}

export async function ingestIcs(db: Db, sources: string[]): Promise<number> {
  let written = 0;
  for (const source of sources) {
    const text = await readIcs(source);
    const parsed = ical.parseICS(text);
    for (const [key, component] of Object.entries(parsed)) {
      if (component.type !== "VEVENT") continue;
      const summary = String(component.summary ?? "");
      if (!config.sleepTitlePattern.test(summary)) continue;
      const start = component.start;
      const end = component.end;
      if (!start || !end) continue;
      const startMs = start.getTime();
      const endMs = end.getTime();
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
      if (new Date(startMs).getUTCFullYear() < config.sleepMinYear) continue;
      const uid = String(component.uid ?? key);
      const hours = (endMs - startMs) / 3_600_000;
      const existing = db.prepare("SELECT start_ms, end_ms, kind FROM sleep WHERE uid = ?").get(uid) as
        | { start_ms: number; end_ms: number; kind: string }
        | undefined;
      if (existing) {
        if (existing.start_ms === startMs && existing.end_ms === endMs) continue;
        db.prepare("UPDATE sleep SET start_ms = ?, end_ms = ?, kind = ? WHERE uid = ?").run(
          startMs,
          endMs,
          hours >= 1.5 ? "night" : "nap",
          uid,
        );
        confirmOverlapping(db, startMs, endMs);
        continue;
      }
      upsertSleep(db, {
        startMs,
        endMs,
        kind: hours >= 1.5 ? "night" : "nap",
        source: "calendar",
        state: "confirmed",
        uid,
        key: `cal:${uid}`,
        decidedMs: Date.now(),
      });
      written += 1;
      confirmOverlapping(db, startMs, endMs);
    }
  }
  return written;
}

export async function ingestAll(db: Db): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  result.awsync = await ingestAwsync(db, config.awsyncDirs);
  result.awserver = await ingestAwServer(db, config.awserverDbs);
  result.exports = await ingestExports(db, config.exportDirs);
  result.ics = await ingestIcs(db, config.icsSources);
  result.confidence = await ingestHaConfidence(db);
  return result;
}
