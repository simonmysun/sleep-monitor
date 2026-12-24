import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { readJobStatus } from "../src/jobs.ts";
import { createServer } from "../src/server.ts";
import { sign } from "../src/util.ts";

test("manual job endpoint requires a valid signature and records status", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-server-"));
  const db = openDb(path.join(dir, "sleep.db"));
  const server = createServer(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const forbidden = await fetch(`${base}/api/run/detect?sig=bad`, { method: "POST" });
    assert.equal(forbidden.status, 403);

    const response = await fetch(
      `${base}/api/run/detect?sig=${sign("run:detect", config.secret)}`,
      { method: "POST" },
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok: boolean; detected: { inserted: number } };
    assert.equal(body.ok, true);
    assert.equal(body.detected.inserted, 0);
    assert.equal(readJobStatus(db, "detect")?.ok, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});
