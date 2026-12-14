export interface RawEvent {
  device: string;
  bucket: string;
  type: string;
  startMs: number;
  endMs: number;
  app: string | null;
  title: string | null;
  value?: number | null;
}

export type SleepKind = "night" | "nap" | "unknown";
export type SleepSource = "calendar" | "confirmed" | "inferred";
export type SleepState = "confirmed" | "pending" | "ignored";

export interface SleepRow {
  id: number;
  start_ms: number;
  end_ms: number;
  kind: SleepKind;
  source: SleepSource;
  state: SleepState;
  uid: string | null;
  key: string;
  score: number | null;
  features: string | null;
  notified_ms: number | null;
  decided_ms: number | null;
  created_ms: number;
}

export interface ActivityInterval {
  startMs: number;
  endMs: number;
  lastEvent: RawEvent;
  firstEvent: RawEvent;
  events: RawEvent[];
}

export interface Candidate {
  startMs: number;
  endMs: number;
  lastEvent: RawEvent;
  nextEvent: RawEvent;
  activeBeforeMs: number;
  key: string;
}
