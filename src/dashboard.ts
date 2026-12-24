import type { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import {
  calendarEventsBetween,
  eventsBetween,
  sleepBetween,
  type CalendarEventRow,
} from "./db.ts";
import { localDay, parseLocalDate, sign } from "./util.ts";
import { calendarLink } from "./notify.ts";
import { confidenceEntityForRange } from "./pipeline.ts";
import { readJobStatuses, type JobName } from "./jobs.ts";
import type { RawEvent, SleepRow } from "./types.ts";

export interface DaySegment {
  s: number;
  e: number;
  l: string;
  t: string;
}

export interface DayData {
  date: string;
  from: number;
  to: number;
  tz: string;
  ticks: { t: number; label: string }[];
  tracks: { id: string; label: string; segments?: DaySegment[]; markers?: number[] }[];
  confidence: { fine: [number, number][]; hourly: [number, number][] };
  sleep: {
    id: number;
    s: number;
    e: number;
    kind: string;
    source: string;
    state: string;
    score: number | null;
  }[];
  calendar: { uid: string; summary: string; s: number; e: number; allDay: boolean }[];
}

function nextDate(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

export function dayRange(date: string, timeZone: string): { from: number; to: number } {
  return {
    from: parseLocalDate(date, timeZone),
    to: parseLocalDate(nextDate(date), timeZone),
  };
}

function hourTicks(from: number, to: number, timeZone: string): { t: number; label: string }[] {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const ticks: { t: number; label: string }[] = [];
  const hours = Math.round((to - from) / 3_600_000);
  for (let index = 0; index <= hours; index += 1) {
    const t = from + index * 3_600_000;
    if (t > to) break;
    ticks.push({ t, label: formatter.format(new Date(t)) });
  }
  return ticks;
}

function mergeSegments(
  events: RawEvent[],
  from: number,
  to: number,
  labelOf: (event: RawEvent) => string,
  titleOf: (event: RawEvent) => string,
  gapMs: number,
): DaySegment[] {
  const items: DaySegment[] = [];
  for (const event of events) {
    const s = Math.max(event.startMs, from);
    const e = Math.min(event.endMs, to);
    if (e <= s) continue;
    items.push({ s, e, l: labelOf(event), t: titleOf(event) });
  }
  items.sort((a, b) => a.s - b.s || a.e - b.e);
  const merged: DaySegment[] = [];
  for (const item of items) {
    const last = merged.at(-1);
    if (last && last.l === item.l && item.s <= last.e + gapMs) {
      last.e = Math.max(last.e, item.e);
    } else {
      merged.push(item);
    }
  }
  return merged;
}

export function dayData(db: DatabaseSync, date: string): DayData {
  const { from, to } = dayRange(date, config.timeZone);
  const phoneDevices = new Set(
    (
      db.prepare("SELECT DISTINCT device FROM event WHERE type = 'os.lockscreen.unlocks'").all() as {
        device: string;
      }[]
    ).map((row) => row.device),
  );
  const events = eventsBetween(db, from, to);
  const ofType = (type: string) => events.filter((event) => event.type === type);

  const phone = mergeSegments(
    ofType("currentwindow").filter((event) => phoneDevices.has(event.device)),
    from,
    to,
    (event) => event.app ?? "?",
    (event) => event.title ?? "",
    30_000,
  );
  const desktop = mergeSegments(
    ofType("currentwindow").filter((event) => !phoneDevices.has(event.device)),
    from,
    to,
    (event) => event.app ?? "?",
    (event) => event.title ?? "",
    30_000,
  );
  const browser = mergeSegments(
    ofType("web.tab.current"),
    from,
    to,
    (event) => event.app ?? "?",
    (event) => event.title ?? "",
    30_000,
  );
  const editor = mergeSegments(
    ofType("app.editor.activity"),
    from,
    to,
    (event) => event.app ?? "?",
    (event) => event.title ?? "",
    30_000,
  );
  const afk = mergeSegments(
    ofType("afkstatus"),
    from,
    to,
    (event) => event.app ?? "?",
    () => "",
    5_000,
  );
  const unlocks = [
    ...new Set(
      ofType("os.lockscreen.unlocks")
        .map((event) => event.startMs)
        .filter((time) => time >= from && time <= to),
    ),
  ].sort((a, b) => a - b);

  const confidenceEntity = confidenceEntityForRange(db, from, to);
  const confidenceRows = (
    confidenceEntity
      ? db
          .prepare(
            "SELECT type, value, start_ms AS time FROM event WHERE type IN ('sleep_confidence','sleep_confidence_hourly') AND app = ? AND start_ms >= ? AND start_ms < ? AND value IS NOT NULL ORDER BY start_ms ASC",
          )
          .all(confidenceEntity, from, to)
      : db
          .prepare(
            "SELECT type, value, start_ms AS time FROM event WHERE type IN ('sleep_confidence','sleep_confidence_hourly') AND start_ms >= ? AND start_ms < ? AND value IS NOT NULL ORDER BY start_ms ASC",
          )
          .all(from, to)
  ) as { type: string; value: number; time: number }[];
  const fine: [number, number][] = [];
  const hourly: [number, number][] = [];
  for (const row of confidenceRows) {
    if (row.type === "sleep_confidence") fine.push([row.time, row.value]);
    else hourly.push([row.time, row.value]);
  }

  const sleepRows = sleepBetween(db, from, to).map((row: SleepRow) => ({
    id: row.id,
    s: Math.max(row.start_ms, from),
    e: Math.min(row.end_ms, to),
    kind: row.kind,
    source: row.source,
    state: row.state,
    score: row.score,
  }));

  const calendar = calendarEventsBetween(db, from, to)
    .map((row: CalendarEventRow) => ({
      uid: row.uid,
      summary: row.summary,
      s: row.start_ms,
      e: row.end_ms,
      allDay: row.all_day === 1,
    }));

  return {
    date,
    from,
    to,
    tz: config.timeZone,
    ticks: hourTicks(from, to, config.timeZone),
    tracks: [
      { id: "phone", label: "手机", segments: phone },
      { id: "desktop", label: "电脑", segments: desktop },
      { id: "browser", label: "浏览器", segments: browser },
      { id: "editor", label: "编辑器", segments: editor },
      { id: "afk", label: "AFK", segments: afk },
      { id: "unlocks", label: "解锁", markers: unlocks },
    ],
    confidence: { fine, hourly },
    sleep: sleepRows,
    calendar,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function durationHours(row: SleepRow): string {
  return `${((row.end_ms - row.start_ms) / 3_600_000).toFixed(1)} h`;
}

function decisionLink(row: SleepRow, action: "confirm" | "ignore"): string {
  return `/decision/${row.id}/${action}?sig=${sign(`${row.id}:${action}`, config.secret)}`;
}

function formatStamp(ms: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: config.timeZone,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ms));
}

function renderJobStatuses(db: DatabaseSync): string {
  const statuses = readJobStatuses(db);
  const labels: Record<JobName, string> = {
    calendar: "日历同步",
    detect: "推断",
    tick: "完整同步",
    train: "重新训练",
  };
  const items = (["calendar", "detect", "tick", "train"] as JobName[])
    .map((name) => {
      const status = statuses[name];
      if (!status) return `<span>${labels[name]}：尚未运行</span>`;
      const suffix = status.ok ? "" : `（失败：${escapeHtml(status.error ?? "unknown")}）`;
      return `<span>${labels[name]}：${escapeHtml(formatStamp(status.at))}${suffix}</span>`;
    })
    .join("");
  const tickSchedule =
    config.scheduleTickMinutes > 0
      ? `每 ${config.scheduleTickMinutes} 分钟自动同步（抓取日历、重新推断、发送邮件）`
      : "自动同步已关闭";
  const trainSchedule =
    config.scheduleTrainHours > 0
      ? `每 ${config.scheduleTrainHours} 小时重新训练模型`
      : "自动重训已关闭";
  return (
    `<div class="muted">调度：${tickSchedule}；${trainSchedule}</div>` +
    `<div class="muted job-status">${items}</div>`
  );
}

export function renderDashboard(db: DatabaseSync): string {
  const today = localDay(Date.now(), config.timeZone);
  const jobStatusHtml = renderJobStatuses(db);
  const runSignatures = {
    calendar: sign("run:calendar", config.secret),
    detect: sign("run:detect", config.secret),
    tick: sign("run:tick", config.secret),
  };
  const pendingRows = db
    .prepare(
      "SELECT * FROM sleep WHERE state = 'pending' OR (state = 'confirmed' AND source != 'calendar') ORDER BY start_ms DESC",
    )
    .all() as unknown as SleepRow[];
  const pendingHtml = pendingRows
    .map((row) => {
      const features = row.features ? (JSON.parse(row.features) as Record<string, unknown>) : {};
      const conf = features.hasConf
        ? `${Math.round(Number(features.confMean) * 100)}→${Math.round(Number(features.confMax) * 100)}`
        : "";
      const time = (ms: number) =>
        new Intl.DateTimeFormat("zh-CN", {
          timeZone: config.timeZone,
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(ms));
      const tag =
        row.state === "pending"
          ? `<a class="ok" href="${decisionLink(row, "confirm")}">记录</a> ` +
            `<a class="no" href="${decisionLink(row, "ignore")}">忽略</a> ` +
            `<a href="${escapeHtml(calendarLink(row))}" target="_blank" rel="noopener">+gcal</a>`
          : `<span class="muted">已记录，等待日历</span> ` +
            `<a href="${escapeHtml(calendarLink(row))}" target="_blank" rel="noopener">+gcal</a>`;
      return `<tr class="pending-row" data-start="${row.start_ms}" data-end="${row.end_ms}" data-date="${localDay(row.start_ms, config.timeZone)}">
        <td>${escapeHtml(time(row.start_ms))}</td>
        <td>${escapeHtml(time(row.end_ms))}</td>
        <td>${durationHours(row)}</td>
        <td>${row.score === null ? "" : row.score.toFixed(2)}</td>
        <td>${escapeHtml(String(features.lastApp ?? ""))}</td>
        <td>${escapeHtml(conf)}</td>
        <td>${tag}</td>
      </tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>Sleep Monitor</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; background: #f7f8fa; color: #1f2328; }
  header { display: flex; align-items: center; gap: 10px; padding: 12px 20px; background: #fff; border-bottom: 1px solid #e5e7eb; flex-wrap: wrap; }
  h1 { font-size: 18px; margin: 0 12px 0 0; }
  h2 { font-size: 15px; margin: 0 0 10px; }
  button, input[type=date] { font-size: 14px; padding: 4px 10px; border: 1px solid #d0d7de; background: #fff; border-radius: 6px; cursor: pointer; }
  button:hover { background: #f3f4f6; }
  button:disabled { opacity: 0.6; cursor: default; }
  .actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .muted { color: #6b7280; font-size: 12px; }
  .job-status { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 6px; }
  main { padding: 18px 20px 40px; max-width: 1500px; margin: 0 auto; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 16px; margin-bottom: 18px; }
  .timeline { position: relative; }
  .axis { display: flex; margin-left: 76px; height: 16px; position: relative; font-size: 10px; color: #8b949e; }
  .axis span { position: absolute; transform: translateX(-50%); white-space: nowrap; }
  .row { display: flex; align-items: stretch; min-height: 24px; margin: 2px 0; }
  .label { width: 76px; flex: none; font-size: 12px; color: #6b7280; padding-right: 8px; text-align: right; display: flex; align-items: center; justify-content: flex-end; }
  .track { position: relative; flex: 1; min-width: 0; background: #f6f8fa; border-radius: 4px; overflow: hidden; min-height: 20px; }
  .track .grid-line { position: absolute; top: 0; bottom: 0; width: 1px; background: #e8ebee; }
  .seg { position: absolute; top: 2px; bottom: 2px; border-radius: 3px; overflow: hidden; font-size: 10px; line-height: 20px; padding: 0 3px; white-space: nowrap; color: #fff; cursor: default; }
  .seg.cal { background: #3b82f6; }
  .seg.sleep.confirmed { background: #2e7d32; }
  .seg.sleep.pending { background: #d97706; }
  .seg.sleep.ignored { background: #9ca3af; }
  .seg.afknot { background: #10b981; }
  .seg.afk { background: #e5e7eb; color: #4b5563; }
  .seg.ghost { background: rgba(217,119,6,0.12); color: #b45309; border: 1px dashed #d97706; top: 2px; bottom: 2px; line-height: 18px; }
  .range { position: absolute; top: 0; bottom: 0; background: rgba(217, 119, 6, 0.14); border-left: 1px dashed #d97706; border-right: 1px dashed #d97706; pointer-events: none; }
  .pending-row { cursor: pointer; }
  .pending-row:hover { background: #fff7ed; }
  .pending-row.active { background: #ffedd5; }
  .unlock { position: absolute; top: 5px; bottom: 5px; width: 2px; background: #f97316; border-radius: 1px; }
  .conf { width: 100%; height: 44px; display: block; }
  .sleeps { width: 100%; border-collapse: collapse; font-size: 13px; }
  .sleeps th, .sleeps td { padding: 6px 8px; border-bottom: 1px solid #e5e5e5; text-align: left; white-space: nowrap; }
  .sleeps th { color: #666; font-weight: 500; }
  a.ok { color: #fff; background: #2e7d32; padding: 3px 10px; border-radius: 4px; text-decoration: none; }
  a.no { color: #333; background: #eee; padding: 3px 10px; border-radius: 4px; text-decoration: none; }
  #hint { font-size: 12px; color: #6b7280; margin-top: 8px; }
</style>
</head>
<body>
<header>
  <h1>Sleep Monitor</h1>
  <button id="prev">◀</button>
  <input type="date" id="date" value="${today}">
  <button id="next">▶</button>
  <button id="todayBtn">今天</button>
  <span class="muted" id="tz">${escapeHtml(config.timeZone)}</span>
</header>
<main>
  <div class="card">
    <h2>同步与推断</h2>
    <div class="actions">
      <button data-job="calendar">立即同步日历</button>
      <button data-job="detect">重新推断</button>
      <button data-job="tick">完整同步</button>
      <span class="muted" id="job-msg"></span>
    </div>
    ${jobStatusHtml}
  </div>
  <div class="card">
    <h2>时间线</h2>
    <div class="timeline" id="timeline"></div>
    <div id="hint">把鼠标放在色块上可以看到应用和时长。</div>
  </div>
  <div class="card">
    <h2>待确认</h2>
    ${
      pendingRows.length === 0
        ? '<p class="muted">没有待确认的睡眠段。</p>'
        : `<table class="sleeps" id="pending"><thead><tr><th>开始</th><th>结束</th><th>时长</th><th>模型 p</th><th>最后应用</th><th>手机睡眠置信度</th><th></th></tr></thead><tbody>${pendingHtml}</tbody></table>`
    }
  </div>
</main>
<script>
(function () {
  var TZ = ${JSON.stringify(config.timeZone)};
  var RUN_SIGS = ${JSON.stringify(runSignatures)};
  var dateInput = document.getElementById("date");
  var timeline = document.getElementById("timeline");
  var PALETTE = ["#4e79a7", "#f28e2b", "#e15759", "#76b7b2", "#59a14f", "#edc948", "#b07aa1", "#ff9da7", "#9c755f", "#bab0ac", "#8c6bb1", "#4daf4a", "#984ea3", "#ff7f00", "#a65628", "#f781bf"];
  function colorOf(label) {
    var h = 2166136261;
    for (var i = 0; i < label.length; i++) { h ^= label.charCodeAt(i); h = Math.imul(h, 16777619); }
    return PALETTE[(h >>> 0) % PALETTE.length];
  }
  var clockFmt = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
  var dayFmt = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, month: "2-digit", day: "2-digit" });
  function hm(ms) { return clockFmt.format(new Date(ms)); }
  function fmtRange(s, e) { return hm(s) + " – " + hm(e) + "（" + ((e - s) / 60000).toFixed(0) + " 分钟）"; }

  function addGrid(track, data) {
    data.ticks.forEach(function (tick) {
      var line = document.createElement("div");
      line.className = "grid-line";
      line.style.left = ((tick.t - data.from) / (data.to - data.from) * 100) + "%";
      track.appendChild(line);
    });
  }

  function makeRow(parent, label) {
    var row = document.createElement("div");
    row.className = "row";
    var lab = document.createElement("div");
    lab.className = "label";
    lab.textContent = label;
    var track = document.createElement("div");
    track.className = "track";
    row.appendChild(lab);
    row.appendChild(track);
    parent.appendChild(row);
    return track;
  }

  function pct(t, data) { return (t - data.from) / (data.to - data.from) * 100; }

  var CAL_ROW_HEIGHT = 48;

  function renderCalendar(data) {
    var visible = data.calendar
      .map(function (ev) {
        return { ev: ev, s: Math.max(ev.s, data.from), e: Math.min(ev.e, data.to) };
      })
      .filter(function (item) { return item.e > item.s; })
      .sort(function (a, b) { return a.s - b.s || a.e - b.e; });
    var lanes = [];
    visible.forEach(function (item) {
      var placed = false;
      for (var i = 0; i < lanes.length; i++) {
        if (lanes[i] <= item.s) { lanes[i] = item.e; item.lane = i; placed = true; break; }
      }
      if (!placed) { item.lane = lanes.length; lanes.push(item.e); }
    });
    var row = makeRow(timeline, "日历");
    row.style.height = CAL_ROW_HEIGHT + "px";
    addGrid(row, data);
    var laneHeight = Math.min(22, (CAL_ROW_HEIGHT - 4) / Math.max(1, lanes.length));
    visible.forEach(function (item) {
      var ev = item.ev;
      var el = document.createElement("div");
      el.className = "seg cal";
      el.style.left = pct(item.s, data) + "%";
      el.style.width = Math.max(0.5, pct(item.e, data) - pct(item.s, data)) + "%";
      el.style.top = (item.lane * laneHeight + 2) + "px";
      el.style.bottom = "auto";
      el.style.height = Math.max(8, laneHeight - 4) + "px";
      el.style.lineHeight = Math.max(8, laneHeight - 4) + "px";
      el.textContent = ev.summary;
      var range = ev.allDay
        ? dayFmt.format(new Date(ev.s)) + " – " + dayFmt.format(new Date(ev.e - 1)) + "（全天）"
        : fmtRange(ev.s, ev.e);
      el.title = ev.summary + "\\n" + range;
      row.appendChild(el);
    });
  }

  function renderSleep(data) {
    var track = makeRow(timeline, "睡眠");
    track.dataset.track = "sleep";
    addGrid(track, data);
    data.sleep.forEach(function (sl) {
      var el = document.createElement("div");
      el.className = "seg sleep " + sl.state;
      el.style.left = pct(sl.s, data) + "%";
      el.style.width = Math.max(0.5, pct(sl.e, data) - pct(sl.s, data)) + "%";
      el.textContent = (sl.state === "confirmed" ? "睡眠" : sl.state === "pending" ? "待确认" : "忽略") + (sl.score != null ? " p=" + sl.score.toFixed(2) : "");
      el.title = [sl.kind, sl.source + "/" + sl.state, fmtRange(sl.s, sl.e), sl.score != null ? "p=" + sl.score.toFixed(2) : ""].join("\\n");
      el.addEventListener("click", function () { if (sl.state === "pending") location.hash = "#row-" + sl.id; });
      track.appendChild(el);
    });
  }

  function renderConfidence(data) {
    var track = makeRow(timeline, "手机置信度");
    addGrid(track, data);
    var NS = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "conf");
    svg.setAttribute("viewBox", "0 0 1000 44");
    svg.setAttribute("preserveAspectRatio", "none");
    [0, 50, 100].forEach(function (v) {
      var line = document.createElementNS(NS, "line");
      line.setAttribute("x1", "0"); line.setAttribute("x2", "1000");
      line.setAttribute("y1", String(44 - v * 0.44)); line.setAttribute("y2", String(44 - v * 0.44));
      line.setAttribute("stroke", "#e5e7eb"); line.setAttribute("stroke-width", "1");
      svg.appendChild(line);
    });
    function points(list) {
      return list.map(function (p) {
        var x = (p[0] - data.from) / (data.to - data.from) * 1000;
        var y = 44 - Math.max(0, Math.min(100, p[1])) * 0.44;
        return x.toFixed(1) + "," + y.toFixed(1);
      }).join(" ");
    }
    if (data.confidence.hourly.length > 1) {
      var h = document.createElementNS(NS, "polyline");
      h.setAttribute("points", points(data.confidence.hourly));
      h.setAttribute("fill", "none"); h.setAttribute("stroke", "#9ca3af"); h.setAttribute("stroke-width", "2");
      svg.appendChild(h);
    }
    if (data.confidence.fine.length > 1) {
      var f = document.createElementNS(NS, "polyline");
      f.setAttribute("points", points(data.confidence.fine));
      f.setAttribute("fill", "none"); f.setAttribute("stroke", "#2563eb"); f.setAttribute("stroke-width", "2");
      svg.appendChild(f);
    } else if (data.confidence.fine.length === 1) {
      var c = document.createElementNS(NS, "circle");
      var p = data.confidence.fine[0];
      c.setAttribute("cx", String((p[0] - data.from) / (data.to - data.from) * 1000));
      c.setAttribute("cy", String(44 - Math.max(0, Math.min(100, p[1])) * 0.44));
      c.setAttribute("r", "3"); c.setAttribute("fill", "#2563eb");
      svg.appendChild(c);
    }
    track.appendChild(svg);
  }

  function renderSegments(data, def) {
    var track = makeRow(timeline, def.label);
    addGrid(track, data);
    (def.segments || []).forEach(function (seg) {
      var el = document.createElement("div");
      el.className = "seg";
      el.style.left = pct(seg.s, data) + "%";
      el.style.width = "max(0.5%, calc(" + (pct(seg.e, data) - pct(seg.s, data)) + "%))";
      el.style.background = colorOf(seg.l);
      el.textContent = seg.l;
      el.title = seg.l + (seg.t ? " — " + seg.t : "") + "\\n" + fmtRange(seg.s, seg.e);
      track.appendChild(el);
    });
  }

  function renderMarkers(data, def) {
    var track = makeRow(timeline, def.label);
    addGrid(track, data);
    (def.markers || []).forEach(function (t) {
      var el = document.createElement("div");
      el.className = "unlock";
      el.style.left = pct(t, data) + "%";
      el.title = hm(t) + " 解锁";
      track.appendChild(el);
    });
  }

  var state = null;
  var dayCache = {};
  var preview = null;
  var pinned = null;

  function dateOfMs(ms) {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  }

  function setPreviewFromRow(tr) {
    preview = { s: Number(tr.dataset.start), e: Number(tr.dataset.end) };
    return tr.dataset.date || dateOfMs(preview.s);
  }

  function clearPreview() {
    document.querySelectorAll(".range, .seg.ghost").forEach(function (el) { el.remove(); });
  }

  function applyPreview() {
    clearPreview();
    if (!preview || !state || state.date !== dateOfMs(preview.s)) return;
    var s = Math.max(preview.s, state.from), e = Math.min(preview.e, state.to);
    if (e <= s) return;
    var left = pct(s, state) + "%";
    var width = Math.max(0.5, pct(e, state) - pct(s, state)) + "%";
    document.querySelectorAll(".track").forEach(function (track) {
      var el = document.createElement("div");
      el.className = "range";
      el.style.left = left;
      el.style.width = width;
      track.appendChild(el);
    });
    var sleepTrack = document.querySelector('.track[data-track="sleep"]');
    if (sleepTrack) {
      var g = document.createElement("div");
      g.className = "seg ghost";
      g.style.left = left;
      g.style.width = width;
      g.textContent = "待确认 " + ((preview.e - preview.s) / 3600000).toFixed(1) + "h";
      g.title = fmtRange(preview.s, preview.e);
      sleepTrack.appendChild(g);
    }
  }

  function previewRow(tr) {
    var day = setPreviewFromRow(tr);
    if (!state || state.date !== day) load(day);
    else applyPreview();
  }

  function attachPendingRows() {
    document.querySelectorAll("#pending tr[data-start]").forEach(function (tr) {
      tr.addEventListener("mouseenter", function () { previewRow(tr); });
      tr.addEventListener("mouseleave", function () {
        if (pinned) {
          setPreviewFromRow(pinned);
          applyPreview();
        } else {
          preview = null;
          clearPreview();
        }
      });
      tr.addEventListener("click", function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest("a")) return;
        pinned = tr;
        document.querySelectorAll(".pending-row.active").forEach(function (row) { row.classList.remove("active"); });
        tr.classList.add("active");
        var day = setPreviewFromRow(tr);
        load(day).then(function () {
          if (state && state.date === day) applyPreview();
          timeline.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
      });
    });
  }

  function render(data) {
    state = data;
    timeline.innerHTML = "";
    var axis = document.createElement("div");
    axis.className = "axis";
    data.ticks.forEach(function (tick) {
      if (data.ticks.length > 25 && data.ticks.indexOf(tick) % 2 !== 0) return;
      var s = document.createElement("span");
      s.style.left = pct(tick.t, data) + "%";
      if (tick.t === data.from) s.style.transform = "none";
      else if (tick.t === data.to) s.style.transform = "translateX(-100%)";
      s.textContent = tick.label;
      axis.appendChild(s);
    });
    timeline.appendChild(axis);
    renderCalendar(data);
    renderSleep(data);
    renderConfidence(data);
    data.tracks.forEach(function (def) {
      if (def.markers) renderMarkers(data, def);
      else renderSegments(data, def);
    });
    applyPreview();
  }

  var loadSeq = 0;

  function load(date) {
    if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(date)) return Promise.resolve();
    var seq = ++loadSeq;
    dateInput.value = date;
    if (dayCache[date]) { render(dayCache[date]); return Promise.resolve(); }
    return fetch("/api/day?date=" + encodeURIComponent(date))
      .then(function (r) { return r.json(); })
      .then(function (data) {
        dayCache[date] = data;
        if (seq === loadSeq) render(data);
      })
      .catch(function (e) { if (seq === loadSeq) timeline.textContent = "加载失败: " + e; });
  }

  function shiftDate(delta) {
    var parts = dateInput.value.split("-").map(Number);
    var d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + delta));
    load(d.toISOString().slice(0, 10));
  }

  dateInput.value = dateOfMs(Date.now());
  document.getElementById("prev").addEventListener("click", function () { shiftDate(-1); });
  document.getElementById("next").addEventListener("click", function () { shiftDate(1); });
  document.getElementById("todayBtn").addEventListener("click", function () { load(dateOfMs(Date.now())); });
  dateInput.addEventListener("change", function () { load(dateInput.value); });

  document.querySelectorAll("button[data-job]").forEach(function (button) {
    button.addEventListener("click", function () {
      var job = button.getAttribute("data-job");
      var message = document.getElementById("job-msg");
      button.disabled = true;
      message.textContent = "正在运行：" + button.textContent + "…";
      fetch("/api/run/" + encodeURIComponent(job) + "?sig=" + encodeURIComponent(RUN_SIGS[job]), { method: "POST" })
        .then(function (response) {
          return response.json().catch(function () { return {}; }).then(function (data) {
            if (!response.ok || !data.ok) throw new Error(data.error || ("HTTP " + response.status));
            return data;
          });
        })
        .then(function (data) {
          var errors = data.ingestErrors && Object.keys(data.ingestErrors).length > 0
            ? "（部分失败：" + Object.keys(data.ingestErrors).join(", ") + "）"
            : "";
          message.textContent = "完成" + errors;
          setTimeout(function () { location.reload(); }, 600);
        })
        .catch(function (error) {
          message.textContent = "失败：" + error.message;
          button.disabled = false;
        });
    });
  });

  attachPendingRows();
  load(dateOfMs(Date.now()));
})();
</script>
</body>
</html>`;
}
