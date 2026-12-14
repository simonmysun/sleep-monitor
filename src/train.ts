import { config } from "./config.ts";
import { allSleep, openDb } from "./db.ts";
import {
  BASE_FEATURE_CANDIDATES,
  CONFIDENCE_FEATURES,
  FATIGUE_FEATURES,
  featuresOf,
  type BaseFeature,
  type FeatureBag,
} from "./detect.ts";
import {
  auc,
  buildVocabulary,
  calibrateIntercept,
  thresholdForPrecision,
  effectiveSampleSize,
  featureNames,
  fitLogistic,
  recencyWeights,
  saveModel,
  standardize,
  vectorize,
  type Weights,
} from "./model.ts";
import { candidatesInRange, confidenceSamples, phoneEventTimes } from "./pipeline.ts";
import { computeFatigueSeries } from "./fatigue.ts";
import { DAY, localDay, overlapMs, parseLocalDate } from "./util.ts";
import type { Candidate, SleepRow } from "./types.ts";

const BASE_FEATURE_COUNT = featureNames([]).length;

interface Sample {
  startMs: number;
  bag: FeatureBag;
  label: number;
}

function confirmedRows(rows: SleepRow[]): SleepRow[] {
  return rows.filter((row) => row.state === "confirmed");
}

function overlapFraction(candidate: Candidate, sleep: SleepRow): number {
  const duration = candidate.endMs - candidate.startMs;
  if (duration <= 0) return 0;
  return overlapMs(candidate.startMs, candidate.endMs, sleep.start_ms, sleep.end_ms) / duration;
}

export function buildDataset(
  db: ReturnType<typeof openDb>,
  options: { since?: number; until?: number } = {},
): {
  samples: Sample[];
  stats: Record<string, number>;
  window: { from: number; to: number };
  confidencePoints: number;
} {
  const rows = allSleep(db);
  const confirmed = confirmedRows(rows);
  if (confirmed.length === 0) throw new Error("no confirmed sleep records; ingest a calendar first");
  const ignored = rows.filter((row) => row.state === "ignored");
  const labeledDays = new Set(confirmed.map((row) => localDay(row.start_ms, config.timeZone)));
  const firstEvent = (db.prepare("SELECT MIN(start_ms) AS value FROM event").get() as {
    value: number | null;
  }).value;
  const since =
    options.since ??
    Math.max(Math.min(...confirmed.map((row) => row.start_ms)), firstEvent ?? 0);
  const until = options.until ?? Math.max(...confirmed.map((row) => row.end_ms));
  const samples: Sample[] = [];
  const stats: Record<string, number> = { candidates: 0, positive: 0, negative: 0, unlabeled: 0 };
  const phoneDevices = new Set(
    (db.prepare("SELECT DISTINCT device FROM event WHERE type = 'os.lockscreen.unlocks'").all() as {
      device: string;
    }[]).map((row) => row.device),
  );
  const fatigue = computeFatigueSeries(
    confirmed.map((row) => ({ start: row.start_ms, end: row.end_ms })),
    since,
    until,
  );
  const phoneTimes = phoneEventTimes(db, since - config.phonePresenceHours * 3_600_000, until + config.phonePresenceHours * 3_600_000, phoneDevices);
  const confidenceFine = confidenceSamples(db, since - DAY, until);
  const confidenceHourly = confidenceSamples(db, since - DAY, until, "sleep_confidence_hourly");
  const step = 7 * DAY;
  for (let start = since; start < until; start += step) {
    const end = Math.min(start + step + DAY, until);
    const candidates = candidatesInRange(db, start, end);
    for (const candidate of candidates) {
      stats.candidates += 1;
      let bestConfirmed = 0;
      for (const row of confirmed) {
        bestConfirmed = Math.max(bestConfirmed, overlapFraction(candidate, row));
      }
      let bestIgnored = 0;
      for (const row of ignored) {
        bestIgnored = Math.max(bestIgnored, overlapFraction(candidate, row));
      }
      let label: number;
      if (bestConfirmed >= 0.5) label = 1;
      else if (bestIgnored >= 0.5) label = 0;
      else if (labeledDays.has(localDay(candidate.startMs, config.timeZone))) label = 0;
      else {
        stats.unlabeled += 1;
        continue;
      }
      const bag = featuresOf(candidate, {
        phoneDevices,
        confirmedSleep: confirmed,
        fatigue,
        confidenceFine,
        confidenceHourly,
        confidenceMinCoverageMs: config.confidenceMinCoverageMin * 60_000,
        confidenceStepMs: config.confidenceStepMs,
        phoneTimes,
        phonePresenceMs: config.phonePresenceHours * 3_600_000,
        timeZone: config.timeZone,
      });
      samples.push({ startMs: candidate.startMs, bag, label });
      stats.positive += label;
      stats.negative += 1 - label;
    }
  }
  samples.sort((a, b) => a.startMs - b.startMs);
  return {
    samples,
    stats,
    window: { from: since, to: until },
    confidencePoints: confidenceFine.length + confidenceHourly.length,
  };
}

function evaluate(scores: number[], labels: number[], threshold: number) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (let i = 0; i < scores.length; i += 1) {
    const predicted = scores[i] >= threshold;
    if (predicted && labels[i] === 1) tp += 1;
    else if (predicted && labels[i] === 0) fp += 1;
    else if (!predicted && labels[i] === 1) fn += 1;
  }
  return {
    precision: tp / Math.max(1, tp + fp),
    recall: tp / Math.max(1, tp + fn),
    flagged: tp + fp,
  };
}

export function train(): Weights {
  const db = openDb(config.dbPath);
  const now = Date.now();
  const since =
    process.env.TRAIN_SINCE !== undefined && process.env.TRAIN_SINCE !== ""
      ? parseLocalDate(process.env.TRAIN_SINCE, config.timeZone)
      : config.trainWindowDays > 0
        ? now - config.trainWindowDays * DAY
        : undefined;
  const until =
    process.env.TRAIN_UNTIL !== undefined && process.env.TRAIN_UNTIL !== ""
      ? parseLocalDate(process.env.TRAIN_UNTIL, config.timeZone)
      : undefined;
  const { samples, stats, window, confidencePoints } = buildDataset(db, { since, until });
  if (samples.length === 0) throw new Error("no training samples");

  const vocabulary = buildVocabulary(samples.map((sample) => sample.bag.lastApp), {
    maxSize: config.trainVocabularySize,
    minCount: config.trainVocabularyMinCount,
  });
  const withConfidence = samples.filter((sample) => (sample.bag.values.hasConf ?? 0) > 0).length;
  const useConfidence = withConfidence >= config.confidenceMinSamples;
  const baseFeatures: BaseFeature[] = BASE_FEATURE_CANDIDATES.filter((name) => {
    if (!config.featuresFatigue && FATIGUE_FEATURES.includes(name)) return false;
    if (!useConfidence && CONFIDENCE_FEATURES.includes(name)) return false;
    return true;
  });
  const names = featureNames(vocabulary, baseFeatures);
  const rows = samples.map((sample) =>
    vectorize({ vocabulary, features: names, mean: names.map(() => 0) }, sample.bag),
  );
  const labels = samples.map((sample) => sample.label);
  const times = samples.map((sample) => sample.startMs);
  const weights = recencyWeights(times, config.trainHalfLifeDays, now);
  const split = Math.floor(samples.length * 0.7);

  const trainRows = rows.slice(0, split);
  const trainLabels = labels.slice(0, split);
  const trainWeights = weights.slice(0, split);
  const { mean, std, normalized } = standardize(trainRows, trainWeights);
  const fitted = fitLogistic(normalized, trainLabels, { weights: trainWeights });
  fitted.b = calibrateIntercept(normalized, trainLabels, fitted.w, fitted.b, trainWeights);

  const testScores: number[] = [];
  for (const row of rows.slice(split)) {
    let z = fitted.b;
    for (let j = 0; j < row.length; j += 1) {
      z += fitted.w[j] * ((row[j] - mean[j]) / (std[j] || 1));
    }
    testScores.push(1 / (1 + Math.exp(-z)));
  }
  const testLabels = labels.slice(split);
  const metricsAt = evaluate(testScores, testLabels, 0.5);

  const testDurations = samples.slice(split).map((sample) => sample.bag.values.durationHours);
  const holdoutDays = Math.max(
    1,
    (samples[samples.length - 1].startMs - samples[split].startMs) / DAY,
  );
  const pick = (minHours: number, minPrecision: number) => {
    const scores: number[] = [];
    const truth: number[] = [];
    for (let i = 0; i < testScores.length; i += 1) {
      if (testDurations[i] < minHours) continue;
      scores.push(testScores[i]);
      truth.push(testLabels[i]);
    }
    return thresholdForPrecision(scores, truth, minPrecision);
  };
  const askCut = pick(config.askMinHours, config.askPrecision);
  const digestCut = pick(config.digestMinHours, config.digestPrecision);
  const insertCut = pick(0, config.insertPrecision);
  const operating = {
    insert: insertCut.threshold,
    ask: askCut.threshold,
    digest: digestCut.threshold,
  };
  const volume = {
    days: Number(holdoutDays.toFixed(0)),
    perDay: {
      insert: Number((insertCut.flagged / holdoutDays).toFixed(2)),
      ask: Number((askCut.flagged / holdoutDays).toFixed(2)),
      digest: Number((digestCut.flagged / holdoutDays).toFixed(2)),
    },
  };

  const full = standardize(rows, weights);
  const final = fitLogistic(full.normalized, labels, { weights });
  final.b = calibrateIntercept(full.normalized, labels, final.w, final.b, weights);
  const model: Weights = {
    version: 2,
    features: names,
    vocabulary,
    mean: full.mean,
    std: full.std,
    w: final.w,
    b: final.b,
    trainedAt: new Date(now).toISOString(),
    metrics: {
      rows: samples.length,
      positives: labels.reduce((sum, value) => sum + value, 0),
      auc: Number(auc(testScores, testLabels).toFixed(4)),
      precision: Number(metricsAt.precision.toFixed(3)),
      recall: Number(metricsAt.recall.toFixed(3)),
      threshold: 0.5,
      effectiveRows: Number(effectiveSampleSize(weights).toFixed(0)),
      halfLifeDays: config.trainHalfLifeDays,
      operating,
      cuts: { insert: insertCut, ask: askCut, digest: digestCut },
      volume,
      window: {
        from: new Date(window.from).toISOString(),
        to: new Date(window.to).toISOString(),
      },
    },
  };
  saveModel(model);

  console.log("operating points", operating);
  console.log(
    "holdout cuts",
    `ask>=${config.askMinHours}h prec=${askCut.precision} rec=${askCut.recall}`,
    `digest>=${config.digestMinHours}h prec=${digestCut.precision} rec=${digestCut.recall}`,
    `insert prec=${insertCut.precision} rec=${insertCut.recall}`,
  );
  console.log("expected flags per day", volume.perDay, `over ${volume.days} holdout days`);
  console.log("dataset", stats);
  console.log(
    "sleep confidence",
    `${withConfidence}/${samples.length} labeled candidates have coverage`,
    useConfidence ? "-> enabled" : `-> disabled (needs ${config.confidenceMinSamples})`,
    `(source samples: ${confidencePoints})`,
  );
  console.log(
    "holdout",
    `rows=${testLabels.length}`,
    `auc=${model.metrics?.auc}`,
    `precision=${metricsAt.precision.toFixed(3)}`,
    `recall=${metricsAt.recall.toFixed(3)}`,
    `flagged=${metricsAt.flagged}`,
    `effective=${model.metrics?.effectiveRows}`,
    `halfLife=${config.trainHalfLifeDays}d`,
  );
  const appWeights = vocabulary.map((app, index) => {
    const value = final.w[BASE_FEATURE_COUNT + index];
    return `${app}:${value.toFixed(2)}`;
  });
  console.log("app weights", appWeights.join(" "));
  console.log(
    "base weights",
    featureNames(vocabulary)
      .slice(0, BASE_FEATURE_COUNT)
      .map((name, index) => `${name}:${final.w[index].toFixed(2)}`)
      .join(" "),
    "bias",
    final.b.toFixed(2),
  );

  const ranked = testScores.map((score, index) => ({ score, label: testLabels[index] })).sort((a, b) => b.score - a.score);
  console.log("holdout precision at fixed flag rate");
  for (const rate of [0.1, 0.15, 0.2, 0.25, 0.3]) {
    const take = Math.round(ranked.length * rate);
    const tp = ranked.slice(0, take).filter((item) => item.label === 1).length;
    const positives = ranked.filter((item) => item.label === 1).length;
    console.log(
      `  top${(rate * 100).toFixed(0)}%`,
      `flagged=${take}`,
      `prec=${(tp / Math.max(1, take)).toFixed(2)}`,
      `rec=${(tp / Math.max(1, positives)).toFixed(2)}`,
    );
  }

  const tiers = [0, 1, 2];
  console.log("holdout operating points (duration filter × threshold)");
  for (const minHours of tiers) {
    for (const threshold of [0.4, 0.5, 0.6, 0.7]) {
      const scores: number[] = [];
      const truth: number[] = [];
      for (let i = 0; i < testScores.length; i += 1) {
        if (testDurations[i] < minHours) continue;
        scores.push(testScores[i]);
        truth.push(testLabels[i]);
      }
      const result = evaluate(scores, truth, threshold);
      const positives = truth.reduce((sum, value) => sum + value, 0);
      console.log(
        `  dur>=${minHours}h th=${threshold}`,
        `n=${scores.length}`,
        `pos=${positives}`,
        `flagged=${result.flagged}`,
        `prec=${result.precision.toFixed(2)}`,
        `rec=${result.recall.toFixed(2)}`,
      );
    }
  }
  return model;
}

