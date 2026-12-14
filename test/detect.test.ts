import assert from "node:assert/strict";
import test from "node:test";
import { buildIntervals, featuresOf, findCandidates, kindOf } from "../src/detect.ts";
import type { Candidate, RawEvent, SleepRow } from "../src/types.ts";

function event(overrides: Partial<RawEvent> & { startMs: number; endMs: number }): RawEvent {
  return {
    device: "phone",
    bucket: "aw-watcher-android",
    type: "currentwindow",
    app: "bilibili",
    title: null,
    ...overrides,
  };
}

test("buildIntervals merges events separated by less than the merge gap", () => {
  const intervals = buildIntervals(
    [
      event({ startMs: 0, endMs: 60_000 }),
      event({ startMs: 120_000, endMs: 180_000 }),
      event({ startMs: 600_000, endMs: 660_000 }),
    ],
    180_000,
  );
  assert.equal(intervals.length, 2);
  assert.equal(intervals[0].startMs, 0);
  assert.equal(intervals[0].endMs, 180_000);
  assert.equal(intervals[0].events.length, 2);
  assert.equal(intervals[0].lastEvent.startMs, 120_000);
  assert.equal(intervals[1].startMs, 600_000);
});

test("buildIntervals ignores idle afk status but keeps active desktop and unlocks", () => {
  const intervals = buildIntervals(
    [
      event({ type: "afkstatus", app: "afk", startMs: 0, endMs: 600_000 }),
      event({ type: "afkstatus", app: "not-afk", startMs: 900_000, endMs: 960_000, device: "desk" }),
      event({ type: "os.lockscreen.unlocks", app: null, startMs: 2_000_000, endMs: 2_000_000 }),
    ],
    60_000,
  );
  assert.equal(intervals.length, 2);
  assert.equal(intervals[0].startMs, 900_000);
  assert.equal(intervals[1].startMs, 2_000_000);
});

test("findCandidates only reports gaps inside the requested window", () => {
  const intervals = buildIntervals(
    [
      event({ startMs: 0, endMs: 60_000 }),
      event({ startMs: 60 * 60_000, endMs: 61 * 60_000 }),
      event({ startMs: 3 * 60 * 60_000, endMs: 3 * 60 * 60_000 + 60_000 }),
    ],
    60_000,
  );
  const all = findCandidates(intervals, {
    minGapMs: 25 * 60_000,
    notBeforeMs: 0,
    notAfterMs: 10 * 60 * 60_000,
  });
  assert.equal(all.length, 2);
  assert.equal(all[0].startMs, 60_000);
  assert.equal(all[0].endMs, 60 * 60_000);
  assert.equal(all[0].key, "1");

  const narrow = findCandidates(intervals, {
    minGapMs: 25 * 60_000,
    notBeforeMs: 2 * 60 * 60_000,
    notAfterMs: 10 * 60 * 60_000,
  });
  assert.equal(narrow.length, 1);
  assert.equal(narrow[0].startMs, 61 * 60_000);
});

test("featuresOf derives media, device and prior sleep features", () => {
  const candidate: Candidate = {
    startMs: 22 * 3_600_000,
    endMs: 28 * 3_600_000,
    lastEvent: event({ startMs: 21 * 3_600_000, endMs: 22 * 3_600_000, app: "Bilibili" }),
    nextEvent: event({ startMs: 28 * 3_600_000, endMs: 28 * 3_600_000, type: "os.lockscreen.unlocks" }),
    activeBeforeMs: 3_600_000,
    key: "1320",
  };
  const prior: SleepRow = {
    id: 1,
    start_ms: 12 * 3_600_000,
    end_ms: 15 * 3_600_000,
    kind: "night",
    source: "calendar",
    state: "confirmed",
    uid: "x",
    key: "cal:x",
    score: null,
    features: null,
    notified_ms: null,
    decided_ms: null,
    created_ms: 0,
  };
  const features = featuresOf(candidate, {
    phoneDevices: new Set(["phone"]),
    confirmedSleep: [prior],
    confidenceFine: [],
    confidenceHourly: [],
    fatigue: { at: () => ({ acute: 0, chronic: 0 }) },
    phoneTimes: [],
    phonePresenceMs: 12 * 3_600_000,
    confidenceMinCoverageMs: 30 * 60_000,
    confidenceStepMs: 5 * 60_000,
    timeZone: "UTC",
  });
  assert.equal(features.values.durationHours, 6);
  assert.equal(features.values.phoneLast, 1);
  assert.equal(features.values.deskLast, 0);
  assert.equal(features.values.nextPhone, 1);
  assert.equal(features.values.prevSleep24h, 3);
  assert.equal(features.values.activeBeforeHours, 1);
  assert.equal(features.lastApp, "bilibili");
});

test("kindOf splits nights from naps at 1.5 hours", () => {
  const base: Candidate = {
    startMs: 0,
    endMs: 3_600_000,
    lastEvent: event({ startMs: 0, endMs: 0 }),
    nextEvent: event({ startMs: 0, endMs: 0 }),
    activeBeforeMs: 0,
    key: "0",
  };
  assert.equal(kindOf(base), "nap");
  assert.equal(kindOf({ ...base, endMs: 90 * 60_000 }), "night");
});
