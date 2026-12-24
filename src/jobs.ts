import type { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import { getMeta, prunePending, setMeta } from "./db.ts";
import { ingestAll, ingestIcs, type IngestResult } from "./ingest.ts";
import { loadModel, thresholdsFor, type Weights } from "./model.ts";
import { notify } from "./notify.ts";
import { runDetect, type DetectResult } from "./pipeline.ts";
import { train } from "./train.ts";

const MONTH_MS = 30 * 24 * 3_600_000;

export type JobName = "tick" | "calendar" | "detect" | "train";

export interface JobStatus {
  at: number;
  ok: boolean;
  detail?: Record<string, unknown>;
  error?: string;
}

export function detectSummary(detected: DetectResult): Record<string, number> {
  return {
    scanned: detected.scanned,
    inserted: detected.inserted,
    updated: detected.updated,
    removed: detected.removed,
    skipped: detected.skipped,
    filtered: detected.filtered,
    vetoed: detected.vetoed,
  };
}

let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function recordJob(db: DatabaseSync, name: JobName, status: JobStatus): void {
  setMeta(db, `job:${name}`, JSON.stringify(status));
}

export function readJobStatus(db: DatabaseSync, name: JobName): JobStatus | null {
  const raw = getMeta(db, `job:${name}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as JobStatus;
  } catch {
    return null;
  }
}

export function readJobStatuses(db: DatabaseSync): Partial<Record<JobName, JobStatus>> {
  const result: Partial<Record<JobName, JobStatus>> = {};
  for (const name of ["tick", "calendar", "detect", "train"] as const) {
    const status = readJobStatus(db, name);
    if (status) result[name] = status;
  }
  return result;
}

interface DetectOutcome {
  detected: DetectResult;
  notified: { sent: boolean; count: number };
}

async function detectAndNotify(db: DatabaseSync): Promise<DetectOutcome> {
  const model = loadModel();
  prunePending(db, Date.now() - MONTH_MS);
  const detected = runDetect(db, model);
  const notified = await notify(db, Date.now(), thresholdsFor(model));
  return { detected, notified };
}

export function runCalendarJob(db: DatabaseSync): Promise<{ added: number }> {
  return serialized(async () => {
    try {
      const added = await ingestIcs(db, config.icsSources);
      recordJob(db, "calendar", { at: Date.now(), ok: true, detail: { added } });
      return { added };
    } catch (error) {
      recordJob(db, "calendar", { at: Date.now(), ok: false, error: errorMessage(error) });
      throw error;
    }
  });
}

export function runDetectJob(db: DatabaseSync): Promise<DetectOutcome> {
  return serialized(async () => {
    try {
      const result = await detectAndNotify(db);
      recordJob(db, "detect", {
        at: Date.now(),
        ok: true,
        detail: { ...detectSummary(result.detected), mailed: result.notified.count },
      });
      return result;
    } catch (error) {
      recordJob(db, "detect", { at: Date.now(), ok: false, error: errorMessage(error) });
      throw error;
    }
  });
}

export function runTickJob(
  db: DatabaseSync,
): Promise<{ ingested: IngestResult } & DetectOutcome> {
  return serialized(async () => {
    try {
      const ingested = await ingestAll(db);
      const ingestErrorKeys = Object.keys(ingested.errors);
      if (config.icsSources.length > 0) {
        recordJob(db, "calendar", {
          at: Date.now(),
          ok: ingested.errors.ics === undefined,
          detail: { added: ingested.counts.ics ?? 0 },
          ...(ingested.errors.ics ? { error: ingested.errors.ics } : {}),
        });
      }
      const outcome = await detectAndNotify(db);
      recordJob(db, "detect", {
        at: Date.now(),
        ok: true,
        detail: { ...detectSummary(outcome.detected), mailed: outcome.notified.count },
      });
      recordJob(db, "tick", {
        at: Date.now(),
        ok: ingestErrorKeys.length === 0,
        detail: {
          ingested: ingested.counts,
          ingestErrors: ingested.errors,
          detected: detectSummary(outcome.detected),
          mailed: outcome.notified.count,
        },
        ...(ingestErrorKeys.length > 0
          ? {
              error: ingestErrorKeys
                .map((name) => `${name}: ${ingested.errors[name]}`)
                .join("; "),
            }
          : {}),
      });
      return { ingested, ...outcome };
    } catch (error) {
      recordJob(db, "tick", { at: Date.now(), ok: false, error: errorMessage(error) });
      throw error;
    }
  });
}

export function runTrainJob(db: DatabaseSync): Promise<Weights> {
  return serialized(async () => {
    try {
      const model = train();
      recordJob(db, "train", {
        at: Date.now(),
        ok: true,
        detail: {
          trainedAt: model.trainedAt,
          auc: model.metrics?.auc ?? null,
          rows: model.metrics?.rows ?? null,
        },
      });
      return model;
    } catch (error) {
      recordJob(db, "train", { at: Date.now(), ok: false, error: errorMessage(error) });
      throw error;
    }
  });
}
