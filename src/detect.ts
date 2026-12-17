import { HOUR, MINUTE, clamp, localHour } from "./util.ts";
import type { ActivityInterval, Candidate, RawEvent, SleepRow } from "./types.ts";

export const BASE_FEATURE_CANDIDATES = [
  "durationHours",
  "hourSin",
  "hourCos",
  "phoneLast",
  "deskLast",
  "nextPhone",
  "prevSleep24h",
  "activeBeforeHours",
  "fatigueAcute",
  "fatigueChronic",
  "confMean",
  "confMax",
  "hasConf",
] as const;

export type BaseFeature = (typeof BASE_FEATURE_CANDIDATES)[number];

export const CONFIDENCE_FEATURES: BaseFeature[] = ["confMean", "confMax", "hasConf"];
export const FATIGUE_FEATURES: BaseFeature[] = ["fatigueAcute", "fatigueChronic"];

export interface FeatureBag {
  values: Record<string, number>;
  lastApp: string;
  availability: { phone: boolean; confidence: boolean };
}

export interface FeatureContext {
  phoneDevices: Set<string>;
  confirmedSleep: SleepRow[];
  fatigue: { at(time: number): { acute: number; chronic: number } };
  confidenceFine: { time: number; value: number }[];
  confidenceHourly: { time: number; value: number }[];
  confidenceMinCoverageMs: number;
  confidenceStepMs: number;
  phoneTimes: number[];
  phonePresenceMs: number;
  timeZone: string;
}

export function normalizeAppName(app: string | null | undefined): string {
  if (!app) return "none";
  return app.trim().toLowerCase() || "none";
}

const ACTIVITY_TYPES = new Set([
  "currentwindow",
  "web.tab.current",
  "app.editor.activity",
  "os.lockscreen.unlocks",
]);

export function hasNeighbour(times: number[], time: number, windowMs: number): boolean {
  let low = 0;
  let high = times.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (times[mid] < time) low = mid + 1;
    else high = mid - 1;
  }
  for (const index of [low - 1, low]) {
    if (index >= 0 && index < times.length && Math.abs(times[index] - time) <= windowMs) return true;
  }
  return false;
}

function isActivity(event: RawEvent): boolean {
  if (event.type === "afkstatus") return event.app === "not-afk";
  return ACTIVITY_TYPES.has(event.type);
}

interface AfkSpan {
  start: number;
  end: number;
  state: string;
}

const WEAK_DESKTOP_TYPES = new Set(["currentwindow", "web.tab.current", "app.editor.activity"]);

function afkTimeline(events: RawEvent[]): Map<string, AfkSpan[]> {
  const timeline = new Map<string, AfkSpan[]>();
  for (const event of events) {
    if (event.type !== "afkstatus") continue;
    const spans = timeline.get(event.device) ?? [];
    spans.push({ start: event.startMs, end: event.endMs, state: event.app ?? "" });
    timeline.set(event.device, spans);
  }
  for (const spans of timeline.values()) spans.sort((a, b) => a.start - b.start);
  return timeline;
}

function clipToActive(event: RawEvent, spans: AfkSpan[]): RawEvent[] {
  const clipped: RawEvent[] = [];
  let cursor = event.startMs;
  for (const span of spans) {
    if (span.end <= cursor) continue;
    if (span.start >= event.endMs) break;
    if (span.start > cursor) {
      clipped.push({ ...event, startMs: cursor, endMs: Math.min(span.start, event.endMs) });
    }
    if (span.state !== "afk") {
      const startMs = Math.max(span.start, cursor);
      const endMs = Math.min(span.end, event.endMs);
      if (endMs > startMs) clipped.push({ ...event, startMs, endMs });
    }
    cursor = Math.max(cursor, span.end);
    if (cursor >= event.endMs) break;
  }
  if (cursor < event.endMs) {
    clipped.push({ ...event, startMs: cursor, endMs: event.endMs });
  }
  return clipped;
}

export function activityEvents(events: RawEvent[]): RawEvent[] {
  const afk = afkTimeline(events);
  const activity: RawEvent[] = [];
  for (const event of events) {
    if (event.type === "afkstatus") {
      if (event.app === "not-afk") activity.push(event);
      continue;
    }
    if (!isActivity(event)) continue;
    const spans = afk.get(event.device);
    if (!spans || !WEAK_DESKTOP_TYPES.has(event.type)) {
      activity.push(event);
      continue;
    }
    activity.push(...clipToActive(event, spans));
  }
  return activity.sort((a, b) => a.startMs - b.startMs);
}

export function buildIntervals(events: RawEvent[], mergeGapMs: number): ActivityInterval[] {
  return intervalsOf(activityEvents(events), mergeGapMs);
}

export function intervalsOf(activity: RawEvent[], mergeGapMs: number): ActivityInterval[] {
  const intervals: ActivityInterval[] = [];
  for (const event of activity) {
    const previous = intervals.at(-1);
    if (previous && event.startMs <= previous.endMs + mergeGapMs) {
      previous.endMs = Math.max(previous.endMs, event.endMs);
      previous.lastEvent = event;
      previous.events.push(event);
    } else {
      intervals.push({
        startMs: event.startMs,
        endMs: event.endMs,
        lastEvent: event,
        firstEvent: event,
        events: [event],
      });
    }
  }
  return intervals;
}

export function phoneDevices(events: RawEvent[]): Set<string> {
  const devices = new Set<string>();
  for (const event of events) {
    if (event.type === "os.lockscreen.unlocks") devices.add(event.device);
  }
  return devices;
}

export function findCandidates(
  intervals: ActivityInterval[],
  options: { minGapMs: number; notBeforeMs: number; notAfterMs: number },
): Candidate[] {
  const candidates: Candidate[] = [];
  for (let index = 0; index < intervals.length - 1; index += 1) {
    const current = intervals[index];
    const next = intervals[index + 1];
    const startMs = current.endMs;
    const endMs = next.startMs;
    const duration = endMs - startMs;
    if (duration < options.minGapMs) continue;
    if (endMs < options.notBeforeMs || startMs > options.notAfterMs) continue;
    candidates.push({
      startMs,
      endMs,
      lastEvent: current.lastEvent,
      nextEvent: next.firstEvent,
      activeBeforeMs: current.endMs - current.startMs,
      key: `${Math.round(startMs / MINUTE)}`,
    });
  }
  return candidates;
}

export function activityWithin(candidate: Candidate, events: RawEvent[]): RawEvent | null {
  for (const event of events) {
    if (!isActivity(event)) continue;
    if (event.startMs >= candidate.endMs) break;
    if (event.endMs > candidate.startMs && event.startMs < candidate.endMs) return event;
  }
  return null;
}

export function confidenceStats(
  candidate: Candidate,
  confidence: { time: number; value: number }[],
  sampleSpanMs: number,
): { mean: number; max: number; count: number; coverageMs: number } {
  let sum = 0;
  let max = 0;
  let count = 0;
  for (const sample of confidence) {
    if (sample.time < candidate.startMs) continue;
    if (sample.time > candidate.endMs) break;
    sum += sample.value;
    max = Math.max(max, sample.value);
    count += 1;
  }
  return {
    mean: count === 0 ? 0 : sum / count,
    max,
    count,
    coverageMs: count * sampleSpanMs,
  };
}

export function unionHours(
  spans: { start: number; end: number }[],
  from: number,
  to: number,
): number {
  const clipped: [number, number][] = [];
  for (const span of spans) {
    const start = Math.max(span.start, from);
    const end = Math.min(span.end, to);
    if (end > start) clipped.push([start, end]);
  }
  clipped.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cursorStart = Number.NaN;
  let cursorEnd = Number.NaN;
  for (const [start, end] of clipped) {
    if (Number.isNaN(cursorEnd) || start > cursorEnd) {
      if (!Number.isNaN(cursorEnd)) total += cursorEnd - cursorStart;
      cursorStart = start;
      cursorEnd = end;
    } else {
      cursorEnd = Math.max(cursorEnd, end);
    }
  }
  if (!Number.isNaN(cursorEnd)) total += cursorEnd - cursorStart;
  return total / HOUR;
}

export function featuresOf(candidate: Candidate, context: FeatureContext): FeatureBag {
  const hour = localHour(candidate.startMs, context.timeZone);
  const angle = (2 * Math.PI * hour) / 24;
  const lastDeviceIsPhone = context.phoneDevices.has(candidate.lastEvent.device);
  const nextDeviceIsPhone = context.phoneDevices.has(candidate.nextEvent.device);
  const previousSleep = unionHours(
    context.confirmedSleep.map((sleep) => ({ start: sleep.start_ms, end: sleep.end_ms })),
    candidate.startMs - 24 * HOUR,
    candidate.startMs,
  );
  const fatigue = context.fatigue.at(candidate.startMs);
  let stats = confidenceStats(candidate, context.confidenceFine, context.confidenceStepMs);
  if (stats.coverageMs < context.confidenceMinCoverageMs) {
    stats = confidenceStats(candidate, context.confidenceHourly, HOUR);
  }
  const hasConfidence = stats.coverageMs >= context.confidenceMinCoverageMs ? 1 : 0;
  return {
    values: {
      durationHours: clamp((candidate.endMs - candidate.startMs) / HOUR, 0, 14),
      hourSin: Math.sin(angle),
      hourCos: Math.cos(angle),
      phoneLast: lastDeviceIsPhone ? 1 : 0,
      deskLast: lastDeviceIsPhone ? 0 : 1,
      nextPhone: nextDeviceIsPhone ? 1 : 0,
      prevSleep24h: clamp(previousSleep, 0, 16),
      activeBeforeHours: clamp(candidate.activeBeforeMs / HOUR, 0, 8),
      fatigueAcute: clamp(fatigue.acute, -6, 10),
      fatigueChronic: clamp(fatigue.chronic, -6, 10),
      confMean: hasConfidence ? clamp(stats.mean / 100, 0, 1) : 0,
      confMax: hasConfidence ? clamp(stats.max / 100, 0, 1) : 0,
      hasConf: hasConfidence,
    },
    lastApp: normalizeAppName(candidate.lastEvent.app),
    availability: {
      phone:
        hasNeighbour(context.phoneTimes, candidate.startMs, context.phonePresenceMs) ||
        hasNeighbour(context.phoneTimes, candidate.endMs, context.phonePresenceMs),
      confidence: hasConfidence === 1,
    },
  };
}

export function kindOf(candidate: Candidate): "night" | "nap" {
  return (candidate.endMs - candidate.startMs) / HOUR >= 1.5 ? "night" : "nap";
}
