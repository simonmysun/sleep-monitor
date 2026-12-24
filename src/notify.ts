import type { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import { markNotified, pendingSleep } from "./db.ts";
import { sendMail } from "./mail.ts";
import { HOUR, cnDateTime, sign } from "./util.ts";
import type { OperatingPoints } from "./model.ts";
import type { SleepRow } from "./types.ts";

export interface NotifyPlan {
  strong: SleepRow[];
  digest: SleepRow[];
  naps: SleepRow[];
}

interface Evidence {
  durationHours: number;
  lastApp: string;
  lastDevice: string;
  nextDevice: string;
  prevSleep: number;
  activeBefore: number;
  confidenceMean: number | null;
  confidenceMax: number | null;
  score: number;
}

function hours(row: SleepRow): number {
  return (row.end_ms - row.start_ms) / HOUR;
}

function evidenceOf(row: SleepRow): Evidence {
  const raw = row.features ? (JSON.parse(row.features) as Record<string, unknown>) : {};
  const number = (key: string): number => Number(raw[key] ?? 0);
  const hasConf = Number(raw.hasConf ?? 0) > 0;
  return {
    durationHours: hours(row),
    lastApp: String(raw.lastApp ?? "") || "none",
    lastDevice: number("phoneLast") > 0 ? "phone" : "desktop",
    nextDevice: number("nextPhone") > 0 ? "phone" : "desktop",
    prevSleep: number("prevSleep24h"),
    activeBefore: number("activeBeforeHours"),
    confidenceMean: hasConf ? Math.round(number("confMean") * 100) : null,
    confidenceMax: hasConf ? Math.round(number("confMax") * 100) : null,
    score: row.score ?? 0,
  };
}

export function planNotifications(db: DatabaseSync, now = Date.now(), thresholds?: OperatingPoints): NotifyPlan {
  const plan: NotifyPlan = { strong: [], digest: [], naps: [] };
  const maxAge = config.notifyMaxAgeDays * 24 * HOUR;
  for (const row of pendingSleep(db)) {
    if (row.notified_ms) continue;
    if (row.end_ms > now) continue;
    if (row.end_ms < now - maxAge) continue;
    const score = row.score ?? 0;
    const duration = hours(row);
    const askScore = config.askScore || thresholds?.ask || 0.5;
    const digestScore = config.digestScore || thresholds?.digest || 0.45;
    const napScore = config.napScore || Math.min(askScore, digestScore);
    if (duration >= config.askMinHours && score >= askScore) plan.strong.push(row);
    else if (duration >= config.digestMinHours && score >= digestScore) plan.digest.push(row);
    else if (duration >= config.napMinMin / 60 && score >= napScore) plan.naps.push(row);
  }
  return plan;
}

function link(row: SleepRow, action: "confirm" | "ignore"): string {
  const signature = sign(`${row.id}:${action}`, config.secret);
  return `${config.baseUrl}/decision/${row.id}/${action}?sig=${signature}`;
}

function icsStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export function calendarLink(row: SleepRow): string {
  const evidence = evidenceOf(row);
  const details = [
    `sleep-monitor p=${evidence.score.toFixed(2)}`,
    `最后一个应用：${evidence.lastApp}`,
    `设备：${deviceName(evidence.lastDevice)} -> ${deviceName(evidence.nextDevice)}`,
    `睡前连续活动：${evidence.activeBefore.toFixed(1)} 小时`,
    evidence.confidenceMean === null
      ? "手机睡眠置信度：无数据"
      : `手机睡眠置信度：均值 ${evidence.confidenceMean} / 峰值 ${evidence.confidenceMax}`,
  ].join("\n");
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: "Slept",
    dates: `${icsStamp(row.start_ms)}/${icsStamp(row.end_ms)}`,
    ctz: config.timeZone,
    details,
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function describe(row: SleepRow): string {
  return `${cnDateTime(row.start_ms, config.timeZone)} → ${cnDateTime(row.end_ms, config.timeZone)}`;
}

function deviceName(device: string): string {
  return device === "phone" ? "手机" : "电脑";
}

function evidenceLines(row: SleepRow): string[] {
  const e = evidenceOf(row);
  return [
    `时长：${e.durationHours.toFixed(1)} 小时`,
    `最后一个应用：${e.lastApp}`,
    `设备：${deviceName(e.lastDevice)} → ${deviceName(e.nextDevice)}`,
    `睡前连续活动：${e.activeBefore.toFixed(1)} 小时（此前最后一次连续活动的时长）`,
    `前 24 小时已睡：${e.prevSleep.toFixed(1)} 小时`,
    e.confidenceMean === null
      ? "手机睡眠置信度：无数据"
      : `手机睡眠置信度：均值 ${e.confidenceMean} / 峰值 ${e.confidenceMax}`,
    `模型置信度：${(e.score * 100).toFixed(0)} %`,
  ];
}

export function renderEmail(plan: NotifyPlan): { subject: string; text: string; html: string } {
  const total = plan.strong.length + plan.digest.length;
  const first = plan.strong[0] ?? plan.digest[0];
  const rows = [...plan.strong, ...plan.digest];
  const dayFormat = new Intl.DateTimeFormat("zh-CN", {
    timeZone: config.timeZone,
    day: "2-digit",
    month: "2-digit",
  });
  const subject =
    total === 1
      ? `睡眠记录 ${cnDateTime(first.start_ms, config.timeZone)}`
      : `睡眠候选 ${dayFormat.format(new Date(Math.min(...rows.map((row) => row.start_ms))))}–${dayFormat.format(
          new Date(Math.max(...rows.map((row) => row.start_ms))),
        )}（${total} 段）`;
  const dashboardUrl = config.baseUrl.replace(/\/+$/, "");
  const lines: string[] = [`Dashboard: ${dashboardUrl}`];
  const blocks: string[] = [];
  const section = (title: string, rows: SleepRow[], hint: string) => {
    if (rows.length === 0) return;
    lines.push("", title, hint);
    const items: string[] = [];
    for (const row of rows) {
      lines.push(`- ${describe(row)}`);
      for (const line of evidenceLines(row)) lines.push(`    ${line}`);
      lines.push(`    add to calendar: ${calendarLink(row)}`);
      lines.push(`    confirm: ${link(row, "confirm")}`);
      lines.push(`    ignore : ${link(row, "ignore")}`);
      const evidence = evidenceLines(row)
        .map((line) => `<div style="color:#555;font-size:12px">${escapeHtml(line)}</div>`)
        .join("");
      items.push(
        `<li style="margin-bottom:16px">` +
          `<div style="font-weight:600">${escapeHtml(describe(row))}</div>` +
          evidence +
          `<div style="margin-top:8px">` +
          `<a href="${calendarLink(row)}" style="padding:6px 12px;background:#1a73e8;color:#fff;border-radius:4px;text-decoration:none">加入 Google 日历</a> ` +
          `<a href="${link(row, "confirm")}" style="padding:6px 12px;background:#2e7d32;color:#fff;border-radius:4px;text-decoration:none">直接记录</a> ` +
          `<a href="${link(row, "ignore")}" style="padding:6px 12px;background:#eee;color:#333;border-radius:4px;text-decoration:none">不是睡眠</a>` +
          `</div></li>`,
      );
    }
    blocks.push(
      `<h3 style="margin:18px 0 6px">${escapeHtml(title)}</h3>` +
        `<p style="color:#666;margin:0 0 8px">${escapeHtml(hint)}</p>` +
        `<ul style="padding-left:18px;line-height:1.5;list-style:none">${items.join("")}</ul>`,
    );
  };
  section("很可能是睡眠", plan.strong, "手机和电脑长时间都没有活动。");
  section("可能是睡眠", plan.digest, "证据较弱，加入日历前请核对时间。");
  const dashboardLink = `<p style="margin:0 0 14px"><a href="${escapeHtml(dashboardUrl)}" style="color:#1a73e8">打开 Sleep Monitor 仪表盘：${escapeHtml(dashboardUrl)}</a></p>`;
  const html = `<div style="font-family:system-ui,sans-serif;max-width:680px">${dashboardLink}${blocks.join("")}</div>`;
  return { subject, text: lines.join("\n").trim(), html };
}

export async function notify(db: DatabaseSync, now = Date.now(), thresholds?: OperatingPoints) {
  const plan = planNotifications(db, now, thresholds);
  const rows = [...plan.strong, ...plan.digest];
  if (rows.length === 0) return { sent: false, count: 0 };
  const mail = renderEmail(plan);
  const result = await sendMail(mail);
  markNotified(db, rows.map((row) => row.id), now);
  return { sent: result.delivered, count: rows.length };
}
