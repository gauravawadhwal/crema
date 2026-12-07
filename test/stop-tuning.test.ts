import { describe, expect, it } from "vitest";
import {
  STOP_LOOKAHEAD_DEFAULT,
  STOP_LOOKAHEAD_MAX,
  STOP_LOOKAHEAD_MIN,
  STOP_TUNING_MIN_SHOTS,
  DEFAULT_STOP_TUNING,
  applyProfileStopTuning,
  autoApplyProfileStopTuning,
  clampWeightFlowMultiplier,
  fitStopModel,
  isValidWeightFlowMultiplier,
  measureStopShot,
  mergeStopTuningRecord,
  normalizeStopTuningConfig,
  planManualStopApply,
  planProfileStopApply,
  planStopUndo,
  suggestProfileStopTuning,
  summarizeStopTuning,
  undoStopTuningChange,
  validateWeightFlowMultiplier,
  type StopShotInput,
  type StopShotPoint,
  type StopTuningConfig,
  type StopTuningHostApi,
} from "../server/control/index.js";

/**
 * Build a synthetic weight-stopped shot trace with a controlled gravimetric flow
 * at stop, active multiplier at stop, and post-stop drip tail.
 */
function syntheticShot(opts: {
  id: string;
  profileTitle?: string;
  targetYieldG?: number;
  flowAtStopGs: number;
  dripG: number;
  activeMultiplier?: number;
  stopReason?: string | null;
  minutesAgo?: number;
  useSubstate?: boolean;
  includeWeightFlow?: boolean;
  tailInPoints?: boolean;
}): StopShotInput {
  const target = opts.targetYieldG ?? 36;
  const activeM = opts.activeMultiplier ?? 1.0;
  const weightAtStop = Math.max(2, target - opts.flowAtStopGs * activeM);
  const landed = weightAtStop + opts.dripG;
  const useSub = opts.useSubstate ?? true;
  const includeWf = opts.includeWeightFlow ?? true;
  const tailInPoints = opts.tailInPoints ?? true;

  const points: StopShotPoint[] = [];
  // 20 s of pouring ramping smoothly up to weightAtStop at flowAtStopGs over the final 4 s.
  const stopT = 24;
  for (let i = 0; i <= 48; i++) {
    const t = +(i * 0.5).toFixed(2);
    let w = 0;
    let wf = 0;
    if (t >= stopT - 4) {
      w = Math.max(0.5, weightAtStop - (stopT - t) * opts.flowAtStopGs);
      wf = opts.flowAtStopGs;
    } else if (t > 6) {
      const startW = Math.max(0.5, weightAtStop - 4 * opts.flowAtStopGs);
      w = startW * ((t - 6) / (stopT - 10));
      wf = startW / (stopT - 10);
    }
    points.push({
      t,
      p: t < 6 ? 2.5 : 8.5,
      f: t < 6 ? 2.0 : Math.max(1.0, opts.flowAtStopGs),
      w: +w.toFixed(2),
      ...(useSub ? { substate: t < 6 ? "preinfusion" : "pouring" } : {}),
      ...(includeWf ? { weightFlow: +wf.toFixed(2) } : {}),
    });
  }

  if (tailInPoints) {
    // 2 s post-stop drip tail after pump stops.
    const steps = 4;
    for (let k = 1; k <= steps; k++) {
      const frac = 1 - Math.pow(0.45, k);
      const w = k === steps ? landed : weightAtStop + opts.dripG * frac;
      points.push({
        t: +(stopT + k * 0.5).toFixed(2),
        p: 0.1,
        f: 0,
        w: +w.toFixed(2),
        ...(useSub ? { substate: "ending" } : {}),
        ...(includeWf ? { weightFlow: +(opts.dripG * 0.25 / k).toFixed(2) } : {}),
      });
    }
  }

  const ts = new Date(Date.now() - (opts.minutesAgo ?? 10) * 60_000).toISOString();
  return {
    id: opts.id,
    timestamp: ts,
    profileTitle: opts.profileTitle ?? "Adaptive v2",
    stopReason: opts.stopReason === undefined ? "targetWeight" : opts.stopReason,
    targetYieldG: target,
    yieldG: +landed.toFixed(2),
    points,
  };
}

/** In-memory mocked Decaid implementing GET/POST /api/v1/settings and KV crema/stopTuning. */
function makeMockDecaid(initial: { weightFlowMultiplier?: number; config?: StopTuningConfig; shotRunning?: boolean } = {}) {
  let decaidMultiplier = initial.weightFlowMultiplier ?? STOP_LOOKAHEAD_DEFAULT;
  let config: StopTuningConfig = initial.config
    ? JSON.parse(JSON.stringify(initial.config))
    : { ...DEFAULT_STOP_TUNING, profiles: {} };
  let shotRunning = initial.shotRunning ?? false;
  const writes: Array<{ weightFlowMultiplier: number }> = [];
  const configWrites: StopTuningConfig[] = [];

  const host: StopTuningHostApi = {
    async getDecaidSettings() {
      return { weightFlowMultiplier: decaidMultiplier };
    },
    async setDecaidSettings(patch) {
      if (typeof patch.weightFlowMultiplier !== "number" || !Number.isFinite(patch.weightFlowMultiplier)
        || patch.weightFlowMultiplier < STOP_LOOKAHEAD_MIN || patch.weightFlowMultiplier > STOP_LOOKAHEAD_MAX) {
        throw new Error(`Decaid rejected invalid weightFlowMultiplier: ${patch.weightFlowMultiplier}`);
      }
      decaidMultiplier = patch.weightFlowMultiplier;
      writes.push({ weightFlowMultiplier: patch.weightFlowMultiplier });
      return { weightFlowMultiplier: decaidMultiplier };
    },
    async getConfig() {
      return JSON.parse(JSON.stringify(config));
    },
    async setConfig(updater) {
      config = updater(JSON.parse(JSON.stringify(config)));
      configWrites.push(JSON.parse(JSON.stringify(config)));
      return JSON.parse(JSON.stringify(config));
    },
    isShotRunning: () => shotRunning,
    now: () => "2026-12-07T08:00:00.000Z",
  };

  return {
    host,
    writes,
    configWrites,
    get multiplier() { return decaidMultiplier; },
    set multiplier(v: number) { decaidMultiplier = v; },
    get config() { return config; },
    set shotRunning(v: boolean) { shotRunning = v; },
  };
}

describe("bounds validation and config normalization", () => {
  it("validates only finite numbers inside Decaid safe bounds", () => {
    expect(isValidWeightFlowMultiplier(0)).toBe(true);
    expect(isValidWeightFlowMultiplier(1.0)).toBe(true);
    expect(isValidWeightFlowMultiplier(3.0)).toBe(true);
    expect(isValidWeightFlowMultiplier(-0.01)).toBe(false);
    expect(isValidWeightFlowMultiplier(3.01)).toBe(false);
    expect(isValidWeightFlowMultiplier(Number.NaN)).toBe(false);
    expect(isValidWeightFlowMultiplier(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isValidWeightFlowMultiplier("1.0")).toBe(false);
    expect(isValidWeightFlowMultiplier(null)).toBe(false);

    expect(validateWeightFlowMultiplier(1.25)).toEqual({ ok: true, value: 1.25 });
    expect(validateWeightFlowMultiplier(-0.5).ok).toBe(false);
    expect(validateWeightFlowMultiplier(4.5).ok).toBe(false);
    expect(validateWeightFlowMultiplier(undefined).ok).toBe(false);
  });

  it("clamps and snaps model values to 0.05 s steps inside [0, 3.0]", () => {
    expect(clampWeightFlowMultiplier(-1)).toBe(0);
    expect(clampWeightFlowMultiplier(9.4)).toBe(3);
    expect(clampWeightFlowMultiplier(1.23)).toBe(1.25);
    expect(clampWeightFlowMultiplier(Number.NaN)).toBe(STOP_LOOKAHEAD_DEFAULT);
  });

  it("defaults autoApply strictly to OFF and drops out-of-bounds KV entries", () => {
    expect(normalizeStopTuningConfig(null)).toEqual({ autoApply: false, profiles: {}, baselineMultiplier: null });
    expect(normalizeStopTuningConfig({ autoApply: "yes" }).autoApply).toBe(false);
    const cleaned = normalizeStopTuningConfig({
      autoApply: true,
      profiles: {
        "Adaptive v2": { multiplier: 1.35, updatedAt: "2026-12-01T00:00:00Z" },
        "Bad negative": { multiplier: -0.4, updatedAt: "2026-12-01T00:00:00Z" },
        "Bad huge": { multiplier: 8.5, updatedAt: "2026-12-01T00:00:00Z" },
        "Bad NaN": { multiplier: Number.NaN, updatedAt: "2026-12-01T00:00:00Z" },
      },
    });
    expect(cleaned.autoApply).toBe(true);
    expect(Object.keys(cleaned.profiles)).toEqual(["Adaptive v2"]);
  });

  it("merges shared KV records without clobbering unrelated profiles", () => {
    const first = mergeStopTuningRecord(
      { autoApply: false, profiles: { "Londonium": { multiplier: 0.9, updatedAt: "t0" } } },
      { setProfile: { profileTitle: "Adaptive v2", loadedProfileTitle: "Adaptive v2", multiplier: 1.4, previousMultiplier: 1.0, now: "t1" } },
    );
    expect(first.autoApply).toBe(false);
    expect(first.profiles["Londonium"]?.multiplier).toBe(0.9);
    expect(first.profiles["Adaptive v2"]).toEqual({ multiplier: 1.4, updatedAt: "t1", previousMultiplier: 1.0 });

    const removed = mergeStopTuningRecord(first, { removeProfile: "Londonium" });
    expect(removed.profiles["Londonium"]).toBeUndefined();
    expect(removed.profiles["Adaptive v2"]?.multiplier).toBe(1.4);
  });
});

describe("measureStopShot", () => {
  it("measures post-stop drip and flow using substate transition and weightFlow", () => {
    const shot = syntheticShot({ id: "s1", targetYieldG: 40, flowAtStopGs: 2.4, dripG: 3.6, activeMultiplier: 1.0 });
    const m = measureStopShot(shot);
    expect(m).not.toBeNull();
    expect(m!.dripG).toBeCloseTo(3.6, 1);
    expect(m!.flowAtStopGs).toBeCloseTo(2.4, 1);
    expect(m!.overshootG).toBeCloseTo(1.2, 1);
    expect(m!.idealMultiplier).toBe(1.5);
  });

  it("falls back to pump shutoff and dw/dt when substate and weightFlow are absent", () => {
    const shot = syntheticShot({
      id: "s2", targetYieldG: 36, flowAtStopGs: 2.0, dripG: 2.8,
      useSubstate: false, includeWeightFlow: false,
    });
    const m = measureStopShot(shot);
    expect(m).not.toBeNull();
    expect(m!.dripG).toBeCloseTo(2.8, 1);
    expect(m!.flowAtStopGs).toBeCloseTo(2.0, 1);
    expect(m!.idealMultiplier).toBe(1.4);
  });

  it("uses settled actualYield when points ended right at stop without a tail", () => {
    const shot = syntheticShot({
      id: "s3", targetYieldG: 36, flowAtStopGs: 2.0, dripG: 2.6,
      tailInPoints: false,
    });
    const m = measureStopShot(shot);
    expect(m).not.toBeNull();
    expect(m!.dripG).toBeCloseTo(2.6, 1);
  });

  it("excludes shots that did not stop at target weight or lack post-stop observation", () => {
    expect(measureStopShot(syntheticShot({ id: "u1", flowAtStopGs: 2, dripG: 2, stopReason: "apiStop" }))).toBeNull();
    expect(measureStopShot(syntheticShot({ id: "u2", flowAtStopGs: 2, dripG: 2, stopReason: "machineEnded" }))).toBeNull();
    expect(measureStopShot(syntheticShot({ id: "u3", flowAtStopGs: 2, dripG: 2, stopReason: "targetVolume" }))).toBeNull();
    expect(measureStopShot(syntheticShot({ id: "u4", flowAtStopGs: 2, dripG: 2, stopReason: null }))).toBeNull();
    expect(measureStopShot(syntheticShot({ id: "u5", flowAtStopGs: 2, dripG: 2, targetYieldG: 0 }))).toBeNull();
    // No tail in points and yieldG equals last point -> unobservable post-stop drip
    const noPostStop = syntheticShot({ id: "u6", flowAtStopGs: 2, dripG: 0, tailInPoints: false });
    expect(measureStopShot(noPostStop)).toBeNull();
    // Implausible scale bump (> 15 g drip)
    expect(measureStopShot(syntheticShot({ id: "u7", flowAtStopGs: 2, dripG: 18 }))).toBeNull();
  });
});

describe("fitStopModel with synthetic shots", () => {
  it("fits a flow-aware linear model (drip = fixed + slope * flow) and predicts error reduction", () => {
    // True process: drip = 0.3 + 1.4 * flow, active multiplier = 1.0 (so every shot overshoots by ~1.3-1.9 g).
    const flows = [2.5, 3.0, 3.2, 3.5, 4.0];
    const measurements = flows.map((flow, i) =>
      measureStopShot(syntheticShot({
        id: `turbo-${i}`,
        profileTitle: "Extractamundo Dos!",
        targetYieldG: 45,
        flowAtStopGs: flow,
        dripG: +(0.3 + 1.4 * flow).toFixed(2),
        activeMultiplier: 1.0,
        minutesAgo: (5 - i) * 60,
      }))!,
    );
    const fit = fitStopModel(measurements);
    expect(fit).not.toBeNull();
    expect(fit!.fitKind).toBe("flow-line");
    expect(fit!.shotCount).toBe(5);
    expect(fit!.slope).toBeCloseTo(1.4, 1);
    expect(fit!.intercept).toBeCloseTo(0.3, 1);
    expect(fit!.suggestedMultiplier).toBe(1.5);
    expect(fit!.currentMaeG).toBeGreaterThan(1.4);
    expect(fit!.predictedMaeG).toBeLessThan(0.2);
    expect(fit!.predictedImprovementG).toBeGreaterThan(1.3);
  });

  it("uses median-ratio cleanly when shots have narrow flow spread", () => {
    const flows = [1.85, 1.9, 1.95, 1.88];
    const measurements = flows.map((flow, i) =>
      measureStopShot(syntheticShot({
        id: `steady-${i}`,
        targetYieldG: 36,
        flowAtStopGs: flow,
        dripG: +(flow * 0.7).toFixed(2),
        activeMultiplier: 1.0,
      }))!,
    );
    const fit = fitStopModel(measurements);
    expect(fit).not.toBeNull();
    expect(fit!.fitKind).toBe("median-ratio");
    expect(fit!.suggestedMultiplier).toBe(0.7);
    expect(fit!.medianOvershootG).toBeLessThan(-0.4);
    expect(fit!.predictedImprovementG).toBeGreaterThan(0.4);
  });

  it("resists a single outlier shot in the profile window", () => {
    const shots = [
      syntheticShot({ id: "n1", flowAtStopGs: 2.0, dripG: 2.8, activeMultiplier: 1.0 }),
      syntheticShot({ id: "n2", flowAtStopGs: 2.4, dripG: 3.3, activeMultiplier: 1.0 }),
      syntheticShot({ id: "n3", flowAtStopGs: 2.8, dripG: 3.8, activeMultiplier: 1.0 }),
      syntheticShot({ id: "n4", flowAtStopGs: 3.2, dripG: 4.3, activeMultiplier: 1.0 }),
      // One corrupted shot with 9 g drip
      syntheticShot({ id: "outlier", flowAtStopGs: 2.6, dripG: 9.0, activeMultiplier: 1.0 }),
    ];
    const fit = fitStopModel(shots.map((s) => measureStopShot(s)!));
    expect(fit).not.toBeNull();
    // Clean ideal multiplier is ~1.35-1.40 s; outlier must not pull it above 1.60 s.
    expect(fit!.suggestedMultiplier).toBeGreaterThanOrEqual(1.3);
    expect(fit!.suggestedMultiplier).toBeLessThanOrEqual(1.55);
  });
});

describe("suggestion logic with too little data and sufficient data", () => {
  it("says so and suggests nothing when a profile has fewer than 3 valid shots", () => {
    const empty = suggestProfileStopTuning({ profileTitle: "Londonium", shots: [], currentMultiplier: 1.0 });
    expect(empty.status).toBe("insufficient-data");
    expect(empty.suggestedMultiplier).toBeNull();
    expect(empty.evidence).toBeNull();
    expect(empty.shotCount).toBe(0);
    expect(empty.minShots).toBe(STOP_TUNING_MIN_SHOTS);
    expect(empty.message).toMatch(/no weight-stopped shots/i);

    const twoShots = [
      syntheticShot({ id: "l1", profileTitle: "Londonium", flowAtStopGs: 2.0, dripG: 2.8 }),
      syntheticShot({ id: "l2", profileTitle: "Londonium", flowAtStopGs: 2.4, dripG: 3.2 }),
      // Manual stop does not count toward weight-stopped evidence
      syntheticShot({ id: "l3", profileTitle: "Londonium", flowAtStopGs: 2.2, dripG: 3.0, stopReason: "apiStop" }),
    ];
    const sparse = suggestProfileStopTuning({ profileTitle: "Londonium", shots: twoShots, currentMultiplier: 1.0 });
    expect(sparse.status).toBe("insufficient-data");
    expect(sparse.suggestedMultiplier).toBeNull();
    expect(sparse.shotCount).toBe(2);
    expect(sparse.message).toMatch(/only 2 of 3/i);
  });

  it("reports ready with evidence, or on-target when Decaid already matches", () => {
    const shots = [2.0, 2.5, 3.0, 3.5].map((flow, i) =>
      syntheticShot({ id: `a${i}`, profileTitle: "Adaptive v2", flowAtStopGs: flow, dripG: +(0.2 + 1.35 * flow).toFixed(2) }),
    );
    const ready = suggestProfileStopTuning({ profileTitle: "Adaptive v2", shots, currentMultiplier: 1.0 });
    expect(ready.status).toBe("ready");
    expect(ready.suggestedMultiplier).toBe(1.4);
    expect(ready.evidence?.shotCount).toBe(4);
    expect(ready.message).toMatch(/last 4 shots/i);
    expect(ready.message).toMatch(/estimated error/i);

    const onTarget = suggestProfileStopTuning({ profileTitle: "Adaptive v2", shots, currentMultiplier: 1.4 });
    expect(onTarget.status).toBe("on-target");
    expect(onTarget.suggestedMultiplier).toBe(1.4);
  });

  it("orders active profile first in summarizeStopTuning", () => {
    const shots = [
      ...[2.0, 2.5, 3.0].map((f, i) => syntheticShot({ id: `b${i}`, profileTitle: "Blooming Espresso", flowAtStopGs: f, dripG: f * 1.4 })),
      syntheticShot({ id: "a0", profileTitle: "Adaptive v2", flowAtStopGs: 2.0, dripG: 2.4 }),
    ];
    const list = summarizeStopTuning({
      shots,
      config: DEFAULT_STOP_TUNING,
      currentMultiplier: 1.0,
      activeProfileTitle: "Adaptive v2",
    });
    expect(list.map((x) => x.profileTitle)).toEqual(["Adaptive v2", "Blooming Espresso"]);
    expect(list[0]!.status).toBe("insufficient-data");
    expect(list[0]!.suggestedMultiplier).toBeNull();
    expect(list[1]!.status).toBe("ready");
  });
});

describe("safety planners", () => {
  it("blocks manual apply, auto-apply, and undo while a shot is running", () => {
    expect(planManualStopApply({ value: 1.3, currentMultiplier: 1.0, shotRunning: true })).toMatchObject({ action: "block", reason: "shot-running" });
    expect(planProfileStopApply({
      profileTitle: "Adaptive v2",
      config: { autoApply: true, profiles: { "Adaptive v2": { multiplier: 1.3, updatedAt: "t" } } },
      currentMultiplier: 1.0,
      shotRunning: true,
    })).toMatchObject({ action: "block", reason: "shot-running" });
    expect(planStopUndo({ previousValue: 1.0, currentMultiplier: 1.3, shotRunning: true })).toMatchObject({ action: "block", reason: "shot-running" });
  });

  it("blocks out-of-bounds values in every planner", () => {
    expect(planManualStopApply({ value: -0.2, currentMultiplier: 1.0, shotRunning: false })).toMatchObject({ action: "block", reason: "out-of-bounds" });
    expect(planManualStopApply({ value: 4.0, currentMultiplier: 1.0, shotRunning: false })).toMatchObject({ action: "block", reason: "out-of-bounds" });
    expect(planProfileStopApply({
      profileTitle: "Adaptive v2",
      config: { autoApply: true, profiles: { "Adaptive v2": { multiplier: 9.0, updatedAt: "t" } } },
      currentMultiplier: 1.0,
      shotRunning: false,
    })).toMatchObject({ action: "block", reason: "out-of-bounds" });
    expect(planStopUndo({ previousValue: -1, currentMultiplier: 1.0, shotRunning: false })).toMatchObject({ action: "block", reason: "out-of-bounds" });
  });
});

describe("apply, auto-apply, deduplication, and undo flows with a mocked Decaid", () => {
  it("writes only on explicit apply, saves previous value, and restores cleanly on undo", async () => {
    const decaid = makeMockDecaid({ weightFlowMultiplier: 1.0 });

    const applied = await applyProfileStopTuning(decaid.host, { profileTitle: "Adaptive v2", loadedProfileTitle: "Adaptive v2", multiplier: 1.45 });
    expect(applied.status).toBe("applied");
    if (applied.status !== "applied") return;
    expect(applied.wroteDecaid).toBe(true);
    expect(decaid.multiplier).toBe(1.45);
    expect(decaid.writes).toEqual([{ weightFlowMultiplier: 1.45 }]);
    expect(applied.change).toMatchObject({ profileTitle: "Adaptive v2", from: 1.0, to: 1.45, mode: "manual" });
    expect(decaid.config.profiles["Adaptive v2"]?.multiplier).toBe(1.45);
    expect(decaid.config.profiles["Adaptive v2"]?.previousMultiplier).toBe(1.0);

    // Re-applying the same value deduplicates the Decaid write.
    const dup = await applyProfileStopTuning(decaid.host, { profileTitle: "Adaptive v2", loadedProfileTitle: "Adaptive v2", multiplier: 1.45 });
    expect(dup.status).toBe("applied");
    if (dup.status === "applied") expect(dup.wroteDecaid).toBe(false);
    expect(decaid.writes).toHaveLength(1);

    // One-tap Undo restores Decaid to 1.0 and clears the newly saved profile entry.
    const undone = await undoStopTuningChange(decaid.host, applied.change!, { restoreProfile: true });
    expect(undone.status).toBe("undone");
    expect(decaid.multiplier).toBe(1.0);
    expect(decaid.writes).toEqual([{ weightFlowMultiplier: 1.45 }, { weightFlowMultiplier: 1.0 }]);
    expect(decaid.config.profiles["Adaptive v2"]).toBeUndefined();
  });

  it("restores the prior saved profile multiplier on undo when updating an existing profile setting", async () => {
    const decaid = makeMockDecaid({
      weightFlowMultiplier: 1.2,
      config: { autoApply: false, profiles: { "Adaptive v2": { multiplier: 1.2, updatedAt: "t0" } } },
    });
    const applied = await applyProfileStopTuning(decaid.host, { profileTitle: "Adaptive v2", loadedProfileTitle: "Adaptive v2", multiplier: 1.5 });
    expect(applied.status).toBe("applied");
    if (applied.status !== "applied" || !applied.change) return;

    await undoStopTuningChange(decaid.host, applied.change, { restoreProfile: true });
    expect(decaid.multiplier).toBe(1.2);
    expect(decaid.config.profiles["Adaptive v2"]?.multiplier).toBe(1.2);
  });

  it("never writes to Decaid when a shot is running or value is out of bounds", async () => {
    const decaid = makeMockDecaid({ weightFlowMultiplier: 1.0, shotRunning: true });
    const midShot = await applyProfileStopTuning(decaid.host, { profileTitle: "Adaptive v2", loadedProfileTitle: "Adaptive v2", multiplier: 1.4 });
    expect(midShot).toMatchObject({ status: "blocked", reason: "shot-running" });
    expect(decaid.writes).toHaveLength(0);

    decaid.shotRunning = false;
    const tooHigh = await applyProfileStopTuning(decaid.host, { profileTitle: "Adaptive v2", loadedProfileTitle: "Adaptive v2", multiplier: 5.0 });
    expect(tooHigh).toMatchObject({ status: "blocked", reason: "out-of-bounds" });
    const negative = await applyProfileStopTuning(decaid.host, { profileTitle: "Adaptive v2", loadedProfileTitle: "Adaptive v2", multiplier: -0.1 });
    expect(negative).toMatchObject({ status: "blocked", reason: "out-of-bounds" });
    expect(decaid.writes).toHaveLength(0);
    expect(decaid.multiplier).toBe(1.0);
  });

  it("manual apply for a profile that is not loaded saves it without writing Decaid or capturing a baseline", async () => {
    const decaid = makeMockDecaid({ weightFlowMultiplier: 1.0 });
    const res = await applyProfileStopTuning(decaid.host, { profileTitle: "Londonium", loadedProfileTitle: "Adaptive v2", multiplier: 0.8 });
    expect(res).toMatchObject({ status: "applied", wroteDecaid: false, change: null });
    expect(decaid.writes).toHaveLength(0);
    expect(decaid.multiplier).toBe(1.0);
    expect(decaid.config.profiles["Londonium"]?.multiplier).toBe(0.8);
    expect(decaid.config.baselineMultiplier).toBeNull();
    const none = await applyProfileStopTuning(decaid.host, { profileTitle: "Londonium", multiplier: 0.9 });
    expect(none).toMatchObject({ status: "applied", wroteDecaid: false });
    expect(decaid.writes).toHaveLength(0);
  });

  it("captures the baseline once before the first write and restores it for profiles with no saved value", async () => {
    const decaid = makeMockDecaid({ weightFlowMultiplier: 1.2 });
    await decaid.host.setConfig((fresh) => mergeStopTuningRecord(fresh, { autoApply: true }));
    await applyProfileStopTuning(decaid.host, { profileTitle: "A", loadedProfileTitle: "A", multiplier: 1.5 });
    expect(decaid.config.baselineMultiplier).toBe(1.2);
    await applyProfileStopTuning(decaid.host, { profileTitle: "A", loadedProfileTitle: "A", multiplier: 1.7 });
    expect(decaid.config.baselineMultiplier).toBe(1.2);

    const restore = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "B" });
    expect(restore).toMatchObject({ status: "applied", wroteDecaid: true, value: 1.2, change: { from: 1.7, to: 1.2, mode: "auto" } });
    expect(decaid.multiplier).toBe(1.2);

    const again = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "B" });
    expect(again).toMatchObject({ status: "skipped", reason: "unchanged" });

    decaid.shotRunning = true;
    decaid.multiplier = 1.7;
    const blocked = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "B" });
    expect(blocked).toMatchObject({ status: "blocked", reason: "shot-running" });
    expect(decaid.multiplier).toBe(1.7);
  });

  it("never invents a previous value when Decaid's current multiplier is unreadable", async () => {
    const decaid = makeMockDecaid({ weightFlowMultiplier: 1.3, config: { autoApply: true, baselineMultiplier: null, profiles: { A: { multiplier: 1.6, updatedAt: "t" } } } });
    decaid.host.getDecaidSettings = async () => null;
    const manual = await applyProfileStopTuning(decaid.host, { profileTitle: "A", loadedProfileTitle: "A", multiplier: 1.5 });
    expect(manual).toMatchObject({ status: "applied", wroteDecaid: false, change: null });
    expect(decaid.config.profiles["A"]?.multiplier).toBe(1.5);
    const auto = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "A" });
    expect(auto).toEqual({ status: "skipped", reason: "decaid-unreadable" });
    expect(decaid.writes).toHaveLength(0);
    expect(decaid.multiplier).toBe(1.3);
    expect(decaid.config.baselineMultiplier).toBeNull();
  });

  it("flags a loaded-profile apply that Decaid already has as already set", async () => {
    const decaid = makeMockDecaid({ weightFlowMultiplier: 1.4 });
    const res = await applyProfileStopTuning(decaid.host, { profileTitle: "A", loadedProfileTitle: "A", multiplier: 1.4 });
    expect(res).toMatchObject({ status: "applied", wroteDecaid: false, alreadySet: true });
    const other = await applyProfileStopTuning(decaid.host, { profileTitle: "B", loadedProfileTitle: "A", multiplier: 1.4 });
    expect(other).toMatchObject({ wroteDecaid: false, alreadySet: false });
  });

  it("auto-apply captures the baseline before its first write, and writes nothing without one", async () => {
    const decaid = makeMockDecaid({ weightFlowMultiplier: 0.9, config: { autoApply: true, baselineMultiplier: null, profiles: { A: { multiplier: 1.4, updatedAt: "t" } } } });
    const none = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "B" });
    expect(none).toEqual({ status: "skipped", reason: "no-profile-value" });
    expect(decaid.writes).toHaveLength(0);
    const first = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "A" });
    expect(first.status).toBe("applied");
    expect(decaid.config.baselineMultiplier).toBe(0.9);
    expect(decaid.multiplier).toBe(1.4);
  });

  it("auto-apply defaults to OFF, deduplicates when ON, skips mid-shot, and supports undo", async () => {
    const decaid = makeMockDecaid({
      weightFlowMultiplier: 1.0,
      config: {
        autoApply: false, // Default OFF
        baselineMultiplier: null,
        profiles: {
          "Extractamundo Dos!": { multiplier: 1.55, updatedAt: "t0" },
          "Londonium": { multiplier: 0.75, updatedAt: "t0" },
        },
      },
    });

    // 1. Default OFF: loading a profile with a saved multiplier writes nothing.
    const offRes = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "Extractamundo Dos!" });
    expect(offRes).toEqual({ status: "skipped", reason: "disabled" });
    expect(decaid.writes).toHaveLength(0);

    // 2. Opt in to auto-apply.
    await decaid.host.setConfig((fresh) => mergeStopTuningRecord(fresh, { autoApply: true }));

    // 3. Blocked while a shot is running.
    decaid.shotRunning = true;
    const runningRes = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "Extractamundo Dos!" });
    expect(runningRes).toMatchObject({ status: "blocked", reason: "shot-running" });
    expect(decaid.writes).toHaveLength(0);

    // 4. Writes once on profile load when idle.
    decaid.shotRunning = false;
    const load1 = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "Extractamundo Dos!" });
    expect(load1.status).toBe("applied");
    if (load1.status !== "applied") return;
    expect(load1.wroteDecaid).toBe(true);
    expect(load1.change).toMatchObject({ profileTitle: "Extractamundo Dos!", from: 1.0, to: 1.55, mode: "auto" });
    expect(decaid.multiplier).toBe(1.55);
    expect(decaid.writes).toHaveLength(1);

    // 5. Loading the same profile again deduplicates the write.
    const load2 = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "Extractamundo Dos!", lastWritten: 1.55 });
    expect(load2).toEqual({ status: "skipped", reason: "unchanged", value: 1.55 });
    expect(decaid.writes).toHaveLength(1);

    // 6. Loading a profile with no saved setting restores the captured baseline instead of inheriting 1.55.
    expect(decaid.config.baselineMultiplier).toBe(1.0);
    const unsaved = await autoApplyProfileStopTuning(decaid.host, { profileTitle: "Default" });
    expect(unsaved.status).toBe("applied");
    expect(decaid.multiplier).toBe(1.0);
    expect(decaid.writes).toHaveLength(2);
    decaid.multiplier = 1.55;
    decaid.writes.length = 1;

    // 7. One-tap Undo restores the previous multiplier without deleting the profile's saved setting.
    const undone = await undoStopTuningChange(decaid.host, load1.change!, { restoreProfile: false });
    expect(undone.status).toBe("undone");
    expect(decaid.multiplier).toBe(1.0);
    expect(decaid.config.profiles["Extractamundo Dos!"]?.multiplier).toBe(1.55);

    // 8. Undo is also blocked while a shot is running.
    decaid.multiplier = 1.55;
    decaid.shotRunning = true;
    const undoMidShot = await undoStopTuningChange(decaid.host, load1.change!);
    expect(undoMidShot.status).toBe("blocked");
    expect(decaid.multiplier).toBe(1.55);
  });
});
