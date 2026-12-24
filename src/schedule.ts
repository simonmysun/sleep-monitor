import type { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import { runTickJob, runTrainJob } from "./jobs.ts";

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
    const tick = async () => {
      const result = await runTickJob(db);
      console.log(new Date().toISOString(), "tick", {
        ingested: result.ingested.counts,
        ingestErrors: result.ingested.errors,
        scanned: result.detected.scanned,
        inserted: result.detected.inserted,
        updated: result.detected.updated,
        removed: result.detected.removed,
        skipped: result.detected.skipped,
        filtered: result.detected.filtered,
        vetoed: result.detected.vetoed,
        mailed: result.notified.count,
      });
    };
    guard("tick", tick);
    setInterval(() => guard("tick", tick), tickMs).unref();
    console.log(`scheduler: tick every ${config.scheduleTickMinutes} min`);
  }
  if (trainMs > 0) {
    setInterval(
      () =>
        guard("train", async () => {
          const model = await runTrainJob(db);
          console.log(new Date().toISOString(), "retrained", model.metrics);
        }),
      trainMs,
    ).unref();
    console.log(`scheduler: retrain every ${config.scheduleTrainHours} h`);
  }
}
