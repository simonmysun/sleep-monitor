import path from "node:path";

function str(name: string, fallback = ""): string {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function num(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number`);
  return parsed;
}

function bool(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  return /^(1|true|yes|on)$/i.test(value);
}

function list(name: string): string[] {
  return str(name)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

const dataDir = path.resolve(str("DATA_DIR", "data"));

export const config = {
  dataDir,
  dbPath: path.resolve(str("DB_PATH", path.join(dataDir, "sleep.db"))),
  timeZone: str("TIME_ZONE", "UTC"),
  locale: str("LOCALE", "en-GB"),
  sleepMinYear: num("SLEEP_MIN_YEAR", 2000),

  awsyncDirs: list("AW_SYNC_DIRS"),
  awserverDbs: list("AW_SERVER_DBS"),
  exportDirs: list("AW_EXPORT_DIRS"),

  icsSources: list("ICS_SOURCES"),

  ha: {
    url: str("HA_URL"),
    token: str("HA_TOKEN"),
    entities: list("HA_CONFIDENCE_ENTITIES"),
    lookbackDays: num("HA_LOOKBACK_DAYS", 14),
    recorderDb: str("HA_RECORDER_DB"),
    useStatistics: bool("HA_USE_STATISTICS", true),
    statisticsLookbackDays: num("HA_STATISTICS_LOOKBACK_DAYS", 400),
  },
  confidenceStepMs: num("CONFIDENCE_STEP_SECONDS", 300) * 1000,
  phonePresenceHours: num("PHONE_PRESENCE_HOURS", 2),
  confidenceMinSamples: num("CONFIDENCE_MIN_SAMPLES", 60),
  featuresFatigue: bool("FEATURES_FATIGUE", true),
  confidenceMinCoverageMin: num("CONFIDENCE_MIN_COVERAGE_MIN", 30),
  scheduleTickMinutes: num("SCHEDULE_TICK_MINUTES", 30),
  scheduleTrainHours: num("SCHEDULE_TRAIN_HOURS", 168),

  trainWindowDays: num("TRAIN_WINDOW_DAYS", 0),
  trainHalfLifeDays: num("TRAIN_HALF_LIFE_DAYS", 365),
  trainVocabularySize: num("TRAIN_VOCABULARY_SIZE", 20),
  trainVocabularyMinCount: num("TRAIN_VOCABULARY_MIN_COUNT", 5),
  sleepTitlePattern: new RegExp(str("SLEEP_TITLE_PATTERN", "^(slept|sleep|nap|睡)"), "i"),

  mergeGapSec: num("DETECT_MERGE_GAP_SEC", 1800),
  minGapMin: num("DETECT_MIN_GAP_MIN", 45),
  maxEpisodeHours: num("DETECT_MAX_EPISODE_HOURS", 16),
  lookbackDays: num("DETECT_LOOKBACK_DAYS", 21),
  detectSince: str("DETECT_SINCE"),
  detectSinceLastSleep: bool("DETECT_SINCE_LAST_SLEEP", true),
  detectMaxSpanDays: num("DETECT_MAX_SPAN_DAYS", 120),
  notifyMaxAgeDays: num("NOTIFY_MAX_AGE_DAYS", 3),

  askPrecision: num("ASK_PRECISION", 0.85),
  digestPrecision: num("DIGEST_PRECISION", 0.75),
  insertPrecision: num("INSERT_PRECISION", 0.7),
  insertScore: num("DETECT_INSERT_SCORE", 0),
  askScore: num("DETECT_ASK_SCORE", 0),
  askMinHours: num("DETECT_ASK_MIN_HOURS", 2),
  digestScore: num("DETECT_DIGEST_SCORE", 0),
  digestMinHours: num("DETECT_DIGEST_MIN_HOURS", 1),
  napMinMin: num("DETECT_NAP_MIN_MIN", 20),
  napScore: num("DETECT_NAP_SCORE", 0),

  port: num("PORT", 3000),
  host: str("HOST", "localhost"),
  baseUrl: str("BASE_URL", `http://localhost:${num("PORT", 3000)}`),
  secret: str("SECRET", "change-me"),

  smtp: {
    host: str("SMTP_HOST"),
    port: num("SMTP_PORT", 587),
    secure: bool("SMTP_SECURE", num("SMTP_PORT", 587) === 465),
    user: str("SMTP_USER"),
    pass: str("SMTP_PASS"),
    from: str("MAIL_FROM", str("SMTP_USER")),
    to: str("MAIL_TO"),
  },
} as const;

if (config.minGapMin * 60 <= config.mergeGapSec) {
  throw new Error(
    `DETECT_MIN_GAP_MIN (${config.minGapMin} min) must exceed DETECT_MERGE_GAP_SEC (${config.mergeGapSec} s), otherwise every pause is merged and no sleep is ever detected`,
  );
}

export type Config = typeof config;
