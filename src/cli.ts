import { config } from "./config.ts";
import { openDb, prunePending } from "./db.ts";
import { ingestAll } from "./ingest.ts";
import { loadModel, thresholdsFor } from "./model.ts";
import { notify } from "./notify.ts";
import { runDetect } from "./pipeline.ts";
import { startScheduler } from "./schedule.ts";
import { startServer } from "./server.ts";
import { train } from "./train.ts";

const command = process.argv[2] ?? "help";
const flags = new Set(process.argv.slice(3).filter((arg) => arg.startsWith("--")));

async function main(): Promise<void> {
  if (command === "ingest") {
    const db = openDb(config.dbPath);
    const result = await ingestAll(db);
    db.close();
    console.log("ingested", result);
    return;
  }
  if (command === "train") {
    train();
    return;
  }
  if (command === "detect") {
    const db = openDb(config.dbPath);
    const model = loadModel();
    if (!flags.has("--dry-run")) prunePending(db, Date.now() - 30 * 24 * 3_600_000);
    const result = runDetect(db, model, { dryRun: flags.has("--dry-run") });
    console.log("detect", {
      scanned: result.scanned,
      inserted: result.inserted,
      skipped: result.skipped,
      filtered: result.filtered,
    });
    if (!flags.has("--no-notify") && !flags.has("--dry-run")) {
      const sent = await notify(db, Date.now(), thresholdsFor(model));
      console.log("notify", sent);
    }
    db.close();
    return;
  }
  if (command === "tick") {
    const db = openDb(config.dbPath);
    const ingested = await ingestAll(db);
    const model = loadModel();
    prunePending(db, Date.now() - 30 * 24 * 3_600_000);
    const detected = runDetect(db, model, { dryRun: flags.has("--dry-run") });
    const notified =
      flags.has("--dry-run") || flags.has("--no-notify")
        ? { sent: false, count: 0 }
        : await notify(db, Date.now(), thresholdsFor(model));
    db.close();
    console.log("tick", {
      ingested,
      detected: {
        scanned: detected.scanned,
        inserted: detected.inserted,
        skipped: detected.skipped,
        filtered: detected.filtered,
        vetoed: detected.vetoed,
      },
      notified,
    });
    return;
  }
  if (command === "serve") {
    const db = openDb(config.dbPath);
    startServer(db);
    startScheduler(db);
    return;
  }
  console.log(`usage: cli.ts <ingest|train|detect|tick|serve> [--dry-run] [--no-notify]`);
}

await main();
