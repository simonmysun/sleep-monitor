import type { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import { HOUR, parseLocalDate } from "./util.ts";
import {
  activityEvents,
  activityWithin,
  featuresOf,
  findCandidates,
  intervalsOf,
  kindOf,
} from "./detect.ts";
import { eventsBetween, sleepBetween, upsertSleep } from "./db.ts";
import { scoreBag, thresholdsFor, type Weights } from "./model.ts";
import { computeFatigueSeries } from "./fatigue.ts";
import type { Candidate, SleepRow } from "./types.ts";

export function phoneDeviceSet(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT DISTINCT device FROM event WHERE type = 'os.lockscreen.unlocks'")
    .all() as { device: string }[];
  return new Set(rows.map((row) => row.device));
}

export function candidatesInRange(db: DatabaseSync, startMs: number, endMs: number): Candidate[] {
  return candidateScan(db, startMs, endMs).candidates;
}

export function candidateScan(
  db: DatabaseSync,
  startMs: number,
  endMs: number,
): { candidates: Candidate[]; vetoed: Candidate[] } {
  const events = activityEvents(eventsBetween(db, startMs - 2 * HOUR, endMs + 2 * HOUR));
  const intervals = intervalsOf(events, config.mergeGapSec * 1000);
  const all = findCandidates(intervals, {
    minGapMs: config.minGapMin * 60_000,
    notBeforeMs: startMs,
    notAfterMs: endMs,
  });
  const candidates: Candidate[] = [];
  const vetoed: Candidate[] = [];
  for (const candidate of all) {
    if (activityWithin(candidate, events)) vetoed.push(candidate);
    else candidates.push(candidate);
  }
  return { candidates, vetoed };
}

export function phoneEventTimes(
  db: DatabaseSync,
  startMs: number,
  endMs: number,
  devices: Set<string>,
): number[] {
  const rows = db
    .prepare(
      "SELECT start_ms AS time, device FROM event WHERE start_ms BETWEEN ? AND ? AND type IN ('currentwindow','os.lockscreen.unlocks')",
    )
    .all(startMs, endMs) as { time: number; device: string }[];
  return rows.filter((row) => devices.has(row.device)).map((row) => row.time).sort((a, b) => a - b);
}

export function confidenceSamples(
  db: DatabaseSync,
  startMs: number,
  endMs: number,
  type = "sleep_confidence",
): { time: number; value: number }[] {
  const rows = db
    .prepare(
      `SELECT start_ms AS time, value FROM event WHERE type = ? AND start_ms BETWEEN ? AND ? ORDER BY start_ms ASC`,
    )
    .all(type, startMs, endMs) as { time: number; value: number }[];
  return rows.filter((row) => Number.isFinite(row.value));
}

export function overlapFraction(candidate: Candidate, sleep: SleepRow): number {
  const duration = candidate.endMs - candidate.startMs;
  if (duration <= 0) return 0;
  const overlap = Math.max(
    0,
    Math.min(candidate.endMs, sleep.end_ms) - Math.max(candidate.startMs, sleep.start_ms),
  );
  return overlap / duration;
}

export function dropLongGaps(candidates: Candidate[], maxHours: number): { kept: Candidate[]; dropped: number } {
  const limit = maxHours * 3_600_000;
  const kept = candidates.filter((candidate) => candidate.endMs - candidate.startMs <= limit);
  return { kept, dropped: candidates.length - kept.length };
}

export interface ScoredCandidate {
  candidate: Candidate;
  score: number;
  features: ReturnType<typeof featuresOf>;
}

export function scoreRange(
  db: DatabaseSync,
  model: Weights,
  startMs: number,
  endMs: number,
  only?: Set<string>,
): ScoredCandidate[] {
  const candidates = candidatesInRange(db, startMs, endMs);
  const phoneDevices = phoneDeviceSet(db);
  const confirmed = sleepBetween(db, startMs - 2 * HOUR, endMs);
  const confidenceFine = confidenceSamples(db, startMs - 2 * HOUR, endMs);
  const confidenceHourly = confidenceSamples(
    db,
    startMs - 2 * HOUR,
    endMs,
    "sleep_confidence_hourly",
  );
  const confirmedRows = confirmed.filter((row) => row.state === "confirmed");
  const phoneTimes = phoneEventTimes(
    db,
    startMs - config.phonePresenceHours * HOUR,
    endMs + config.phonePresenceHours * HOUR,
    phoneDevices,
  );
  const fatigue = computeFatigueSeries(
    confirmedRows.map((row) => ({ start: row.start_ms, end: row.end_ms })),
    startMs,
    endMs,
  );
  const out: ScoredCandidate[] = [];
  for (const candidate of candidates) {
    if (only && !only.has(candidate.key)) continue;
    const bag = featuresOf(candidate, {
      phoneDevices,
      confirmedSleep: confirmedRows,
      fatigue,
      confidenceFine,
      confidenceHourly,
      confidenceMinCoverageMs: config.confidenceMinCoverageMin * 60_000,
      confidenceStepMs: config.confidenceStepMs,
      phoneTimes,
      phonePresenceMs: config.phonePresenceHours * HOUR,
      timeZone: config.timeZone,
    });
    out.push({ candidate, score: scoreBag(model, bag), features: bag });
  }
  return out;
}

export interface DetectResult {
  scanned: number;
  inserted: number;
  skipped: number;
  filtered: number;
  vetoed: number;
  rows: { id: number; startMs: number; endMs: number; score: number; kind: string }[];
}

export function runDetect(
  db: DatabaseSync,
  model: Weights,
  options: { now?: number; lookbackDays?: number; dryRun?: boolean; minScore?: number } = {},
): DetectResult {
  const now = options.now ?? Date.now();
  const lookbackDays = options.lookbackDays ?? config.lookbackDays;
  let startMs = now - lookbackDays * 24 * HOUR;
  if (config.detectSince) {
    const explicit = parseLocalDate(config.detectSince, config.timeZone);
    if (Number.isFinite(explicit) && explicit < startMs) startMs = explicit;
  } else if (config.detectSinceLastSleep) {
    const last = db
      .prepare("SELECT MAX(end_ms) AS value FROM sleep WHERE state = 'confirmed'")
      .get() as { value: number | null };
    if (last.value && last.value < startMs) {
      startMs = Math.max(last.value, now - config.detectMaxSpanDays * 24 * HOUR);
    }
  }
  const scanned = candidateScan(db, startMs, now);
  const limited = dropLongGaps(scanned.candidates, config.maxEpisodeHours);
  const scored = scoreRange(db, model, startMs, now, new Set(limited.kept.map((c) => c.key)));
  const existing = sleepBetween(db, startMs - 24 * HOUR, now);
  const minScore = options.minScore ?? (config.insertScore || thresholdsFor(model).insert);
  const result: DetectResult = {
    scanned: scored.length,
    inserted: 0,
    skipped: 0,
    filtered: limited.dropped,
    vetoed: scanned.vetoed.length,
    rows: [],
  };
  for (const item of scored) {
    if (item.score < minScore) {
      result.filtered += 1;
      continue;
    }
    const candidateSpan = item.candidate.endMs - item.candidate.startMs;
    const covered = existing.some((row) => {
      const overlap =
        Math.min(item.candidate.endMs, row.end_ms) - Math.max(item.candidate.startMs, row.start_ms);
      if (overlap <= 0) return false;
      const rowSpan = row.end_ms - row.start_ms;
      // A candidate that mostly overlaps a recorded sleep, or that contains a
      // recorded sleep (e.g. the user trimmed the calendar event to the actual
      // hours), is the same episode and must not be proposed again.
      return overlap / candidateSpan >= 0.5 || (rowSpan > 0 && overlap / rowSpan >= 0.5);
    });
    if (covered) {
      result.skipped += 1;
      continue;
    }
    const kind = kindOf(item.candidate);
    if (!options.dryRun) {
      upsertSleep(db, {
        startMs: item.candidate.startMs,
        endMs: item.candidate.endMs,
        kind,
        source: "inferred",
        state: "pending",
        key: `cand:${item.candidate.key}`,
        score: item.score,
        features: JSON.stringify({
          ...item.features.values,
          lastApp: item.features.lastApp,
          nextApp: item.candidate.nextEvent.app ?? "",
        }),
      });
    }
    result.inserted += 1;
    const inserted = options.dryRun
      ? { id: 0 }
      : (db.prepare("SELECT id FROM sleep WHERE key = ?").get(`cand:${item.candidate.key}`) as {
          id: number;
        });
    result.rows.push({
      id: inserted.id,
      startMs: item.candidate.startMs,
      endMs: item.candidate.endMs,
      score: item.score,
      kind,
    });
  }
  return result;
}
