import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { insertEvents, openDb } from "../src/db.ts";
import { emptyModel } from "../src/model.ts";
import { runDetect } from "../src/pipeline.ts";

function event(
  base: number,
  device: string,
  startHour: number,
  endHour: number,
  app: string,
) {
  return {
    device,
    bucket: `${device}-bucket`,
    type: "currentwindow",
    startMs: base + startHour * 3_600_000,
    endMs: base + endHour * 3_600_000,
    app,
    title: null,
  };
}

test("runDetect refreshes a pending candidate after late phone activity arrives", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-pipeline-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const base = Date.parse("2026-12-15T00:00:00Z");
  const now = base + 12 * 3_600_000;
  insertEvents(db, [event(base, "pc", 0, 1, "terminal"), event(base, "pc", 11, 12, "terminal")]);

  const first = runDetect(db, emptyModel(), { now, minScore: 0.1 });
  assert.equal(first.inserted, 1);
  const before = db.prepare("SELECT * FROM sleep WHERE key LIKE 'cand:%'").get() as {
    id: number;
    start_ms: number;
    end_ms: number;
    features: string;
  };
  assert.equal(before.start_ms, base + 3_600_000);
  assert.equal(before.end_ms, base + 11 * 3_600_000);

  insertEvents(db, [
    event(base, "phone", 2, 2.5, "telegram"),
    {
      device: "phone",
      bucket: "phone-unlock",
      type: "os.lockscreen.unlocks",
      startMs: base + 2 * 3_600_000,
      endMs: base + 2 * 3_600_000,
      app: null,
      title: null,
    },
  ]);
  const second = runDetect(db, emptyModel(), { now, minScore: 0.1 });
  assert.equal(second.updated, 1);
  assert.equal(second.inserted, 1);

  const old = db.prepare("SELECT * FROM sleep WHERE id = ?").get(before.id) as {
    id: number;
    start_ms: number;
    end_ms: number;
    features: string;
  };
  assert.ok(old);
  assert.equal(old.start_ms, base + 2.5 * 3_600_000);
  assert.equal(old.end_ms, base + 11 * 3_600_000);
  assert.equal(JSON.parse(old.features).phoneLast, 1);
  const count = db.prepare("SELECT COUNT(*) AS n FROM sleep WHERE state = 'pending'").get() as {
    n: number;
  };
  assert.equal(count.n, 2);
  db.close();
});

test("runDetect removes a pending candidate that late phone activity invalidates", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-pipeline-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const base = Date.parse("2026-12-15T00:00:00Z");
  const now = base + 12 * 3_600_000;
  insertEvents(db, [event(base, "pc", 0, 1, "terminal"), event(base, "pc", 11, 12, "terminal")]);
  assert.equal(runDetect(db, emptyModel(), { now, minScore: 0.1 }).inserted, 1);

  insertEvents(db, [event(base, "phone", 1.5, 10.5, "telegram")]);
  const second = runDetect(db, emptyModel(), { now, minScore: 0.1 });
  assert.equal(second.removed, 1);
  assert.equal(second.inserted, 0);
  const count = db.prepare("SELECT COUNT(*) AS n FROM sleep WHERE state = 'pending'").get() as {
    n: number;
  };
  assert.equal(count.n, 0);
  db.close();
});
