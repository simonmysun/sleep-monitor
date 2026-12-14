import http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { allSleep, findSleepById, setSleepState } from "./db.ts";
import { calendarLink } from "./notify.ts";
import { HOUR, formatLocal, sign, verifySign } from "./util.ts";
import { config } from "./config.ts";
import type { SleepRow } from "./types.ts";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decisionLink(row: SleepRow, action: "confirm" | "ignore"): string {
  const signature = sign(`${row.id}:${action}`, config.secret);
  return `/decision/${row.id}/${action}?sig=${signature}`;
}

function durationHours(row: SleepRow): string {
  return `${((row.end_ms - row.start_ms) / HOUR).toFixed(1)} h`;
}

function icsFor(row: SleepRow): string {
  const format = (ms: number) =>
    new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//sleep-monitor//EN",
    "BEGIN:VEVENT",
    `UID:sleep-${row.id}@sleep-monitor`,
    `DTSTAMP:${format(Date.now())}`,
    `DTSTART:${format(row.start_ms)}`,
    `DTEND:${format(row.end_ms)}`,
    "SUMMARY:Slept",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

function renderPage(db: DatabaseSync): string {
  const rows = allSleep(db).slice(-200).reverse();
  const pending = rows.filter((row) => row.state === "pending");
  const recent = rows.filter((row) => row.state !== "pending");
  const totals = db
    .prepare("SELECT state, COUNT(*) AS n FROM sleep GROUP BY state")
    .all() as { state: string; n: number }[];
  const totalOf = (state: string) => totals.find((row) => row.state === state)?.n ?? 0;
  const rowHtml = (row: SleepRow) => {
    const features = row.features ? (JSON.parse(row.features) as Record<string, unknown>) : {};
    const lastApp = String(features.lastApp ?? "");
    const conf = features.hasConf
      ? `${Math.round(Number(features.confMean) * 100)}→${Math.round(Number(features.confMax) * 100)}`
      : "";
    return `<tr>
      <td>${escapeHtml(formatLocal(row.start_ms, config.timeZone, config.locale))}</td>
      <td>${escapeHtml(formatLocal(row.end_ms, config.timeZone, config.locale))}</td>
      <td>${durationHours(row)}</td>
      <td>${row.kind}</td>
      <td>${row.source}/${row.state}</td>
      <td>${row.score === null ? "" : row.score.toFixed(2)}</td>
      <td>${escapeHtml(lastApp)}</td>
      <td>${escapeHtml(conf)}</td>
      <td>${
        row.state === "pending"
          ? `<a class="ok" href="${decisionLink(row, "confirm")}">记录</a> ` +
            `<a class="no" href="${decisionLink(row, "ignore")}">忽略</a> ` +
            `<a href="${escapeHtml(calendarLink(row))}">+gcal</a>`
          : row.state === "confirmed"
            ? `<a href="/record/${row.id}.ics">ics</a>`
            : `<a href="${escapeHtml(calendarLink(row))}">+gcal</a>`
      }</td>
    </tr>`;
  };
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>Sleep Monitor</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{font-family:system-ui,-apple-system,sans-serif;margin:24px;color:#222}
h1{font-size:20px} h2{font-size:16px;margin-top:28px}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{padding:6px 8px;border-bottom:1px solid #e5e5e5;text-align:left;white-space:nowrap}
th{color:#666;font-weight:500}
a.ok{color:#fff;background:#2e7d32;padding:3px 10px;border-radius:4px;text-decoration:none}
a.no{color:#333;background:#eee;padding:3px 10px;border-radius:4px;text-decoration:none}
.empty{color:#888}
</style></head><body>
<h1>Sleep Monitor</h1>
<p class="empty">${totalOf("pending")} pending · ${totalOf("confirmed")} confirmed · ${totalOf("ignored")} ignored · tz ${escapeHtml(config.timeZone)}</p>
<h2>待确认</h2>
${
  pending.length === 0
    ? '<p class="empty">没有待确认的睡眠段。</p>'
    : `<table><tr><th>start</th><th>end</th><th>duration</th><th>kind</th><th>source</th><th>p</th><th>last app</th><th>conf</th><th></th></tr>${pending
        .map(rowHtml)
        .join("")}</table>`
}
<h2>已记录</h2>
${
  recent.length === 0
    ? '<p class="empty">暂无记录。</p>'
    : `<table><tr><th>start</th><th>end</th><th>duration</th><th>kind</th><th>source</th><th>p</th><th>last app</th><th>conf</th><th></th></tr>${recent
        .map(rowHtml)
        .join("")}</table>`
}
</body></html>`;
}

export function createServer(db: DatabaseSync): http.Server {
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(renderPage(db));
      return;
    }
    if (url.pathname === "/api/state") {
      const rows = allSleep(db);
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ count: rows.length, rows }));
      return;
    }
    const decision = url.pathname.match(/^\/decision\/(\d+)\/(confirm|ignore)$/);
    if (decision) {
      const id = Number(decision[1]);
      const action = decision[2] as "confirm" | "ignore";
      const signature = url.searchParams.get("sig") ?? "";
      if (!verifySign(`${id}:${action}`, signature, config.secret)) {
        response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        response.end("bad signature");
        return;
      }
      const row = findSleepById(db, id);
      if (!row) {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("not found");
        return;
      }
      if (row.state === "pending") {
        setSleepState(db, id, action === "confirm" ? "confirmed" : "ignored");
      }
      response.writeHead(302, { location: "/" });
      response.end();
      return;
    }
    const ics = url.pathname.match(/^\/record\/(\d+)\.ics$/);
    if (ics) {
      const row = findSleepById(db, Number(ics[1]));
      if (!row) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "text/calendar; charset=utf-8" });
      response.end(icsFor(row));
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found");
  });
}

export function startServer(db: DatabaseSync): http.Server {
  const server = createServer(db);
  server.listen(config.port, config.host, () => {
    console.log(`sleep-monitor listening on http://${config.host}:${config.port}`);
  });
  return server;
}
