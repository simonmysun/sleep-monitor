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

export function activeConfidenceEntity(db: DatabaseSync): string | null {
  const fine = db
    .prepare(
      "SELECT app FROM event WHERE type = 'sleep_confidence' AND app IS NOT NULL AND app != '' ORDER BY start_ms DESC LIMIT 1",
    )
    .get() as { app: string } | undefined;
  if (fine) return fine.app;
  const hourly = db
    .prepare(
      "SELECT app FROM event WHERE type = 'sleep_confidence_hourly' AND app IS NOT NULL AND app != '' ORDER BY start_ms DESC LIMIT 1",
    )
    .get() as { app: string } | undefined;
  return hourly?.app ?? null;
}

export function confidenceEntityForRange(
  db: DatabaseSync,
  startMs: number,
  endMs: number,
): string | null {
  const active = activeConfidenceEntity(db);
  if (active) {
    const hasActive = db
      .prepare(
        "SELECT 1 AS ok FROM event WHERE type IN ('sleep_confidence','sleep_confidence_hourly') AND app = ? AND start_ms BETWEEN ? AND ? LIMIT 1",
      )
      .get(active, startMs, endMs) as { ok: number } | undefined;
    if (hasActive) return active;
  }
  const fallback = db
    .prepare(
      "SELECT app FROM event WHERE type IN ('sleep_confidence','sleep_confidence_hourly') AND app IS NOT NULL AND app != '' AND start_ms BETWEEN ? AND ? ORDER BY start_ms DESC LIMIT 1",
    )
    .get(startMs, endMs) as { app: string } | undefined;
  return fallback?.app ?? active;
}

export function confidenceSamples(
  db: DatabaseSync,
  startMs: number,
  endMs: number,
  type = "sleep_confidence",
  entity: string | null = confidenceEntityForRange(db, startMs, endMs),
): { time: number; value: number }[] {
  const rows = (
    entity
      ? db
          .prepare(
            "SELECT start_ms AS time, value FROM event WHERE type = ? AND app = ? AND start_ms BETWEEN ? AND ? ORDER BY start_ms ASC",
          )
          .all(type, entity, startMs, endMs)
      : db
          .prepare(
            "SELECT start_ms AS time, value FROM event WHERE type = ? AND start_ms BETWEEN ? AND ? ORDER BY start_ms ASC",
          )
          .all(type, startMs, endMs)
  ) as { time: number; value: number }[];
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
  updated: number;
  removed: number;
  skipped: number;
  filtered: number;
  vetoed: number;
  rows: { id: number; startMs: number; endMs: number; score: number; kind: string }[];
}

function overlapsEither(candidate: Candidate, row: SleepRow): boolean {
  const overlap =
    Math.min(candidate.endMs, row.end_ms) - Math.max(candidate.startMs, row.start_ms);
  if (overlap <= 0) return false;
  const candidateSpan = candidate.endMs - candidate.startMs;
  const rowSpan = row.end_ms - row.start_ms;
  // A candidate that mostly overlaps a recorded sleep, or that contains a
  // recorded sleep (e.g. the user trimmed the calendar event to the actual
  // hours), is the same episode and must not be proposed again.
  return overlap / candidateSpan >= 0.5 || (rowSpan > 0 && overlap / rowSpan >= 0.5);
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
  const allExisting = sleepBetween(db, startMs - 24 * HOUR, now);
  const pendingRows = options.dryRun
    ? []
    : (db
        .prepare(
          "SELECT * FROM sleep WHERE source = 'inferred' AND state = 'pending' AND end_ms >= ? AND start_ms <= ?",
        )
        .all(startMs - 2 * HOUR, now + 2 * HOUR) as unknown as SleepRow[]);
  const existing = options.dryRun
    ? allExisting
    : allExisting.filter((row) => !(row.source === "inferred" && row.state === "pending"));
  const minScore = options.minScore ?? (config.insertScore || thresholdsFor(model).insert);
  const eligible = scored.filter(
    (item) =>
      item.score >= minScore && !existing.some((row) => overlapsEither(item.candidate, row)),
  );
  // Match each existing pending row to the new candidate that overlaps it most.
  // When late phone activity splits a gap, the old row follows the larger piece
  // and the smaller piece becomes a new pending row.
  const pendingByCandidate = new Map<string, SleepRow>();
  const matchedPending = new Set<number>();
  if (!options.dryRun) {
    for (const row of pendingRows) {
      let best: ScoredCandidate | null = null;
      let bestOverlap = 0;
      for (const item of eligible) {
        if (pendingByCandidate.has(item.candidate.key)) continue;
        if (!overlapsEither(item.candidate, row)) continue;
        const overlap =
          Math.min(item.candidate.endMs, row.end_ms) -
          Math.max(item.candidate.startMs, row.start_ms);
        if (overlap > bestOverlap) {
          best = item;
          bestOverlap = overlap;
        }
      }
      if (!best) continue;
      pendingByCandidate.set(best.candidate.key, row);
      matchedPending.add(row.id);
    }
  }
  const updatePending = db.prepare(
    "UPDATE sleep SET start_ms = ?, end_ms = ?, kind = ?, score = ?, features = ?, key = ? WHERE id = ?",
  );
  const result: DetectResult = {
    scanned: scored.length,
    inserted: 0,
    updated: 0,
    removed: 0,
    skipped: 0,
    filtered: limited.dropped,
    vetoed: scanned.vetoed.length,
    rows: [],
  };
  if (!options.dryRun) {
    const removePending = db.prepare(
      "DELETE FROM sleep WHERE id = ? AND source = 'inferred' AND state = 'pending'",
    );
    const parkKey = db.prepare("UPDATE sleep SET key = ? WHERE id = ?");
    for (const row of pendingRows) {
      if (matchedPending.has(row.id)) {
        parkKey.run(`recalc:${row.id}`, row.id);
      } else {
        removePending.run(row.id);
        result.removed += 1;
      }
    }
  }
  for (const item of scored) {
    if (item.score < minScore) {
      result.filtered += 1;
      continue;
    }
    if (existing.some((row) => overlapsEither(item.candidate, row))) {
      result.skipped += 1;
      continue;
    }
    const kind = kindOf(item.candidate);
    const features = JSON.stringify({
      ...item.features.values,
      lastApp: item.features.lastApp,
      nextApp: item.candidate.nextEvent.app ?? "",
    });
    // Late-arriving phone events can change or split an existing pending
    // candidate. Reuse that row and refresh its boundaries, score and
    // features instead of treating it as already covered.
    const pending = pendingByCandidate.get(item.candidate.key);
    if (pending) {
      if (!options.dryRun) {
        updatePending.run(
          item.candidate.startMs,
          item.candidate.endMs,
          kind,
          item.score,
          features,
          `cand:${item.candidate.key}`,
          pending.id,
        );
      }
      result.updated += 1;
      result.rows.push({
        id: pending.id,
        startMs: item.candidate.startMs,
        endMs: item.candidate.endMs,
        score: item.score,
        kind,
      });
      continue;
    }
    if (!options.dryRun) {
      upsertSleep(db, {
        startMs: item.candidate.startMs,
        endMs: item.candidate.endMs,
        kind,
        source: "inferred",
        state: "pending",
        key: `cand:${item.candidate.key}`,
        score: item.score,
        features,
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
