export interface FatigueConfig {
  lambdaA: number;
  lambdaB: number;
  kUp: number;
  kDown: number;
  eta: number;
  c: number;
  weightB: number;
}

export const DEFAULT_FATIGUE: FatigueConfig = {
  lambdaA: 0.3,
  lambdaB: 0.04,
  kUp: 1,
  kDown: 2,
  eta: 0.1,
  c: 0,
  weightB: 0.3,
};

const HOUR_MS = 3_600_000;
const ACUTE_LOOKBACK_HOURS = 168;
const CHRONIC_LOOKBACK_DAYS = 14;
const STEP_MS = 30 * 60_000;

interface Segment {
  start: number;
  end: number;
  value: number;
}

export interface FatigueSeries {
  stepMs: number;
  from: number;
  acute: Float64Array;
  chronic: Float64Array;
  at(time: number): { acute: number; chronic: number };
}

function buildSegments(
  sleep: { start: number; end: number }[],
  from: number,
  to: number,
  config: FatigueConfig,
): Segment[] {
  const segments: Segment[] = [];
  let cursor = from;
  for (const interval of sleep) {
    if (interval.end <= from || interval.start >= to) continue;
    const start = Math.max(interval.start, from);
    const end = Math.min(interval.end, to);
    if (start > cursor) segments.push({ start: cursor, end: start, value: config.kUp });
    segments.push({ start, end, value: -config.kDown });
    cursor = Math.max(cursor, end);
  }
  if (cursor < to) segments.push({ start: cursor, end: to, value: config.kUp });
  return segments;
}

function acuteAt(segments: Segment[], time: number, config: FatigueConfig): number {
  const cutoff = time - ACUTE_LOOKBACK_HOURS * HOUR_MS;
  let total = 0;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (segment.end <= cutoff) break;
    if (segment.start >= time) continue;
    const end = Math.min(segment.end, time);
    if (end <= cutoff) continue;
    const dtEnd = (time - end) / HOUR_MS;
    const dtStart = (time - Math.max(segment.start, cutoff)) / HOUR_MS;
    total +=
      (segment.value / config.lambdaA) *
      (Math.exp(-config.lambdaA * dtEnd) - Math.exp(-config.lambdaA * dtStart));
  }
  return total;
}

export function computeFatigueSeries(
  sleep: { start: number; end: number }[],
  from: number,
  to: number,
  config: FatigueConfig = DEFAULT_FATIGUE,
  stepMs = STEP_MS,
): FatigueSeries {
  const ordered = [...sleep].sort((a, b) => a.start - b.start);
  const warmup = from - CHRONIC_LOOKBACK_DAYS * 24 * HOUR_MS - ACUTE_LOOKBACK_HOURS * HOUR_MS;
  const merged: { start: number; end: number }[] = [];
  for (const interval of ordered) {
    const previous = merged.at(-1);
    if (previous && interval.start <= previous.end) {
      previous.end = Math.max(previous.end, interval.end);
    } else {
      merged.push({ start: interval.start, end: interval.end });
    }
  }
  const segments = buildSegments(merged, warmup, to, config);
  const steps = Math.max(1, Math.ceil((to - from) / stepMs) + 1);
  const acute = new Float64Array(steps);
  const chronic = new Float64Array(steps);
  const dtHours = stepMs / HOUR_MS;
  const decay = Math.exp(-config.lambdaB * dtHours);
  let chronicValue = 0;
  const startWarm = warmup;
  const warmSteps = Math.ceil((from - startWarm) / stepMs);
  for (let index = 0; index < warmSteps; index += 1) {
    const time = startWarm + index * stepMs;
    const a = acuteAt(segments, time, config);
    chronicValue = chronicValue * decay + ((config.eta * (a + config.c)) / config.lambdaB) * (1 - decay);
  }
  for (let index = 0; index < steps; index += 1) {
    const time = from + index * stepMs;
    const a = acuteAt(segments, time, config);
    chronicValue = chronicValue * decay + ((config.eta * (a + config.c)) / config.lambdaB) * (1 - decay);
    acute[index] = a;
    chronic[index] = chronicValue;
  }
  return {
    stepMs,
    from,
    acute,
    chronic,
    at(time: number) {
      const index = Math.min(
        acute.length - 1,
        Math.max(0, Math.round((time - from) / stepMs)),
      );
      return { acute: acute[index], chronic: chronic[index] };
    },
  };
}
