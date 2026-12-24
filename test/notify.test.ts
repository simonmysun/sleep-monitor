import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../src/config.ts";
import { renderEmail } from "../src/notify.ts";
import type { SleepRow } from "../src/types.ts";

test("renderEmail includes a clickable dashboard address", () => {
  const row: SleepRow = {
    id: 1,
    start_ms: Date.parse("2026-12-15T00:00:00Z"),
    end_ms: Date.parse("2026-12-15T08:00:00Z"),
    kind: "night",
    source: "inferred",
    state: "pending",
    uid: null,
    key: "cand:1",
    score: 0.9,
    features: JSON.stringify({ lastApp: "terminal" }),
    notified_ms: null,
    decided_ms: null,
    created_ms: 0,
  };
  const dashboardUrl = config.baseUrl.replace(/\/+$/, "");
  const email = renderEmail({ strong: [row], digest: [], naps: [] });
  assert.ok(email.text.includes(`Dashboard: ${dashboardUrl}`));
  assert.ok(email.html.includes(`href="${dashboardUrl}"`));
});
