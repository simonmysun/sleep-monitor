import assert from "node:assert/strict";
import test from "node:test";
import { featuresOf, type FeatureBag } from "../src/detect.ts";
import {
  OTHER_APP,
  buildVocabulary,
  emptyModel,
  featureNames,
  fitLogistic,
  auc,
  recencyWeights,
  scoreBag,
  vectorize,
} from "../src/model.ts";
import type { Candidate } from "../src/types.ts";

function bag(lastApp: string, durationHours: number): FeatureBag {
  return {
    values: {
      durationHours,
      hourSin: 0,
      hourCos: 0,
      phoneLast: 0,
      deskLast: 0,
      nextPhone: 0,
      prevSleep24h: 0,
      activeBeforeHours: 0,
      confMean: 0,
      confMax: 0,
      hasConf: 0,
    },
    lastApp,
    availability: { phone: true, confidence: true },
  };
}

test("vectorize one-hot encodes known apps and falls back to __other__", () => {
  const vocabulary = ["bilibili", "telegram", OTHER_APP];
  const features = featureNames(vocabulary);
  const known = vectorize({ vocabulary, features, mean: features.map(() => 0) }, bag("bilibili", 2));
  assert.deepEqual(known.slice(-3), [1, 0, 0]);
  const unseen = vectorize({ vocabulary, features, mean: features.map(() => 0) }, bag("brand-new-app", 2));
  assert.deepEqual(unseen.slice(-3), [0, 0, 1]);
  assert.equal(known.length, features.length);
});

test("buildVocabulary ranks by frequency and keeps an other bucket", () => {
  const vocabulary = buildVocabulary(
    ["bilibili", "bilibili", "bilibili", "telegram", "telegram", "none", "rare"],
    { maxSize: 5, minCount: 2 },
  );
  assert.deepEqual(vocabulary, ["bilibili", "telegram", OTHER_APP]);
});

test("scoreBag reacts to the last app once the model learned app weights", () => {
  const model = emptyModel();
  model.vocabulary = ["bilibili", OTHER_APP];
  model.features = featureNames(model.vocabulary);
  model.mean = model.features.map(() => 0);
  model.std = model.features.map(() => 1);
  model.w = model.features.map((name) => (name === "app:bilibili" ? 2 : 0));
  assert.ok(scoreBag(model, bag("bilibili", 3)) > scoreBag(model, bag("telegram", 3)));
});

test("featuresOf normalizes the last app name", () => {
  const candidate: Candidate = {
    startMs: 0,
    endMs: 3_600_000,
    lastEvent: {
      device: "phone",
      bucket: "b",
      type: "currentwindow",
      startMs: 0,
      endMs: 0,
      app: "  BiliBili ",
      title: null,
    },
    nextEvent: {
      device: "phone",
      bucket: "b",
      type: "os.lockscreen.unlocks",
      startMs: 0,
      endMs: 0,
      app: null,
      title: null,
    },
    activeBeforeMs: 0,
    key: "0",
  };
  const result = featuresOf(candidate, {
    phoneDevices: new Set(["phone"]),
    confirmedSleep: [],
    confidenceFine: [],
    confidenceHourly: [],
    fatigue: { at: () => ({ acute: 0, chronic: 0 }) },
    phoneTimes: [],
    phonePresenceMs: 12 * 3_600_000,
    confidenceMinCoverageMs: 30 * 60_000,
    confidenceStepMs: 5 * 60_000,
    timeZone: "UTC",
  });
  assert.equal(result.lastApp, "bilibili");
});

test("fitLogistic separates a linearly separable dataset", () => {
  const rows = [
    [0, 0],
    [0, 1],
    [1, 0],
    [0, 0],
    [1, 1],
    [1, 1],
    [1, 2],
    [2, 1],
  ];
  const labels = [0, 0, 0, 0, 1, 1, 1, 1];
  const { w, b } = fitLogistic(rows, labels, { iterations: 5_000, learningRate: 0.5, l2: 0.001 });
  for (let index = 0; index < rows.length; index += 1) {
    const z = w[0] * rows[index][0] + w[1] * rows[index][1] + b;
    assert.equal(z > 0 ? 1 : 0, labels[index]);
  }
});

test("recencyWeights emphasise recent samples", () => {
  const now = 1_000 * 86_400_000;
  const weights = recencyWeights([now, now - 180 * 86_400_000], 180, now);
  assert.equal(weights[0], 1);
  assert.ok(Math.abs(weights[1] - 0.5) < 1e-9);
});

test("auc handles ties as half credit", () => {
  assert.equal(auc([1, 1, 1, 1], [0, 0, 1, 1]), 0.5);
  assert.equal(auc([0.1, 0.2, 0.8, 0.9], [0, 0, 1, 1]), 1);
});
