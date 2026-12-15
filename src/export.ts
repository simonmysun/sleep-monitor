import type { Db } from "./db.ts";

interface EventRow {
  device: string;
  bucket: string;
  type: string;
  start_ms: number;
  end_ms: number;
  start_ns: string | null;
  end_ns: string | null;
  duration_s: number | null;
  app: string | null;
  title: string | null;
  classname: string | null;
  package: string | null;
  url: string | null;
  audible: number | null;
  incognito: number | null;
  tab_count: number | null;
  project: string | null;
  language: string | null;
  file: string | null;
  status: string | null;
}

interface BucketRow {
  id: string;
  type: string;
  client: string | null;
  hostname: string | null;
  created: string | null;
  data: string | null;
  metadata: string | null;
  last_updated: string | null;
}

export interface ExportOptions {
  sinceMs?: number;
  untilMs?: number;
  includeDerived?: boolean;
}

export interface ExportedBucket {
  id: string;
  created: string | null;
  name: null;
  type: string;
  client: string | null;
  hostname: string | null;
  data: Record<string, unknown>;
  metadata?: unknown;
  last_updated?: unknown;
  events: { timestamp: string; duration: number; data: Record<string, unknown> }[];
}

export interface AwExport {
  buckets: Record<string, ExportedBucket>;
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function formatNsToIso(nsText: string | null, fallbackMs: number): string {
  const ns = nsText ? BigInt(nsText) : BigInt(Math.round(fallbackMs)) * 1_000_000n;
  let seconds = ns / 1_000_000_000n;
  let nanos = ns % 1_000_000_000n;
  if (nanos < 0n) {
    nanos += 1_000_000_000n;
    seconds -= 1n;
  }
  const iso = new Date(Number(seconds) * 1000).toISOString();
  const base = iso.slice(0, 19);
  let fraction = nanos.toString().padStart(9, "0");
  if (nanos % 1000n === 0n) fraction = fraction.slice(0, 6);
  return `${base}.${fraction}+00:00`;
}

function buildData(row: EventRow): Record<string, unknown> {
  switch (row.type) {
    case "afkstatus": {
      const status = row.status ?? row.app;
      return status === null ? {} : { status };
    }
    case "web.tab.current": {
      const data: Record<string, unknown> = {};
      if (row.url !== null) data.url = row.url;
      if (row.title !== null) data.title = row.title;
      if (row.audible !== null) data.audible = row.audible !== 0;
      if (row.incognito !== null) data.incognito = row.incognito !== 0;
      if (row.tab_count !== null) data.tabCount = row.tab_count;
      return data;
    }
    case "app.editor.activity": {
      const data: Record<string, unknown> = {};
      if (row.file !== null) data.file = row.file;
      if (row.language !== null) data.language = row.language;
      if (row.project !== null) data.project = row.project;
      return data;
    }
    case "currentwindow": {
      if (row.classname !== null || row.package !== null) {
        const data: Record<string, unknown> = { app: row.app };
        if (row.classname !== null) data.classname = row.classname;
        if (row.package !== null) data.package = row.package;
        return data;
      }
      const data: Record<string, unknown> = { app: row.app };
      if (row.title !== null) data.title = row.title;
      return data;
    }
    default:
      return {};
  }
}

export function exportActivityWatch(db: Db, options: ExportOptions = {}): AwExport {
  const bucketRows = db
    .prepare(
      "SELECT id, type, client, hostname, created, data, metadata, last_updated FROM bucket ORDER BY id",
    )
    .all() as unknown as BucketRow[];
  const buckets: Record<string, ExportedBucket> = {};
  for (const row of bucketRows) {
    const bucket: ExportedBucket = {
      id: row.id,
      created: row.created,
      name: null,
      type: row.type,
      client: row.client,
      hostname: row.hostname,
      data: parseJson<Record<string, unknown>>(row.data, {}),
      events: [],
    };
    if (row.metadata !== null) bucket.metadata = parseJson<unknown>(row.metadata, null);
    if (row.last_updated !== null) bucket.last_updated = parseJson<unknown>(row.last_updated, null);
    buckets[row.id] = bucket;
  }

  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (!options.includeDerived) {
    conditions.push("type NOT IN ('sleep_confidence', 'sleep_confidence_hourly')");
  }
  if (options.sinceMs !== undefined) {
    conditions.push("end_ms >= ?");
    params.push(options.sinceMs);
  }
  if (options.untilMs !== undefined) {
    conditions.push("start_ms <= ?");
    params.push(options.untilMs);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const stmt = db.prepare(
    `SELECT device, bucket, type, start_ms, end_ms, start_ns, end_ns, duration_s, app, title,
            classname, package, url, audible, incognito, tab_count, project, language, file, status
     FROM event ${where}
     ORDER BY bucket, start_ms, id`,
  );
  for (const row of stmt.iterate(...params) as Iterable<EventRow>) {
    const bucket =
      buckets[row.bucket] ??
      (buckets[row.bucket] = {
        id: row.bucket,
        created: null,
        name: null,
        type: row.type,
        client: null,
        hostname: null,
        data: {},
        events: [],
      });
    const duration =
      row.duration_s ??
      (row.start_ns !== null && row.end_ns !== null
        ? Number(BigInt(row.end_ns) - BigInt(row.start_ns)) / 1e9
        : (row.end_ms - row.start_ms) / 1000);
    bucket.events.push({
      timestamp: formatNsToIso(row.start_ns, row.start_ms),
      duration,
      data: buildData(row),
    });
  }
  if (options.sinceMs !== undefined || options.untilMs !== undefined) {
    for (const [id, bucket] of Object.entries(buckets)) {
      if (bucket.events.length === 0) delete buckets[id];
    }
  }
  return { buckets };
}
