import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import ical from "ical";
import { config } from "./config.ts";
import { ingestHaConfidence } from "./ingest-ha.ts";
import {
  getMeta,
  insertEvents,
  replaceCalendarEvents,
  setMeta,
  upsertBuckets,
  upsertSleep,
  type CalendarEventInput,
  type Db,
} from "./db.ts";
import type { BucketMeta, RawEvent } from "./types.ts";
import { localDateTimeToMs, localDay, parseLocalDate } from "./util.ts";

const ACTIVITY_TYPES = new Set([
  "currentwindow",
  "os.lockscreen.unlocks",
  "afkstatus",
  "web.tab.current",
  "app.editor.activity",
]);

const ISO_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/;

export function parseIsoToNs(value: string): string | null {
  const match = ISO_PATTERN.exec(value.trim());
  if (!match) return null;
  const [, date, hour, minute, second, fraction = "", zone = "Z"] = match;
  const baseMs = Date.parse(`${date}T${hour}:${minute}:${second}Z`);
  if (!Number.isFinite(baseMs)) return null;
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const digits = zone.slice(1).replace(":", "");
    offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
  }
  const fractional = (fraction + "000000000").slice(0, 9);
  const ns =
    (BigInt(baseMs) - BigInt(offsetMinutes) * 60_000n) * 1_000_000n + BigInt(fractional);
  return ns.toString();
}

function hostnameFromUrl(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
}

interface ExtractedFields {
  app: string | null;
  title: string | null;
  classname: string | null;
  package: string | null;
  url: string | null;
  audible: number | null;
  incognito: number | null;
  tabCount: number | null;
  project: string | null;
  language: string | null;
  file: string | null;
  status: string | null;
}

function extractFields(type: string, data: Record<string, unknown>): ExtractedFields {
  const asString = (value: unknown): string | null =>
    typeof value === "string" ? value : null;
  const asFlag = (value: unknown): number | null => {
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "number" && Number.isFinite(value)) return value ? 1 : 0;
    return null;
  };
  const asInteger = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
  const fields: ExtractedFields = {
    app: null,
    title: null,
    classname: null,
    package: null,
    url: null,
    audible: null,
    incognito: null,
    tabCount: null,
    project: null,
    language: null,
    file: null,
    status: null,
  };
  switch (type) {
    case "web.tab.current":
      return {
        ...fields,
        app: hostnameFromUrl(data.url),
        title: asString(data.title),
        url: asString(data.url),
        audible: asFlag(data.audible),
        incognito: asFlag(data.incognito),
        tabCount: asInteger(data.tabCount),
      };
    case "app.editor.activity":
      return {
        ...fields,
        app: asString(data.project) ?? asString(data.language),
        title: asString(data.file),
        project: asString(data.project),
        language: asString(data.language),
        file: asString(data.file),
      };
    case "afkstatus": {
      const status = asString(data.status);
      return { ...fields, app: status, status };
    }
    case "os.lockscreen.unlocks":
      return fields;
    default:
      return {
        ...fields,
        app: asString(data.app),
        title: asString(data.title),
        classname: asString(data.classname),
        package: asString(data.package),
      };
  }
}

function normalize(
  device: string,
  bucket: string,
  type: string,
  startNs: string,
  endNs: string,
  data: Record<string, unknown>,
  durationS: number | null = null,
): RawEvent | null {
  if (!ACTIVITY_TYPES.has(type)) return null;
  let start: bigint;
  let end: bigint;
  try {
    start = BigInt(startNs);
    end = BigInt(endNs);
  } catch {
    return null;
  }
  if (end < start) end = start;
  const fields = extractFields(type, data);
  return {
    device: device || "unknown",
    bucket,
    type,
    startMs: Number(start / 1_000_000n),
    endMs: Number(end / 1_000_000n),
    startNs: start.toString(),
    endNs: end.toString(),
    durationS: durationS ?? Number(end - start) / 1e9,
    ...fields,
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

function tableColumns(source: DatabaseSync, table: string): Set<string> {
  return new Set(
    (source.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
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
      const buckets: BucketMeta[] = [];
      try {
        const columns = tableColumns(source, "buckets");
        const dataExpr = columns.has("data") ? "data" : "NULL";
        const bucketRows = source
          .prepare(`SELECT name, type, client, hostname, created, ${dataExpr} AS data FROM buckets`)
          .all() as Record<string, unknown>[];
        for (const row of bucketRows) {
          buckets.push({
            id: String(row.name ?? ""),
            type: String(row.type ?? ""),
            client: (row.client as string | null) ?? null,
            hostname: (row.hostname as string | null) ?? null,
            created: (row.created as string | null) ?? null,
            data: typeof row.data === "string" ? row.data : null,
          });
        }
        rows = await readAll(
          source,
          `SELECT e.id AS id, b.name AS bucket, b.type AS type, b.hostname AS hostname,
                  CAST(e.starttime AS TEXT) AS startNs, CAST(e.endtime AS TEXT) AS endNs, e.data AS data
           FROM events e JOIN buckets b ON b.id = e.bucketrow
           WHERE e.id > ? ORDER BY e.id ASC`,
          [watermark],
        );
      } finally {
        source.close();
      }
      upsertBuckets(db, buckets);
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
          String(row.startNs ?? "0"),
          String(row.endNs ?? "0"),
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
      const buckets: BucketMeta[] = [];
      try {
        const bucketRows = source
          .prepare("SELECT id, name, type, client, hostname, created, datastr FROM bucketmodel")
          .all() as Record<string, unknown>[];
        for (const row of bucketRows) {
          buckets.push({
            id: String(row.id ?? ""),
            type: String(row.type ?? ""),
            client: (row.client as string | null) ?? null,
            hostname: (row.hostname as string | null) ?? null,
            created: (row.created as string | null) ?? null,
            data: typeof row.datastr === "string" ? row.datastr : null,
          });
        }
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
      upsertBuckets(db, buckets);
      if (rows.length === 0) continue;
      const events: RawEvent[] = [];
      let maxId = watermark;
      for (const row of rows) {
        maxId = Math.max(maxId, Number(row.id));
        const startNs = parseIsoToNs(String(row.ts ?? ""));
        if (!startNs) continue;
        const duration = Number(row.duration ?? 0);
        const endNs = (
          BigInt(startNs) + BigInt(Math.round((Number.isFinite(duration) ? duration : 0) * 1e9))
        ).toString();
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
          startNs,
          endNs,
          data,
          Number.isFinite(duration) ? duration : null,
        );
        if (event) events.push(event);
      }
      written += insertEvents(db, events);
      setMeta(db, metaKey, String(maxId));
    }
  }
  return written;
}

interface ExportBucket {
  id?: string;
  name?: string | null;
  type?: string;
  hostname?: string;
  client?: string;
  created?: string;
  data?: Record<string, unknown>;
  metadata?: Record<string, unknown> | null;
  last_updated?: string | null;
  events?: unknown[];
}

export async function ingestExports(db: Db, dirs: string[]): Promise<number> {
  let written = 0;
  for (const dir of dirs) {
    for (const file of await findFiles(dir, (name) => name.endsWith(".json"), 2)) {
      const stat = await fsp.stat(file);
      const metaKey = `export:v4:${file}`;
      const previous = getMeta(db, metaKey);
      if (previous === `${stat.size}:${Math.round(stat.mtimeMs)}`) continue;
      let parsed: { buckets?: Record<string, ExportBucket> };
      try {
        parsed = JSON.parse(await fsp.readFile(file, "utf8"));
      } catch {
        continue;
      }
      const events: RawEvent[] = [];
      const buckets: BucketMeta[] = [];
      for (const [key, bucket] of Object.entries(parsed.buckets ?? {})) {
        const type = String(bucket.type ?? "");
        const rawHost = String(bucket.hostname ?? "");
        const device =
          rawHost && rawHost !== "unknown"
            ? rawHost
            : /android/i.test(key)
              ? "phone-legacy"
              : "desktop-legacy";
        buckets.push({
          id: key,
          type,
          client: bucket.client ?? null,
          hostname: rawHost || null,
          created: bucket.created ?? null,
          data: bucket.data ? JSON.stringify(bucket.data) : null,
          metadata: bucket.metadata ? JSON.stringify(bucket.metadata) : null,
          lastUpdated: bucket.last_updated ?? null,
        });
        for (const raw of bucket.events ?? []) {
          const item = raw as { timestamp?: string; duration?: number; data?: Record<string, unknown> };
          const startNs = parseIsoToNs(String(item.timestamp ?? ""));
          if (!startNs) continue;
          const duration = Number(item.duration ?? 0);
          const safeDuration = Number.isFinite(duration) ? duration : 0;
          const endNs = (
            BigInt(startNs) + BigInt(Math.round(safeDuration * 1e9))
          ).toString();
          const event = normalize(
            device,
            key,
            type,
            startNs,
            endNs,
            item.data ?? {},
            Number.isFinite(duration) ? duration : null,
          );
          if (event) events.push(event);
        }
      }
      upsertBuckets(db, buckets);
      written += insertEvents(db, events);
      setMeta(db, metaKey, `${stat.size}:${Math.round(stat.mtimeMs)}`);
    }
  }
  return written;
}

async function readIcs(source: string): Promise<string> {
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, {
      headers: { accept: "text/calendar", "cache-control": "no-cache", pragma: "no-cache" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`ICS fetch failed (${response.status}): ${source}`);
    return response.text();
  }
  return fsp.readFile(source, "utf8");
}

function reconcileCalendar(db: Db): number {
  const calendar = db
    .prepare("SELECT start_ms, end_ms FROM sleep WHERE source = 'calendar' AND state = 'confirmed'")
    .all() as { start_ms: number; end_ms: number }[];
  if (calendar.length === 0) return 0;
  const inferred = db
    .prepare("SELECT id, start_ms, end_ms FROM sleep WHERE source = 'inferred'")
    .all() as { id: number; start_ms: number; end_ms: number }[];
  const remove = db.prepare("DELETE FROM sleep WHERE id = ?");
  let removed = 0;
  for (const row of inferred) {
    const span = row.end_ms - row.start_ms;
    for (const event of calendar) {
      const overlap = Math.min(row.end_ms, event.end_ms) - Math.max(row.start_ms, event.start_ms);
      if (overlap <= 0) continue;
      const reference = Math.min(span, event.end_ms - event.start_ms);
      if (reference > 0 && overlap / reference >= 0.5) {
        remove.run(row.id);
        removed += 1;
        break;
      }
    }
  }
  return removed;
}

const DAY_MS = 86_400_000;

function isAllDaySpan(start: Date, end: Date): boolean {
  const span = end.getTime() - start.getTime();
  if (span < DAY_MS || span % DAY_MS !== 0) return false;
  return start.getTime() % DAY_MS === end.getTime() % DAY_MS;
}

const ICS_DATETIME_PROPS = new Set(["DTSTART", "DTEND", "EXDATE", "RECURRENCE-ID"]);

function parseIcsParams(text: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const part of text.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim().toUpperCase();
    const value = part.slice(index + 1).trim().replace(/^"(.*)"$/, "$1");
    params[key] = value;
  }
  return params;
}

function resolveIcsZone(tzid: string | undefined, fallback: string): string {
  if (!tzid) return fallback;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tzid });
    return tzid;
  } catch {
    return fallback;
  }
}

function formatUtcStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function normalizeIcsDateValue(
  raw: string,
  params: Record<string, string>,
  defaultTimeZone: string,
): string {
  const value = raw.trim();
  if (value === "") return raw;
  const isDateOnly = params.VALUE?.toUpperCase() === "DATE" || /^\d{8}$/.test(value);
  if (isDateOnly) {
    const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
    return match ? `${match[1]}${match[2]}${match[3]}T000000Z` : raw;
  }
  if (/[zZ]$/.test(value)) return `${value.slice(0, -1)}Z`;
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?$/.exec(value);
  if (!match) return raw;
  const zone = resolveIcsZone(params.TZID, defaultTimeZone);
  const ms = localDateTimeToMs(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] ?? "0"),
    zone,
  );
  return formatUtcStamp(ms);
}

function normalizeIcsLine(line: string, defaultTimeZone: string): string {
  const colon = line.indexOf(":");
  if (colon === -1) return line;
  const head = line.slice(0, colon);
  const parts = head.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const name = parts[0].trim();
  if (!ICS_DATETIME_PROPS.has(name.toUpperCase())) return line;
  const params = parseIcsParams(parts.slice(1).join(";"));
  const value = line.slice(colon + 1);
  const values = name.toUpperCase() === "EXDATE" ? value.split(",") : [value];
  const converted = values.map((item) => normalizeIcsDateValue(item, params, defaultTimeZone));
  return `${name}:${converted.join(",")}`;
}

export function normalizeIcs(text: string, defaultTimeZone: string): string {
  const unfolded: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (/^[ \t]/.test(raw) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += raw.slice(1);
    } else {
      unfolded.push(raw);
    }
  }
  return unfolded.map((line) => normalizeIcsLine(line, defaultTimeZone)).join("\r\n");
}

function utcDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDaysToDateKey(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export async function ingestIcs(db: Db, sources: string[]): Promise<number> {
  let written = 0;
  const calendarEvents: CalendarEventInput[] = [];
  const now = Date.now();
  const horizonStart = now - 3 * 365 * DAY_MS;
  const horizonEnd = now + 365 * DAY_MS;
  for (const source of sources) {
    const text = await readIcs(source);
    const parsed = ical.parseICS(normalizeIcs(text, config.timeZone));
    for (const [key, rawComponent] of Object.entries(parsed)) {
      const component = rawComponent as typeof rawComponent & {
        rrule?: { between?: (after: Date, before: Date, inc: boolean) => Date[] };
      };
      if (component.type !== "VEVENT") continue;
      const summary = String(component.summary ?? "");
      const start = component.start;
      const end = component.end;
      if (!start || !end) continue;
      const rawStartMs = start.getTime();
      const rawEndMs = end.getTime();
      if (!Number.isFinite(rawStartMs) || !Number.isFinite(rawEndMs) || rawEndMs <= rawStartMs) continue;
      const uid = String(component.uid ?? key);
      const location = typeof component.location === "string" ? component.location : null;
      const allDay = isAllDaySpan(start, end);
      const allDayDays = allDay ? Math.round((rawEndMs - rawStartMs) / DAY_MS) : 0;
      const startMs = allDay ? parseLocalDate(utcDateKey(rawStartMs), config.timeZone) : rawStartMs;
      const endMs = allDay ? parseLocalDate(utcDateKey(rawEndMs), config.timeZone) : rawEndMs;
      const rrule = component.rrule;
      if (rrule && typeof rrule.between === "function") {
        let occurrences: Date[] = [];
        try {
          occurrences = rrule.between(new Date(horizonStart), new Date(horizonEnd), true);
        } catch {
          occurrences = [];
        }
        const excluded = new Set<string>(
          component.exdate ? Object.keys(component.exdate as Record<string, unknown>) : [],
        );
        const duration = rawEndMs - rawStartMs;
        for (const occurrence of occurrences) {
          const occurrenceKey = occurrence.toISOString().slice(0, 10);
          if (excluded.has(occurrenceKey)) continue;
          const occurrenceStart = occurrence.getTime();
          const occurrenceStartMs = allDay
            ? parseLocalDate(occurrenceKey, config.timeZone)
            : occurrenceStart;
          const occurrenceEndMs = allDay
            ? parseLocalDate(addDaysToDateKey(occurrenceKey, allDayDays), config.timeZone)
            : occurrenceStart + duration;
          calendarEvents.push({
            uid: `${uid}#${occurrenceStart}`,
            summary,
            startMs: occurrenceStartMs,
            endMs: occurrenceEndMs,
            allDay,
            location,
          });
        }
      } else {
        calendarEvents.push({ uid, summary, startMs, endMs, allDay, location });
      }
      if (!config.sleepTitlePattern.test(summary)) continue;
      if (Number(localDay(startMs, config.timeZone).slice(0, 4)) < config.sleepMinYear) continue;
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
    }
  }
  replaceCalendarEvents(db, calendarEvents);
  reconcileCalendar(db);
  return written;
}

export interface IngestResult {
  counts: Record<string, number>;
  errors: Record<string, string>;
}

export async function ingestAll(db: Db): Promise<IngestResult> {
  const counts: Record<string, number> = {};
  const errors: Record<string, string> = {};
  const step = async (name: string, task: () => Promise<number>): Promise<void> => {
    try {
      counts[name] = await task();
    } catch (error) {
      errors[name] = error instanceof Error ? error.message : String(error);
      console.error(new Date().toISOString(), "ingest", name, "failed", errors[name]);
    }
  };
  await step("awsync", () => ingestAwsync(db, config.awsyncDirs));
  await step("awserver", () => ingestAwServer(db, config.awserverDbs));
  await step("exports", () => ingestExports(db, config.exportDirs));
  await step("ics", () => ingestIcs(db, config.icsSources));
  await step("confidence", () => ingestHaConfidence(db));
  return { counts, errors };
}
