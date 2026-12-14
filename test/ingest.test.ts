import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openDb } from "../src/db.ts";
import { ingestAwsync } from "../src/ingest.ts";

function makeAwsyncFixture(root: string): string {
  const dir = path.join(root, "poco", "uuid-1");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "test.db");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE buckets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, type TEXT, client TEXT, hostname TEXT, created TEXT);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, bucketrow INTEGER, starttime INTEGER, endtime INTEGER, data TEXT);
  `);
  db.prepare("INSERT INTO buckets(name, type, hostname) VALUES (?, ?, ?)").run(
    "aw-watcher-android",
    "currentwindow",
    "poco",
  );
  db.prepare("INSERT INTO buckets(name, type, hostname) VALUES (?, ?, ?)").run(
    "aw-watcher-android-unlock",
    "os.lockscreen.unlocks",
    "poco",
  );
  const base = 1_790_000_000_000_000_000n;
  db.prepare("INSERT INTO events(bucketrow, starttime, endtime, data) VALUES (?, ?, ?, ?)").run(
    1,
    base,
    base + 60_000_000_000n,
    JSON.stringify({ app: "bilibili" }),
  );
  db.prepare("INSERT INTO events(bucketrow, starttime, endtime, data) VALUES (?, ?, ?, ?)").run(
    2,
    base + 120_000_000_000n,
    base + 120_000_000_000n,
    "{}",
  );
  db.close();
  return file;
}

test("ingestAwsync normalizes nanosecond timestamps and is idempotent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-ingest-"));
  const source = path.join(root, "sync");
  makeAwsyncFixture(source);
  const db = openDb(path.join(root, "sleep.db"));
  const first = await ingestAwsync(db, [source]);
  assert.equal(first, 2);
  const rows = (
    db.prepare("SELECT type, start_ms AS startMs, end_ms AS endMs, app FROM event ORDER BY id").all() as {
      type: string;
      startMs: number;
      endMs: number;
      app: string | null;
    }[]
  ).map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { type: "currentwindow", startMs: 1_790_000_000_000, endMs: 1_790_000_060_000, app: "bilibili" },
    { type: "os.lockscreen.unlocks", startMs: 1_790_000_120_000, endMs: 1_790_000_120_000, app: null },
  ]);
  const second = await ingestAwsync(db, [source]);
  assert.equal(second, 0);
  const count = db.prepare("SELECT COUNT(*) AS n FROM event").get() as { n: number };
  assert.equal(count.n, 2);
  db.close();
});
