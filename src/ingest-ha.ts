import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import { insertEvents, type Db } from "./db.ts";
import { DAY } from "./util.ts";
import type { RawEvent } from "./types.ts";

export interface HaState {
  state?: string;
  last_changed?: string;
  last_updated?: string;
}

function toNs(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

export function parseConfidenceSeries(entity: string, series: HaState[]): RawEvent[] {
  const events: RawEvent[] = [];
  for (const item of series) {
    const raw = Number(item.state);
    if (!Number.isFinite(raw)) continue;
    const time = Date.parse(item.last_updated ?? item.last_changed ?? "");
    if (!Number.isFinite(time)) continue;
    events.push({
      device: "ha",
      bucket: "sleep_confidence",
      type: "sleep_confidence",
      startMs: time,
      endMs: time,
      startNs: toNs(time),
      endNs: toNs(time),
      app: entity,
      title: null,
      value: raw,
    });
  }
  return events;
}

async function fetchHistory(entity: string, startIso: string, endIso: string): Promise<HaState[]> {
  const base = config.ha.url.replace(/\/+$/, "");
  const url =
    `${base}/api/history/period/${encodeURIComponent(startIso)}` +
    `?filter_entity_id=${encodeURIComponent(entity)}` +
    `&end_time=${encodeURIComponent(endIso)}&no_attributes`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${config.ha.token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Home Assistant history failed (${response.status}) for ${entity}`);
  }
  const payload = (await response.json()) as HaState[][];
  return payload.flat();
}

export function readStatistics(file: string, entities: string[], sinceMs: number): RawEvent[] {
  const source = new DatabaseSync(file, { readOnly: true });
  const events: RawEvent[] = [];
  try {
    const placeholders = entities.map(() => "?").join(", ");
    const rows = source
      .prepare(
        `SELECT m.statistic_id AS entity, st.start_ts AS ts, st.mean AS mean
         FROM statistics st JOIN statistics_meta m ON m.id = st.metadata_id
         WHERE m.statistic_id IN (${placeholders}) AND st.start_ts >= ? AND st.mean IS NOT NULL
         ORDER BY st.start_ts ASC`,
      )
      .all(...entities, Math.round(sinceMs / 1000)) as { entity: string; ts: number; mean: number }[];
    for (const row of rows) {
      const value = Number(row.mean);
      if (!Number.isFinite(value)) continue;
      const time = Math.round(Number(row.ts) * 1000);
      events.push({
        device: "ha",
        bucket: "sleep_confidence_hourly",
        type: "sleep_confidence_hourly",
        startMs: time,
        endMs: time,
        startNs: toNs(time),
        endNs: toNs(time),
        app: row.entity,
        title: null,
        value,
      });
    }
  } finally {
    source.close();
  }
  return events;
}

function readRecorder(file: string, entities: string[], sinceMs: number): RawEvent[] {
  const source = new DatabaseSync(file, { readOnly: true });
  const events: RawEvent[] = [];
  try {
    const placeholders = entities.map(() => "?").join(", ");
    const rows = source
      .prepare(
        `SELECT m.entity_id AS entity, s.state AS state, s.last_updated_ts AS ts
         FROM states s JOIN states_meta m ON m.metadata_id = s.metadata_id
         WHERE m.entity_id IN (${placeholders}) AND s.last_updated_ts >= ?
         ORDER BY s.last_updated_ts ASC`,
      )
      .all(...entities, sinceMs / 1000) as { entity: string; state: string; ts: number }[];
    for (const row of rows) {
      const value = Number(row.state);
      if (!Number.isFinite(value)) continue;
      const time = Math.round(Number(row.ts) * 1000);
      events.push({
        device: "ha",
        bucket: "sleep_confidence",
        type: "sleep_confidence",
        startMs: time,
        endMs: time,
        startNs: toNs(time),
        endNs: toNs(time),
        app: row.entity,
        title: null,
        value,
      });
    }
  } finally {
    source.close();
  }
  return events;
}

export async function ingestHaConfidence(db: Db): Promise<number> {
  const { url, token, entities, lookbackDays, recorderDb, useStatistics, statisticsLookbackDays } = config.ha;
  if (entities.length === 0) return 0;
  if (recorderDb) {
    let written = insertEvents(db, readRecorder(recorderDb, entities, Date.now() - lookbackDays * DAY));
    if (useStatistics) {
      written += insertEvents(
        db,
        readStatistics(recorderDb, entities, Date.now() - statisticsLookbackDays * DAY),
      );
    }
    return written;
  }
  if (!url || !token) return 0;
  const endIso = new Date().toISOString();
  const startIso = new Date(Date.now() - lookbackDays * DAY).toISOString();
  let written = 0;
  for (const entity of entities) {
    const states = await fetchHistory(entity, startIso, endIso);
    written += insertEvents(db, parseConfidenceSeries(entity, states));
  }
  return written;
}
