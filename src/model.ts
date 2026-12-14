import fs from "node:fs";
import { BASE_FEATURE_CANDIDATES, type BaseFeature, type FeatureBag } from "./detect.ts";
import { sigmoid } from "./util.ts";

export interface OperatingPoints {
  insert: number;
  ask: number;
  digest: number;
}

export interface ModelMetrics {
  rows: number;
  positives: number;
  auc: number;
  precision: number;
  recall: number;
  threshold: number;
  effectiveRows: number;
  halfLifeDays: number;
  operating: OperatingPoints;
  cuts?: { insert: PrecisionCut; ask: PrecisionCut; digest: PrecisionCut };
  volume?: { days: number; perDay: { insert: number; ask: number; digest: number } };
  window: { from: string; to: string };
}

export interface Weights {
  version: number;
  features: string[];
  vocabulary: string[];
  mean: number[];
  std: number[];
  w: number[];
  b: number;
  trainedAt: string;
  metrics: ModelMetrics | null;
}

const WEIGHTS_PATH = new URL("./model/weights.json", import.meta.url);
export const OTHER_APP = "__other__";

export function featureNames(vocabulary: string[], base: readonly BaseFeature[] = BASE_FEATURE_CANDIDATES): string[] {
  return [...base.map((name) => `base:${name}`), ...vocabulary.map((app) => `app:${app}`)];
}

export function loadModel(path: string | URL = WEIGHTS_PATH): Weights {
  const model = JSON.parse(fs.readFileSync(path, "utf8")) as Weights;
  if (model.features.length !== model.w.length) throw new Error("weights.json feature/weight mismatch");
  if (model.features.length !== model.mean.length || model.features.length !== model.std.length) {
    throw new Error("weights.json normalization mismatch");
  }
  return model;
}

export function saveModel(model: Weights, path: string | URL = WEIGHTS_PATH): void {
  fs.writeFileSync(path, `${JSON.stringify(model, null, 2)}\n`);
}

const PHONE_FEATURES = new Set(["phoneLast", "deskLast", "nextPhone"]);
const CONFIDENCE_FEATURES = new Set(["confMean", "confMax"]);

export function vectorize(model: Pick<Weights, "vocabulary" | "features" | "mean">, bag: FeatureBag): number[] {
  const knownApps = new Set(model.vocabulary);
  const lastApp = knownApps.has(bag.lastApp) ? bag.lastApp : OTHER_APP;
  return model.features.map((name, index) => {
    if (name.startsWith("base:")) {
      const feature = name.slice(5);
      const unavailable =
        (PHONE_FEATURES.has(feature) && !bag.availability.phone) ||
        (CONFIDENCE_FEATURES.has(feature) && !bag.availability.confidence);
      const mean = model.mean?.[index];
      if (unavailable && typeof mean === "number") return Math.round(mean * 10_000) / 10_000;
      return bag.values[feature] ?? 0;
    }
    if (name.startsWith("app:")) return name.slice(4) === lastApp ? 1 : 0;
    return 0;
  });
}

export function scoreVector(model: Weights, vector: number[]): number {
  let z = model.b;
  for (let index = 0; index < model.features.length; index += 1) {
    z += model.w[index] * ((vector[index] - model.mean[index]) / (model.std[index] || 1));
  }
  return sigmoid(z);
}

export function scoreBag(model: Weights, bag: FeatureBag): number {
  return scoreVector(model, vectorize(model, bag));
}

export function fitLogistic(
  rows: number[][],
  labels: number[],
  options: { l2?: number; iterations?: number; learningRate?: number; weights?: number[] } = {},
): { w: number[]; b: number } {
  const l2 = options.l2 ?? 0.01;
  const iterations = options.iterations ?? 8000;
  const learningRate = options.learningRate ?? 0.5;
  const count = rows.length;
  if (count === 0) throw new Error("cannot fit on empty dataset");
  const width = rows[0].length;
  const sampleWeights = options.weights ?? new Array(count).fill(1);
  const totalWeight = sampleWeights.reduce((sum, value) => sum + value, 0);
  const w = new Array(width).fill(0);
  let b = 0;
  for (let step = 0; step < iterations; step += 1) {
    const gradient = new Array(width).fill(0);
    let biasGradient = 0;
    for (let i = 0; i < count; i += 1) {
      const row = rows[i];
      const weight = sampleWeights[i] / totalWeight;
      let z = b;
      for (let j = 0; j < width; j += 1) z += w[j] * row[j];
      const error = (sigmoid(z) - labels[i]) * weight;
      for (let j = 0; j < width; j += 1) gradient[j] += error * row[j];
      biasGradient += error;
    }
    for (let j = 0; j < width; j += 1) w[j] -= learningRate * (gradient[j] + l2 * w[j]);
    b -= learningRate * biasGradient;
  }
  return { w, b };
}

export function calibrateIntercept(
  rows: number[][],
  labels: number[],
  w: number[],
  b: number,
  sampleWeights: number[],
  iterations = 60,
): number {
  const total = sampleWeights.reduce((sum, value) => sum + value, 0);
  let bias = b;
  for (let step = 0; step < iterations; step += 1) {
    let gradient = 0;
    let hessian = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const weight = sampleWeights[i] / total;
      let z = bias;
      for (let j = 0; j < w.length; j += 1) z += w[j] * rows[i][j];
      const p = sigmoid(z);
      gradient += weight * (p - labels[i]);
      hessian += weight * p * (1 - p);
    }
    if (Math.abs(hessian) < 1e-12) break;
    const delta = gradient / hessian;
    bias -= delta;
    if (Math.abs(delta) < 1e-9) break;
  }
  return bias;
}

export function standardize(
  rows: number[][],
  sampleWeights?: number[],
): { mean: number[]; std: number[]; normalized: number[][] } {
  const width = rows[0].length;
  const weights = sampleWeights ?? new Array(rows.length).fill(1);
  const total = weights.reduce((sum, value) => sum + value, 0);
  const mean = new Array(width).fill(0);
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = 0; j < width; j += 1) mean[j] += (rows[i][j] * weights[i]) / total;
  }
  const std = new Array(width).fill(0);
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = 0; j < width; j += 1) std[j] += (((rows[i][j] - mean[j]) ** 2) * weights[i]) / total;
  }
  for (let j = 0; j < width; j += 1) std[j] = Math.sqrt(std[j]) || 1;
  const normalized = rows.map((row) => row.map((value, j) => (value - mean[j]) / std[j]));
  return { mean, std, normalized };
}

export function auc(scores: number[], labels: number[]): number {
  const positive = scores.filter((_, index) => labels[index] === 1);
  const negative = scores.filter((_, index) => labels[index] === 0);
  if (positive.length === 0 || negative.length === 0) return Number.NaN;
  let wins = 0;
  for (const p of positive) for (const n of negative) {
    if (p > n) wins += 1;
    else if (p === n) wins += 0.5;
  }
  return wins / (positive.length * negative.length);
}

export function buildVocabulary(
  apps: string[],
  options: { maxSize?: number; minCount?: number } = {},
): string[] {
  const maxSize = options.maxSize ?? 30;
  const minCount = options.minCount ?? 5;
  const counts = new Map<string, number>();
  for (const app of apps) counts.set(app, (counts.get(app) ?? 0) + 1);
  const ranked = [...counts.entries()]
    .filter(([app, count]) => app !== "none" && count >= minCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxSize)
    .map(([app]) => app);
  return [...ranked, OTHER_APP];
}

export function recencyWeights(timestamps: number[], halfLifeDays: number, now: number): number[] {
  if (halfLifeDays <= 0) return timestamps.map(() => 1);
  return timestamps.map((time) => {
    const ageDays = Math.max(0, (now - time) / 86_400_000);
    return 0.5 ** (ageDays / halfLifeDays);
  });
}

export function effectiveSampleSize(weights: number[]): number {
  const sum = weights.reduce((total, value) => total + value, 0);
  const squares = weights.reduce((total, value) => total + value * value, 0);
  return squares === 0 ? 0 : (sum * sum) / squares;
}

export interface PrecisionCut {
  threshold: number;
  precision: number;
  recall: number;
  flagged: number;
}

export function thresholdForPrecision(
  scores: number[],
  labels: number[],
  minPrecision: number,
  minFlagged = 10,
): PrecisionCut {
  const items = scores
    .map((score, index) => ({ score, label: labels[index] }))
    .sort((a, b) => b.score - a.score);
  const positives = items.filter((item) => item.label === 1).length;
  const cutAt = (score: number, tp: number, flagged: number): PrecisionCut => ({
    threshold: Number(score.toFixed(4)),
    precision: Number((tp / Math.max(1, flagged)).toFixed(3)),
    recall: Number((tp / Math.max(1, positives)).toFixed(3)),
    flagged,
  });
  let meeting: PrecisionCut | null = null;
  let bestPrecision: PrecisionCut | null = null;
  let tp = 0;
  let fp = 0;
  for (const item of items) {
    if (item.label === 1) tp += 1;
    else fp += 1;
    const flagged = tp + fp;
    if (flagged < minFlagged) continue;
    const precision = tp / flagged;
    if (precision >= minPrecision) {
      meeting = cutAt(item.score, tp, flagged);
    } else if (meeting === null) {
      const candidate = cutAt(item.score, tp, flagged);
      if (bestPrecision === null || candidate.precision > bestPrecision.precision) {
        bestPrecision = candidate;
      }
    }
  }
  return meeting ?? bestPrecision ?? { threshold: 0.5, precision: 0, recall: 0, flagged: 0 };
}

export function thresholdsFor(model: Weights): OperatingPoints {
  return model.metrics?.operating ?? { insert: 0.35, ask: 0.5, digest: 0.45 };
}

export function emptyModel(): Weights {
  const vocabulary = [OTHER_APP];
  const features = featureNames(vocabulary);
  return {
    version: 2,
    features,
    vocabulary,
    mean: features.map(() => 0),
    std: features.map(() => 1),
    w: features.map(() => 0),
    b: 0,
    trainedAt: "",
    metrics: null,
  };
}

export type { BaseFeature };
