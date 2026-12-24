import { config } from "./config.ts";
import fs from "node:fs";
import { deleteMeta, openDb, prunePending } from "./db.ts";
import { exportActivityWatch } from "./export.ts";
import { ingestAll } from "./ingest.ts";
import { loadModel, thresholdsFor } from "./model.ts";
import { notify } from "./notify.ts";
import { runDetect } from "./pipeline.ts";
import { runTrainJob } from "./jobs.ts";
import { startScheduler } from "./schedule.ts";
import { startServer } from "./server.ts";
import { parseLocalDate } from "./util.ts";

const command = process.argv[2] ?? "help";
const args = process.argv.slice(3);
const flags = new Set(args.filter((arg) => arg.startsWith("--") && !arg.includes("=")));
function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = args.find((arg) => arg.startsWith(prefix));
  return found?.slice(prefix.length);
}

async function main(): Promise<void> {
  if (command === "ingest") {
    const db = openDb(config.dbPath);
    const result = await ingestAll(db);
    db.close();
    console.log("ingested", result.counts);
    if (Object.keys(result.errors).length > 0) console.error("ingest errors", result.errors);
    return;
  }
  if (command === "train") {
    const db = openDb(config.dbPath);
    await runTrainJob(db);
    db.close();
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
      updated: result.updated,
      removed: result.removed,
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
      ingested: ingested.counts,
      ingestErrors: ingested.errors,
      detected: {
        scanned: detected.scanned,
        inserted: detected.inserted,
        updated: detected.updated,
        removed: detected.removed,
        skipped: detected.skipped,
        filtered: detected.filtered,
        vetoed: detected.vetoed,
      },
      notified,
    });
    return;
  }
  if (command === "reingest") {
    const db = openDb(config.dbPath);
    db.exec("DELETE FROM event; DELETE FROM bucket;");
    deleteMeta(db, "awsync:%");
    deleteMeta(db, "awserver:%");
    deleteMeta(db, "export:%");
    const result = await ingestAll(db);
    db.close();
    console.log("reingested", result.counts);
    if (Object.keys(result.errors).length > 0) console.error("ingest errors", result.errors);
    return;
  }
  if (command === "export") {
    const db = openDb(config.dbPath);
    const since = option("since");
    const until = option("until");
    const exported = exportActivityWatch(db, {
      sinceMs: since ? parseLocalDate(since, config.timeZone) : undefined,
      untilMs: until ? parseLocalDate(until, config.timeZone) : undefined,
      includeDerived: flags.has("--include-derived"),
    });
    const text = JSON.stringify(exported);
    const out = option("out");
    if (out) {
      fs.writeFileSync(out, `${text}\n`);
      console.log(`exported ${Object.keys(exported.buckets).length} buckets to ${out}`);
    } else {
      process.stdout.write(`${text}\n`);
    }
    db.close();
    return;
  }
  if (command === "serve") {
    const db = openDb(config.dbPath);
    startServer(db);
    startScheduler(db);
    return;
  }
  console.log(
    `usage: cli.ts <ingest|reingest|train|detect|tick|export|serve> ` +
      `[--dry-run] [--no-notify] [--out=FILE] [--since=DATE] [--until=DATE] [--include-derived]`,
  );
}

await main();
