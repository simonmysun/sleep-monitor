import type { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import { prunePending } from "./db.ts";
import { ingestAll } from "./ingest.ts";
import { loadModel, thresholdsFor } from "./model.ts";
import { notify } from "./notify.ts";
import { runDetect } from "./pipeline.ts";
import { train } from "./train.ts";

const MONTH_MS = 30 * 24 * 3_600_000;

async function tick(db: DatabaseSync): Promise<void> {
  const ingested = await ingestAll(db);
  const model = loadModel();
  prunePending(db, Date.now() - MONTH_MS);
  const detected = runDetect(db, model);
  const sent = await notify(db, Date.now(), thresholdsFor(model));
  console.log(new Date().toISOString(), "tick", {
    ingested,
    scanned: detected.scanned,
    inserted: detected.inserted,
    skipped: detected.skipped,
    filtered: detected.filtered,
    vetoed: detected.vetoed,
    mailed: sent.count,
  });
}

function guard(label: string, task: () => Promise<void> | void): void {
  Promise.resolve()
    .then(task)
    .catch((error: unknown) => {
      console.error(new Date().toISOString(), label, "failed", error);
    });
}

export function startScheduler(db: DatabaseSync): void {
  const tickMs = config.scheduleTickMinutes * 60_000;
  const trainMs = config.scheduleTrainHours * 3_600_000;
  if (tickMs <= 0 && trainMs <= 0) {
    console.log("scheduler disabled");
    return;
  }
  if (tickMs > 0) {
    guard("tick", () => tick(db));
    setInterval(() => guard("tick", () => tick(db)), tickMs).unref();
    console.log(`scheduler: tick every ${config.scheduleTickMinutes} min`);
  }
  if (trainMs > 0) {
    setInterval(
      () =>
        guard("train", () => {
          const model = train();
          console.log(new Date().toISOString(), "retrained", model.metrics);
        }),
      trainMs,
    ).unref();
    console.log(`scheduler: retrain every ${config.scheduleTrainHours} h`);
  }
}
