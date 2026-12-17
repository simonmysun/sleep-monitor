import http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { allSleep, findSleepById, setSleepState } from "./db.ts";
import { dayData, renderDashboard } from "./dashboard.ts";
import { localDay, verifySign } from "./util.ts";
import { config } from "./config.ts";
import type { SleepRow } from "./types.ts";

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

export function createServer(db: DatabaseSync): http.Server {
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(renderDashboard(db));
      return;
    }
    if (url.pathname === "/api/day") {
      const rawDate = url.searchParams.get("date") ?? localDay(Date.now(), config.timeZone);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
        response.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ error: "date must be YYYY-MM-DD" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(dayData(db, rawDate)));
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
