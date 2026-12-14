import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openDb, upsertSleep } from "../src/db.ts";
import { ingestIcs } from "../src/ingest.ts";

function writeIcs(dir: string, events: { uid: string; start: string; end: string; summary: string }[]): string {
  const body = events
    .map(
      (event) =>
        `BEGIN:VEVENT\r\nUID:${event.uid}\r\nDTSTAMP:20261214T000000Z\r\n` +
        `DTSTART:${event.start}\r\nDTEND:${event.end}\r\nSUMMARY:${event.summary}\r\nEND:VEVENT\r\n`,
    )
    .join("");
  const file = path.join(dir, "calendar.ics");
  fs.writeFileSync(file, `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${body}END:VCALENDAR\r\n`);
  return file;
}

test("ingestIcs adds labels and confirms a pending candidate it covers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-ics-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const startMs = Date.parse("2026-12-11T04:37:00Z");
  const endMs = Date.parse("2026-12-11T07:35:00Z");
  upsertSleep(db, {
    startMs,
    endMs,
    kind: "night",
    source: "inferred",
    state: "pending",
    key: "cand:1",
    score: 0.93,
  });

  const file = writeIcs(dir, [
    { uid: "event-1@google.com", start: "20261211T043700Z", end: "20261211T073500Z", summary: "Slept" },
  ]);
  const added = await ingestIcs(db, [file]);
  assert.equal(added, 1);

  const rows = db.prepare("SELECT state, source FROM sleep ORDER BY id").all() as {
    state: string;
    source: string;
  }[];
  assert.deepEqual(
    rows.map((row) => `${row.source}/${row.state}`),
    ["inferred/confirmed", "calendar/confirmed"],
  );
  db.close();
});

test("ingestIcs ignores events that do not look like sleep", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-ics-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const file = writeIcs(dir, [
    { uid: "event-2@google.com", start: "20261211T100000Z", end: "20261211T110000Z", summary: "Standup" },
  ]);
  assert.equal(await ingestIcs(db, [file]), 0);
  const count = db.prepare("SELECT COUNT(*) AS n FROM sleep").get() as { n: number };
  assert.equal(count.n, 0);
  db.close();
});
