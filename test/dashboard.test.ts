import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "../src/config.ts";
import { dayData, dayRange, renderDashboard } from "../src/dashboard.ts";
import { insertEvents, openDb, replaceCalendarEvents, upsertSleep } from "../src/db.ts";

test("dayData builds activity tracks, confidence, sleep and calendar", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-dashboard-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const date = "2026-12-15";
  const { from } = dayRange(date, config.timeZone);
  const hour = 3_600_000;
  const event = (_period: string, overrides: Record<string, unknown>) => ({
    device: "pc",
    bucket: "b",
    type: "currentwindow",
    startMs: from + 10 * hour,
    endMs: from + 11 * hour,
    app: "app",
    title: null,
    ...overrides,
  });
  insertEvents(db, [
    event("x", { type: "os.lockscreen.unlocks", device: "phone", startMs: from + 9 * hour, endMs: from + 9 * hour }),
    event("x", { device: "phone", app: "bilibili", startMs: from + 10 * hour, endMs: from + 10.5 * hour }),
    event("x", { device: "pc", app: "firefox", title: "GitHub", startMs: from + 10 * hour, endMs: from + 12 * hour }),
    event("x", { type: "web.tab.current", app: "github.com", title: "GitHub", startMs: from + 10 * hour, endMs: from + 11 * hour }),
    event("x", { type: "afkstatus", app: "not-afk", startMs: from + 10 * hour, endMs: from + 11 * hour }),
    event("x", { type: "app.editor.activity", app: "proj", title: "a.ts", startMs: from + 10 * hour, endMs: from + 10.5 * hour }),
    event("x", { type: "sleep_confidence", app: "sensor", value: 80, startMs: from + 5 * hour, endMs: from + 5 * hour }),
    event("x", { type: "sleep_confidence_hourly", app: "sensor", value: 60, startMs: from + 4 * hour, endMs: from + 4 * hour }),
  ]);
  upsertSleep(db, {
    startMs: from + 4 * hour,
    endMs: from + 6 * hour,
    kind: "night",
    source: "inferred",
    state: "pending",
    key: "cand:x",
    score: 0.8,
  });
  replaceCalendarEvents(db, [
    { uid: "cal-1", summary: "Meeting", startMs: from + 13 * hour, endMs: from + 14 * hour, allDay: false },
  ]);

  const data = dayData(db, date);
  assert.equal(data.date, date);
  assert.equal(data.tz, config.timeZone);
  const phones = data.tracks.find((track) => track.id === "phone");
  assert.deepEqual(phones?.segments?.map((seg) => seg.l), ["bilibili"]);
  const desktop = data.tracks.find((track) => track.id === "desktop");
  assert.deepEqual(desktop?.segments?.map((seg) => seg.l), ["firefox"]);
  const browser = data.tracks.find((track) => track.id === "browser");
  assert.deepEqual(browser?.segments?.map((seg) => seg.l), ["github.com"]);
  assert.equal(data.tracks.find((track) => track.id === "unlocks")?.markers?.length, 1);
  assert.deepEqual(data.confidence.fine, [[from + 5 * hour, 80]]);
  assert.deepEqual(data.confidence.hourly, [[from + 4 * hour, 60]]);
  assert.equal(data.sleep.length, 1);
  assert.equal(data.sleep[0].state, "pending");
  assert.equal(data.calendar.length, 1);
  assert.equal(data.calendar[0].summary, "Meeting");

  const html = renderDashboard(db);
  assert.ok(html.includes("Sleep Monitor"));
  assert.ok(html.includes("/api/day"));
  db.close();
});
