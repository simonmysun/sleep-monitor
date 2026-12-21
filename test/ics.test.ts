import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "../src/config.ts";
import { openDb, upsertSleep } from "../src/db.ts";
import { ingestIcs } from "../src/ingest.ts";
import { localDateTimeToMs, localDay, parseLocalDate } from "../src/util.ts";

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

function writeRawIcs(dir: string, body: string): string {
  const file = path.join(dir, "calendar.ics");
  fs.writeFileSync(file, `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${body}END:VCALENDAR\r\n`);
  return file;
}

test("ingestIcs adds labels and replaces a pending candidate it covers", async () => {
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
    ["calendar/confirmed"],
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

test("ingestIcs resolves all-day events to local day boundaries", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-ics-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const file = writeRawIcs(
    dir,
    "BEGIN:VEVENT\r\nUID:allday@test\r\nDTSTAMP:20261214T000000Z\r\n" +
      "DTSTART;VALUE=DATE:20261215\r\nDTEND;VALUE=DATE:20261217\r\n" +
      "SUMMARY:Conference\r\nEND:VEVENT\r\n",
  );
  await ingestIcs(db, [file]);
  const row = db
    .prepare("SELECT start_ms, end_ms, all_day FROM calendar_event WHERE uid = ?")
    .get("allday@test") as { start_ms: number; end_ms: number; all_day: number };
  assert.equal(row.all_day, 1);
  assert.equal(row.start_ms, parseLocalDate("2026-12-15", config.timeZone));
  assert.equal(row.end_ms, parseLocalDate("2026-12-17", config.timeZone));
  db.close();
});

test("ingestIcs converts TZID and floating times instead of using the process timezone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-ics-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const file = writeRawIcs(
    dir,
    "BEGIN:VEVENT\r\nUID:zoned@test\r\nDTSTAMP:20261214T000000Z\r\n" +
      "DTSTART;TZID=Asia/Shanghai:20261215T230000\r\n" +
      "DTEND;TZID=Asia/Shanghai:20261216T070000\r\n" +
      "SUMMARY:Zoned\r\nEND:VEVENT\r\n" +
      "BEGIN:VEVENT\r\nUID:floating@test\r\nDTSTAMP:20261214T000000Z\r\n" +
      "DTSTART:20261215T230000\r\nDTEND:20261216T070000\r\n" +
      "SUMMARY:Floating\r\nEND:VEVENT\r\n",
  );
  await ingestIcs(db, [file]);
  const rows = db
    .prepare("SELECT uid, start_ms, end_ms FROM calendar_event ORDER BY uid")
    .all() as { uid: string; start_ms: number; end_ms: number }[];
  const byUid = new Map(rows.map((row) => [row.uid, { uid: row.uid, start_ms: row.start_ms, end_ms: row.end_ms }]));
  assert.deepEqual(byUid.get("zoned@test"), {
    uid: "zoned@test",
    start_ms: Date.parse("2026-12-15T15:00:00Z"),
    end_ms: Date.parse("2026-12-15T23:00:00Z"),
  });
  assert.deepEqual(byUid.get("floating@test"), {
    uid: "floating@test",
    start_ms: localDateTimeToMs(2026, 12, 15, 23, 0, 0, config.timeZone),
    end_ms: localDateTimeToMs(2026, 12, 16, 7, 0, 0, config.timeZone),
  });
  db.close();
});

test("ingestIcs expands recurring all-day events across DST and honors EXDATE", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-ics-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const file = writeRawIcs(
    dir,
    "BEGIN:VEVENT\r\nUID:recurring@test\r\nDTSTAMP:20261214T000000Z\r\n" +
      "DTSTART;VALUE=DATE:20260329\r\nDTEND;VALUE=DATE:20260330\r\n" +
      "RRULE:FREQ=DAILY;COUNT=3\r\nEXDATE;VALUE=DATE:20260330\r\n" +
      "SUMMARY:Standup\r\nEND:VEVENT\r\n",
  );
  await ingestIcs(db, [file]);
  const rows = db
    .prepare("SELECT uid, start_ms, end_ms, all_day FROM calendar_event ORDER BY start_ms")
    .all() as { uid: string; start_ms: number; end_ms: number; all_day: number }[];
  assert.deepEqual(
    rows.map((row) => [localDay(row.start_ms, config.timeZone), row.all_day]),
    [
      ["2026-03-29", 1],
      ["2026-03-31", 1],
    ],
  );
  for (const row of rows) {
    const date = localDay(row.start_ms, config.timeZone);
    const next = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    assert.equal(row.start_ms, parseLocalDate(date, config.timeZone));
    assert.equal(row.end_ms, parseLocalDate(next, config.timeZone));
  }
  db.close();
});

test("ingestIcs replaces a locally confirmed candidate once the calendar has it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-ics-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const startMs = Date.parse("2026-12-11T04:37:00Z");
  const endMs = Date.parse("2026-12-11T07:35:00Z");
  upsertSleep(db, {
    startMs,
    endMs,
    kind: "night",
    source: "inferred",
    state: "confirmed",
    key: "cand:2",
    score: 0.9,
  });
  const file = writeIcs(dir, [
    { uid: "event-3@google.com", start: "20261211T043700Z", end: "20261211T073500Z", summary: "Slept" },
  ]);
  assert.equal(await ingestIcs(db, [file]), 1);
  const rows = db.prepare("SELECT source, state FROM sleep ORDER BY id").all() as {
    source: string;
    state: string;
  }[];
  assert.deepEqual(
    rows.map((row) => `${row.source}/${row.state}`),
    ["calendar/confirmed"],
  );
  db.close();
});
