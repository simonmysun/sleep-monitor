import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openDb } from "../src/db.ts";
import { exportActivityWatch, formatNsToIso } from "../src/export.ts";
import { ingestAwsync, ingestExports, parseIsoToNs } from "../src/ingest.ts";

function makeSource(root: string): void {
  const dir = path.join(root, "sync");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "test.db");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE buckets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, type TEXT, client TEXT, hostname TEXT, created TEXT);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, bucketrow INTEGER, starttime INTEGER, endtime INTEGER, data TEXT);
  `);
  const insertBucket = db.prepare(
    "INSERT INTO buckets(name, type, client, hostname, created) VALUES (?, ?, ?, ?, ?)",
  );
  insertBucket.run("aw-watcher-window_pc", "currentwindow", "aw-watcher-window", "pc", "2026-09-13T17:33:16.197662+00:00");
  insertBucket.run("aw-watcher-android", "currentwindow", "aw-android", "poco", "2026-10-03T01:33:17.535910058+00:00");
  insertBucket.run("aw-watcher-web-firefox_pc", "web.tab.current", "aw-client-web", "pc", "2026-09-12T08:41:36.504306+00:00");
  insertBucket.run("aw-watcher-vscode_pc", "app.editor.activity", "aw-watcher-vscode", "pc", "2026-09-12T08:56:57.175949+00:00");
  insertBucket.run("aw-watcher-afk_pc", "afkstatus", "aw-watcher-afk", "pc", "2026-09-13T17:33:16.186394+00:00");
  const insert = db.prepare(
    "INSERT INTO events(bucketrow, starttime, endtime, data) VALUES (?, ?, ?, ?)",
  );
  const base = 1_790_000_000_123_456_000n;
  insert.run(1, base, base + 60_000_000_000n, JSON.stringify({ app: "firefox", title: "GitHub" }));
  insert.run(
    2,
    base,
    base + 30_000_000_000n,
    JSON.stringify({ app: "Telegram", classname: "org.telegram.Launch", package: "org.telegram" }),
  );
  insert.run(
    3,
    base,
    base + 15_000_000_000n,
    JSON.stringify({
      url: "https://github.com/simonmysun/thesis",
      title: "thesis",
      audible: false,
      incognito: false,
      tabCount: 249,
    }),
  );
  insert.run(4, base, base + 5_000_000_000n, JSON.stringify({ file: "a.ts", language: "typescript", project: "demo" }));
  insert.run(5, base, base + 10_000_000_000n, JSON.stringify({ status: "afk" }));
  db.close();
}

test("parseIsoToNs keeps microseconds and applies zone offsets", () => {
  assert.equal(parseIsoToNs("2025-06-01T00:39:29.371000+00:00"), "1748738369371000000");
  assert.equal(parseIsoToNs("2025-06-01T02:39:29.371000+02:00"), "1748738369371000000");
  assert.equal(parseIsoToNs("2025-06-01T00:39:29Z"), "1748738369000000000");
  assert.equal(parseIsoToNs("not a date"), null);
});

test("formatNsToIso round-trips the original timestamp format", () => {
  assert.equal(formatNsToIso("1748738369371000000", 0), "2025-06-01T00:39:29.371000+00:00");
  assert.equal(formatNsToIso("1748738369371001000", 0), "2025-06-01T00:39:29.371001+00:00");
});

test("export produces ActivityWatch JSON that ingests back with the same fields", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-export-"));
  makeSource(root);
  const db = openDb(path.join(root, "sleep.db"));
  assert.equal(await ingestAwsync(db, [path.join(root, "sync")]), 5);

  const exported = exportActivityWatch(db);
  const window = exported.buckets["aw-watcher-window_pc"];
  assert.equal(window.client, "aw-watcher-window");
  assert.equal(window.hostname, "pc");
  assert.equal(window.created, "2026-09-13T17:33:16.197662+00:00");
  assert.deepEqual(window.events[0], {
    timestamp: "2026-09-21T14:13:20.123456+00:00",
    duration: 60,
    data: { app: "firefox", title: "GitHub" },
  });
  assert.deepEqual(
    Object.keys(exported.buckets["aw-watcher-android"].events[0].data).sort(),
    ["app", "classname", "package"],
  );
  assert.deepEqual(exported.buckets["aw-watcher-web-firefox_pc"].events[0].data, {
    url: "https://github.com/simonmysun/thesis",
    title: "thesis",
    audible: false,
    incognito: false,
    tabCount: 249,
  });
  assert.deepEqual(exported.buckets["aw-watcher-vscode_pc"].events[0].data, {
    file: "a.ts",
    language: "typescript",
    project: "demo",
  });
  assert.deepEqual(exported.buckets["aw-watcher-afk_pc"].events[0].data, { status: "afk" });

  const file = path.join(root, "export.json");
  fs.writeFileSync(file, JSON.stringify(exported));
  const copy = openDb(path.join(root, "copy.db"));
  assert.equal(await ingestExports(copy, [root]), 5);
  const originalRows = (db.prepare(
    "SELECT device, type, start_ms, end_ms, app, title, classname, package, url, audible, incognito, tab_count, project, language, file, status FROM event ORDER BY id",
  ).all() as Record<string, unknown>[]).map((row) => ({ ...row }));
  const copiedRows = (copy.prepare(
    "SELECT device, type, start_ms, end_ms, app, title, classname, package, url, audible, incognito, tab_count, project, language, file, status FROM event ORDER BY start_ms, id",
  ).all() as Record<string, unknown>[]).map((row) => ({ ...row }));
  assert.equal(copiedRows.length, 5);
  for (const row of originalRows) {
    const match = copiedRows.find(
      (candidate) =>
        candidate.type === row.type &&
        candidate.start_ms === row.start_ms &&
        candidate.app === row.app &&
        candidate.url === row.url &&
        candidate.classname === row.classname &&
        candidate.project === row.project &&
        candidate.status === row.status,
    );
    assert.ok(match, `round-trip lost event ${JSON.stringify(row)}`);
  }
  db.close();
  copy.close();
});
