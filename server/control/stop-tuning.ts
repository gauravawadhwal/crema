/**
 * Per-profile Stop-At-Weight look-ahead (`weightFlowMultiplier`) measurement,
 * flow-aware fitting, suggestion logic, and safety-gated apply/undo controllers.
 *
 * Decaid stops espresso shots by weight when:
 *   weight + weightFlow * weightFlowMultiplier >= targetYield
 *
 * Everything here is pure (or dependency-injected against an API adapter) with
 * zero Node APIs so it bundles into skin/engine.js and runs identically in tests
 * and in the browser.
 */

import { mergeRecord } from "./record.js";

/** Decaid's default look-ahead in seconds. */
export const STOP_LOOKAHEAD_DEFAULT = 1.0;
/**
 * Safe operational bounds enforced by Crema before writing `weightFlowMultiplier`
 * to Decaid (`POST /api/v1/settings`). Decaid's OpenAPI schema defines it as an
 * unbounded double; negative values stop late and very high values stop shots
 * prematurely, so every write is bounded here.
 */
export const STOP_LOOKAHEAD_MIN = 0.0;
export const STOP_LOOKAHEAD_MAX = 3.0;
export const STOP_LOOKAHEAD_STEP = 0.05;

/** Minimum valid weight-stopped shots required before suggesting a multiplier. */
export const STOP_TUNING_MIN_SHOTS = 3;
/** Maximum recent weight-stopped shots included in one profile's window. */
export const STOP_TUNING_MAX_SHOTS = 8;
/** Minimum flow spread (g/s) needed to fit a flow-dependent line instead of a median ratio. */
export const STOP_TUNING_MIN_FLOW_SPREAD = 0.5;
/** Tolerance (s) below which two multipliers are treated as identical (for write deduplication). */
export const STOP_TUNING_DEDUPE_EPS = 0.005;
/** Difference (s) below which Decaid's current value is already considered on target. */
export const STOP_TUNING_ON_TARGET_EPS = 0.04;

const MIN_FLOW_GS = 0.2;
const MAX_FLOW_GS = 12.0;
const MIN_DRIP_G = -0.5;
const MAX_DRIP_G = 15.0;
const MAX_ABS_OVERSHOOT_G = 15.0;

export interface StopShotPoint {
  t: number;
  p?: number | null;
  f?: number | null;
  w?: number | null;
  substate?: string | null;
  weightFlow?: number | null;
}

export interface StopShotInput {
  id?: string | null;
  timestamp?: string | null;
  profileTitle?: string | null;
  stopReason?: string | null;
  targetYieldG?: number | null;
  yieldG?: number | null;
  points?: StopShotPoint[] | null;
}

export interface StopMeasurement {
  shotId: string;
  timestamp: string;
  profileKey: string;
  profileTitle: string;
  targetYieldG: number;
  weightAtStopG: number;
  landedWeightG: number;
  /** Weight that arrived in the cup after the stop signal (g). */
  dripG: number;
  /** Final landed weight minus target yield (g; positive = overshoot, negative = undershoot). */
  overshootG: number;
  /** Gravimetric cup flow at the stop signal (g/s). */
  flowAtStopGs: number;
  /** Multiplier (s) that would have stopped this shot at target, clamped to safe bounds. */
  idealMultiplier: number;
}

export interface StopModelFit {
  fitKind: "flow-line" | "median-ratio";
  shotCount: number;
  shotIds: string[];
  /** Linear fit `drip ≈ intercept + slope * flow` (for `median-ratio`, intercept is 0). */
  slope: number;
  intercept: number;
  typicalFlowGs: number;
  flowMinGs: number;
  flowMaxGs: number;
  medianDripG: number;
  medianOvershootG: number;
  currentMaeG: number;
  predictedMaeG: number;
  predictedImprovementG: number;
  suggestedMultiplier: number;
}

export interface ProfileStopEntry {
  multiplier: number;
  updatedAt: string;
  previousMultiplier?: number | null;
}

export interface StopTuningConfig {
  /** Opt-in auto-apply on profile load. Defaults strictly to false (OFF). */
  autoApply: boolean;
  /** Saved per-profile `weightFlowMultiplier` values keyed by normalized profile title. */
  profiles: Record<string, ProfileStopEntry>;
  /** Decaid's multiplier before Crema's first write; restored on load for profiles with no saved value. */
  baselineMultiplier: number | null;
}

export const DEFAULT_STOP_TUNING: StopTuningConfig = {
  autoApply: false,
  profiles: {},
  baselineMultiplier: null,
};

export interface ProfileStopSuggestion {
  status: "insufficient-data" | "ready" | "on-target";
  profileKey: string;
  profileTitle: string;
  shotCount: number;
  minShots: number;
  suggestedMultiplier: number | null;
  savedMultiplier: number | null;
  currentMultiplier: number | null;
  evidence: StopModelFit | null;
  message: string;
}

export interface StopChangeRecord {
  profileKey: string | null;
  profileTitle: string | null;
  from: number;
  to: number;
  at: string;
  mode: "manual" | "auto";
  /** Saved per-profile multiplier before this change, for exact manual-apply undo. */
  previousProfileMultiplier?: number | null;
}

export type StopWritePlan =
  | { action: "write"; value: number; previousValue: number | null; profileKey?: string | null; profileTitle?: string | null }
  | { action: "skip"; reason: "disabled" | "no-profile-value" | "unchanged"; value?: number; previousValue?: number | null }
  | { action: "block"; reason: "shot-running" | "out-of-bounds"; message: string };

const roundTo = (n: number, step: number): number => Math.round(n / step) * step;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round1 = (n: number): number => Math.round(n * 10) / 10;

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function mean(values: number[]): number {
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

/** Canonical profile key for stop-at-weight tuning. */
export function profileStopKey(profileTitle: string | null | undefined): string | null {
  const clean = String(profileTitle ?? "").trim();
  return clean ? clean : null;
}

/** True iff `value` is a finite number inside Crema's safe bounds for Decaid's `weightFlowMultiplier`. */
export function isValidWeightFlowMultiplier(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= STOP_LOOKAHEAD_MIN && value <= STOP_LOOKAHEAD_MAX;
}

/** Strict validation before any write to Decaid. Never coerces non-numbers or out-of-range values. */
export function validateWeightFlowMultiplier(
  value: unknown,
): { ok: true; value: number } | { ok: false; reason: string } {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, reason: `Stop look-ahead must be a finite number between ${STOP_LOOKAHEAD_MIN.toFixed(2)} and ${STOP_LOOKAHEAD_MAX.toFixed(2)} s.` };
  }
  if (value < STOP_LOOKAHEAD_MIN || value > STOP_LOOKAHEAD_MAX) {
    return { ok: false, reason: `Stop look-ahead ${value} s is outside the safe range (${STOP_LOOKAHEAD_MIN.toFixed(2)}–${STOP_LOOKAHEAD_MAX.toFixed(2)} s).` };
  }
  return { ok: true, value: round2(value) };
}

/** Clamp and snap a computed model suggestion into Crema's safe range. */
export function clampWeightFlowMultiplier(value: number): number {
  if (!Number.isFinite(value)) return STOP_LOOKAHEAD_DEFAULT;
  const clamped = Math.max(STOP_LOOKAHEAD_MIN, Math.min(STOP_LOOKAHEAD_MAX, value));
  return round2(Math.max(STOP_LOOKAHEAD_MIN, Math.min(STOP_LOOKAHEAD_MAX, roundTo(clamped, STOP_LOOKAHEAD_STEP))));
}

/** Safely normalize a persisted KV `crema/stopTuning` record. Auto-apply always defaults to false. */
export function normalizeStopTuningConfig(raw: unknown): StopTuningConfig {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const autoApply = obj.autoApply === true;
  const profiles: Record<string, ProfileStopEntry> = {};
  const rawProfiles = obj.profiles && typeof obj.profiles === "object" ? (obj.profiles as Record<string, unknown>) : {};
  for (const [k, v] of Object.entries(rawProfiles)) {
    const key = profileStopKey(k);
    if (!key || !v || typeof v !== "object") continue;
    const entry = v as Record<string, unknown>;
    const valid = validateWeightFlowMultiplier(entry.multiplier);
    if (!valid.ok) continue;
    const prevValid = entry.previousMultiplier != null ? validateWeightFlowMultiplier(entry.previousMultiplier) : null;
    profiles[key] = {
      multiplier: valid.value,
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
      ...(prevValid?.ok ? { previousMultiplier: prevValid.value } : {}),
    };
  }
  const baseline = obj.baselineMultiplier != null ? validateWeightFlowMultiplier(obj.baselineMultiplier) : null;
  return { autoApply, profiles, baselineMultiplier: baseline?.ok ? baseline.value : null };
}

/** Shared-KV read-and-merge patch builder for `crema/stopTuning`. */
export function mergeStopTuningRecord(
  fresh: unknown,
  patch: {
    autoApply?: boolean;
    setProfile?: { profileTitle: string; multiplier: number; previousMultiplier?: number | null; now?: string };
    removeProfile?: string;
    captureBaseline?: number | null;
  },
): StopTuningConfig {
  const base = normalizeStopTuningConfig(fresh);
  const profiles = { ...base.profiles };
  if (patch.setProfile) {
    const key = profileStopKey(patch.setProfile.profileTitle);
    const valid = validateWeightFlowMultiplier(patch.setProfile.multiplier);
    if (key && valid.ok) {
      const prev = patch.setProfile.previousMultiplier != null ? validateWeightFlowMultiplier(patch.setProfile.previousMultiplier) : null;
      profiles[key] = {
        multiplier: valid.value,
        updatedAt: patch.setProfile.now ?? new Date().toISOString(),
        ...(prev?.ok ? { previousMultiplier: prev.value } : {}),
      };
    }
  }
  if (patch.removeProfile) {
    const key = profileStopKey(patch.removeProfile);
    if (key) delete profiles[key];
  }
  const merged = normalizeStopTuningConfig(mergeRecord(base as unknown as Record<string, unknown>, {
    ...(patch.autoApply !== undefined ? { autoApply: patch.autoApply } : {}),
    profiles,
  }));
  const capture = patch.captureBaseline != null ? validateWeightFlowMultiplier(patch.captureBaseline) : null;
  return { ...merged, baselineMultiplier: base.baselineMultiplier ?? (capture?.ok ? capture.value : null) };
}

const ACTIVE_SUBSTATES = new Set(["pouring", "preinfusion"]);
const ENDED_SUBSTATES = new Set(["ending", "pouringdone", "stopping", "idle"]);

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Locate the index of the last active pouring sample right before the stop signal,
 * and whether post-stop tail samples exist in `points`.
 */
function findStopSignal(points: StopShotPoint[]): { stopIdx: number; hasTail: boolean } | null {
  if (points.length < 2) return null;

  // 1. Prefer explicit Decaid substate transition from pouring/preinfusion into an ending substate.
  let lastActiveIdx = -1;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    const sub = typeof pt.substate === "string" ? pt.substate.trim().toLowerCase() : "";
    if (ACTIVE_SUBSTATES.has(sub)) {
      if (isFiniteNum(pt.w)) lastActiveIdx = i;
    } else if (lastActiveIdx >= 0 && sub && ENDED_SUBSTATES.has(sub)) {
      return { stopIdx: lastActiveIdx, hasTail: i < points.length };
    }
  }

  // 2. Fallback when substate never transitions: detect pump shutoff (pressure & flow drop near 0
  //    at the tail of the trace after active extraction).
  let hadActivePump = false;
  let lastPumpActiveIdx = -1;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    const p = isFiniteNum(pt.p) ? pt.p : null;
    const f = isFiniteNum(pt.f) ? pt.f : null;
    const active = (p != null && p >= 0.8) || (f != null && f >= 0.35);
    if (active && isFiniteNum(pt.w)) {
      hadActivePump = true;
      lastPumpActiveIdx = i;
    }
  }
  if (hadActivePump && lastPumpActiveIdx >= 0 && lastPumpActiveIdx < points.length - 1) {
    const stopT = points[lastPumpActiveIdx]!.t;
    const tailEndT = points[points.length - 1]!.t;
    if (isFiniteNum(stopT) && isFiniteNum(tailEndT) && tailEndT - stopT >= 0.25) {
      return { stopIdx: lastPumpActiveIdx, hasTail: true };
    }
  }

  // 3. No post-stop tail in points; return the last weighted sample so caller can check `yieldG`.
  for (let i = points.length - 1; i >= 0; i--) {
    if (isFiniteNum(points[i]!.w) && isFiniteNum(points[i]!.t)) {
      return { stopIdx: i, hasTail: false };
    }
  }
  return null;
}

/** Estimate cup weight flow (g/s) over the ~1–1.5 s window leading into `stopIdx`. */
function estimateFlowAtStop(points: StopShotPoint[], stopIdx: number): number | null {
  const stopPt = points[stopIdx];
  if (!stopPt || !isFiniteNum(stopPt.t) || !isFiniteNum(stopPt.w)) return null;
  const stopT = stopPt.t;

  // Prefer recorded gravimetric weightFlow from Decaid's scale snapshots when available.
  const wfSamples: number[] = [];
  for (let i = stopIdx; i >= 0; i--) {
    const pt = points[i]!;
    if (!isFiniteNum(pt.t)) continue;
    if (stopT - pt.t > 1.5) break;
    if (isFiniteNum(pt.weightFlow) && pt.weightFlow > 0) wfSamples.push(pt.weightFlow);
  }
  if (wfSamples.length >= 2) {
    const m = median(wfSamples);
    if (m >= MIN_FLOW_GS && m <= MAX_FLOW_GS) return m;
  }

  // Otherwise derive gravimetric flow from scale weight change over [stopT - 2.0, stopT].
  let bestStart: StopShotPoint | null = null;
  for (let i = stopIdx - 1; i >= 0; i--) {
    const pt = points[i]!;
    if (!isFiniteNum(pt.t) || !isFiniteNum(pt.w)) continue;
    const dt = stopT - pt.t;
    if (dt >= 0.8 && dt <= 2.0) {
      bestStart = pt;
      if (dt >= 1.2) break;
    } else if (dt >= 0.4 && !bestStart) {
      bestStart = pt;
    } else if (dt > 2.0) {
      break;
    }
  }
  if (!bestStart || !isFiniteNum(bestStart.w) || !isFiniteNum(bestStart.t)) return null;
  const dt = stopT - bestStart.t;
  if (dt < 0.4) return null;
  const flow = (stopPt.w - bestStart.w) / dt;
  return Number.isFinite(flow) && flow >= MIN_FLOW_GS && flow <= MAX_FLOW_GS ? flow : null;
}

/**
 * Measure post-stop drip and stop flow for a single shot.
 * Returns null unless the shot stopped at a target weight and has valid,
 * observable post-stop settling data.
 */
export function measureStopShot(shot: StopShotInput | null | undefined): StopMeasurement | null {
  if (!shot || shot.stopReason !== "targetWeight") return null;
  const profileKey = profileStopKey(shot.profileTitle);
  if (!profileKey) return null;
  if (!isFiniteNum(shot.targetYieldG) || shot.targetYieldG <= 0) return null;
  const points = Array.isArray(shot.points) ? shot.points : [];
  if (points.length < 2) return null;

  const stop = findStopSignal(points);
  if (!stop) return null;
  const stopPt = points[stop.stopIdx]!;
  if (!isFiniteNum(stopPt.w) || stopPt.w <= 0) return null;

  let landedWeightG: number | null = null;
  if (stop.hasTail) {
    // Use the settled final scale weight from the post-stop tail.
    let tailW: number | null = null;
    for (let i = points.length - 1; i > stop.stopIdx; i--) {
      if (isFiniteNum(points[i]!.w)) {
        tailW = points[i]!.w!;
        break;
      }
    }
    if (tailW == null) return null;
    landedWeightG = isFiniteNum(shot.yieldG) && shot.yieldG >= tailW && shot.yieldG - tailW <= 3.0 ? shot.yieldG : tailW;
  } else if (isFiniteNum(shot.yieldG) && shot.yieldG > stopPt.w + 0.05) {
    // Recording ended at stop, but final settled actualYield was recorded afterward.
    landedWeightG = shot.yieldG;
  } else {
    // Neither a post-stop tail nor a higher settled yield was recorded; post-stop drip is unobservable.
    return null;
  }

  const flowAtStopGs = estimateFlowAtStop(points, stop.stopIdx);
  if (flowAtStopGs == null) return null;

  const weightAtStopG = stopPt.w;
  const dripG = landedWeightG - weightAtStopG;
  const overshootG = landedWeightG - shot.targetYieldG;
  if (!Number.isFinite(dripG) || dripG < MIN_DRIP_G || dripG > MAX_DRIP_G) return null;
  if (!Number.isFinite(overshootG) || Math.abs(overshootG) > MAX_ABS_OVERSHOOT_G) return null;

  return {
    shotId: String(shot.id ?? ""),
    timestamp: String(shot.timestamp ?? ""),
    profileKey,
    profileTitle: profileKey,
    targetYieldG: round1(shot.targetYieldG),
    weightAtStopG: round2(weightAtStopG),
    landedWeightG: round2(landedWeightG),
    dripG: round2(dripG),
    overshootG: round2(overshootG),
    flowAtStopGs: round2(flowAtStopGs),
    idealMultiplier: clampWeightFlowMultiplier(Math.max(0, dripG) / flowAtStopGs),
  };
}

/**
 * Fit a flow-aware stop-at-weight model (`drip ≈ intercept + slope * flow`, using
 * robust Theil–Sen regression when flow varies enough, otherwise the median ratio
 * `drip / flow`) from measured shots of one profile.
 */
export function fitStopModel(measurements: StopMeasurement[]): StopModelFit | null {
  const recent = measurements.slice(0, STOP_TUNING_MAX_SHOTS);
  if (recent.length < STOP_TUNING_MIN_SHOTS) return null;

  const flows = recent.map((m) => m.flowAtStopGs);
  const drips = recent.map((m) => m.dripG);
  const overshoots = recent.map((m) => m.overshootG);
  const typicalFlowGs = median(flows);
  const flowMinGs = Math.min(...flows);
  const flowMaxGs = Math.max(...flows);
  const flowSpread = flowMaxGs - flowMinGs;

  let fitKind: "flow-line" | "median-ratio" = "median-ratio";
  let slope = 0;
  let intercept = 0;
  let rawMultiplier = median(recent.map((m) => Math.max(0, m.dripG) / m.flowAtStopGs));

  if (flowSpread >= STOP_TUNING_MIN_FLOW_SPREAD) {
    const pairSlopes: number[] = [];
    for (let i = 0; i < recent.length; i++) {
      for (let j = i + 1; j < recent.length; j++) {
        const df = recent[j]!.flowAtStopGs - recent[i]!.flowAtStopGs;
        if (Math.abs(df) >= 0.05) {
          pairSlopes.push((recent[j]!.dripG - recent[i]!.dripG) / df);
        }
      }
    }
    if (pairSlopes.length > 0) {
      const candidateSlope = median(pairSlopes);
      const candidateIntercept = median(recent.map((m) => m.dripG - candidateSlope * m.flowAtStopGs));
      const predictedDrip = candidateIntercept + candidateSlope * typicalFlowGs;
      if (Number.isFinite(candidateSlope) && Number.isFinite(candidateIntercept) && candidateSlope >= 0 && predictedDrip >= 0) {
        fitKind = "flow-line";
        slope = candidateSlope;
        intercept = candidateIntercept;
        rawMultiplier = predictedDrip / typicalFlowGs;
      }
    }
  }

  if (fitKind === "median-ratio") {
    slope = rawMultiplier;
    intercept = 0;
  }

  const suggestedMultiplier = clampWeightFlowMultiplier(rawMultiplier);
  const currentMaeG = mean(overshoots.map((e) => Math.abs(e)));
  const predictedErrors = recent.map((m) => m.dripG - suggestedMultiplier * m.flowAtStopGs);
  const predictedMaeG = mean(predictedErrors.map((e) => Math.abs(e)));
  const predictedImprovementG = Math.max(0, currentMaeG - predictedMaeG);

  return {
    fitKind,
    shotCount: recent.length,
    shotIds: recent.map((m) => m.shotId),
    slope: round2(slope),
    intercept: round2(intercept),
    typicalFlowGs: round2(typicalFlowGs),
    flowMinGs: round2(flowMinGs),
    flowMaxGs: round2(flowMaxGs),
    medianDripG: round2(median(drips)),
    medianOvershootG: round2(median(overshoots)),
    currentMaeG: round2(currentMaeG),
    predictedMaeG: round2(predictedMaeG),
    predictedImprovementG: round2(predictedImprovementG),
    suggestedMultiplier,
  };
}

function sortNewestFirst<T extends { timestamp?: string | null }>(items: T[]): T[] {
  return items.slice().sort((a, b) => {
    const ta = Date.parse(a.timestamp ?? "");
    const tb = Date.parse(b.timestamp ?? "");
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
}

/** Build a per-profile suggestion (or an insufficient-data explanation with no suggestion). */
export function suggestProfileStopTuning(input: {
  profileTitle: string;
  shots: StopShotInput[];
  currentMultiplier?: number | null;
  savedMultiplier?: number | null;
}): ProfileStopSuggestion {
  const key = profileStopKey(input.profileTitle) ?? "";
  const currentMultiplier = isValidWeightFlowMultiplier(input.currentMultiplier) ? round2(input.currentMultiplier) : null;
  const savedMultiplier = isValidWeightFlowMultiplier(input.savedMultiplier) ? round2(input.savedMultiplier) : null;

  const matching = sortNewestFirst(
    input.shots.filter((s) => profileStopKey(s.profileTitle) === key),
  );
  const measured: StopMeasurement[] = [];
  for (const shot of matching) {
    const m = measureStopShot(shot);
    if (m) measured.push(m);
    if (measured.length >= STOP_TUNING_MAX_SHOTS) break;
  }

  const fit = fitStopModel(measured);
  if (!fit) {
    const message = measured.length === 0
      ? `No weight-stopped shots with post-stop settling recorded yet. Need at least ${STOP_TUNING_MIN_SHOTS} shots before suggesting a look-ahead.`
      : `Only ${measured.length} of ${STOP_TUNING_MIN_SHOTS} weight-stopped shots recorded so far — too little data to suggest a look-ahead yet.`;
    return {
      status: "insufficient-data",
      profileKey: key,
      profileTitle: key,
      shotCount: measured.length,
      minShots: STOP_TUNING_MIN_SHOTS,
      suggestedMultiplier: null,
      savedMultiplier,
      currentMultiplier,
      evidence: null,
      message,
    };
  }

  const onTarget = currentMultiplier != null && Math.abs(currentMultiplier - fit.suggestedMultiplier) < STOP_TUNING_ON_TARGET_EPS;
  const sign = fit.medianOvershootG > 0.05 ? "+" : "";
  const overshootText = Math.abs(fit.medianOvershootG) < 0.05
    ? "within 0.1 g of target"
    : `${sign}${fit.medianOvershootG.toFixed(1)} g median ${fit.medianOvershootG >= 0 ? "overshoot" : "undershoot"}`;
  const improvementText = fit.predictedImprovementG >= 0.05
    ? `Estimated error ${fit.currentMaeG.toFixed(1)} g → ${fit.predictedMaeG.toFixed(1)} g (−${fit.predictedImprovementG.toFixed(1)} g).`
    : `Estimated error ${fit.predictedMaeG.toFixed(1)} g.`;
  const message = `Last ${fit.shotCount} shots: ${overshootText} at ${fit.typicalFlowGs.toFixed(1)} g/s (${fit.medianDripG.toFixed(1)} g drip). ${improvementText}`;

  return {
    status: onTarget ? "on-target" : "ready",
    profileKey: key,
    profileTitle: key,
    shotCount: fit.shotCount,
    minShots: STOP_TUNING_MIN_SHOTS,
    suggestedMultiplier: fit.suggestedMultiplier,
    savedMultiplier,
    currentMultiplier,
    evidence: fit,
    message,
  };
}

/** Build the ordered list of per-profile stop-tuning suggestions for Settings. */
export function summarizeStopTuning(input: {
  shots: StopShotInput[];
  config?: StopTuningConfig | null;
  currentMultiplier?: number | null;
  activeProfileTitle?: string | null;
}): ProfileStopSuggestion[] {
  const config = normalizeStopTuningConfig(input.config);
  const activeKey = profileStopKey(input.activeProfileTitle);
  const keys = new Set<string>();
  if (activeKey) keys.add(activeKey);
  for (const s of input.shots) {
    const k = profileStopKey(s.profileTitle);
    if (k) keys.add(k);
  }
  for (const k of Object.keys(config.profiles)) keys.add(k);

  const rank = (s: ProfileStopSuggestion): number => {
    if (activeKey && s.profileKey === activeKey) return 0;
    if (s.status === "ready") return 1;
    if (s.status === "on-target") return 2;
    return 3;
  };

  return [...keys]
    .map((profileTitle) =>
      suggestProfileStopTuning({
        profileTitle,
        shots: input.shots,
        currentMultiplier: input.currentMultiplier,
        savedMultiplier: config.profiles[profileTitle]?.multiplier ?? null,
      }),
    )
    .sort((a, b) => rank(a) - rank(b) || b.shotCount - a.shotCount || a.profileTitle.localeCompare(b.profileTitle));
}

/** Pure safety & deduplication planner for an explicit Apply tap. */
export function planManualStopApply(input: {
  value: unknown;
  currentMultiplier?: number | null;
  shotRunning: boolean;
}): StopWritePlan {
  if (input.shotRunning) {
    return { action: "block", reason: "shot-running", message: "Wait until the shot finishes before changing stop look-ahead." };
  }
  const valid = validateWeightFlowMultiplier(input.value);
  if (!valid.ok) {
    return { action: "block", reason: "out-of-bounds", message: valid.reason };
  }
  const prev = isValidWeightFlowMultiplier(input.currentMultiplier) ? round2(input.currentMultiplier) : null;
  if (prev != null && Math.abs(prev - valid.value) < STOP_TUNING_DEDUPE_EPS) {
    return { action: "skip", reason: "unchanged", value: valid.value, previousValue: prev };
  }
  return { action: "write", value: valid.value, previousValue: prev };
}

/** Pure safety & deduplication planner for opt-in auto-apply on profile load. */
export function planProfileStopApply(input: {
  profileTitle: string | null | undefined;
  config: StopTuningConfig | null | undefined;
  currentMultiplier?: number | null;
  lastWritten?: number | null;
  shotRunning: boolean;
}): StopWritePlan {
  const config = normalizeStopTuningConfig(input.config);
  if (!config.autoApply) return { action: "skip", reason: "disabled" };
  if (input.shotRunning) {
    return { action: "block", reason: "shot-running", message: "Skipped stop look-ahead update while a shot is running." };
  }
  const key = profileStopKey(input.profileTitle);
  if (!key) return { action: "skip", reason: "no-profile-value" };
  // Check raw entry as well in case an unnormalized caller passed an out-of-range value.
  const rawEntry = input.config?.profiles?.[key];
  if (!rawEntry && config.baselineMultiplier == null) return { action: "skip", reason: "no-profile-value" };
  const valid = validateWeightFlowMultiplier(rawEntry ? rawEntry.multiplier : config.baselineMultiplier);
  if (!valid.ok) return { action: "block", reason: "out-of-bounds", message: valid.reason };

  const current = isValidWeightFlowMultiplier(input.currentMultiplier) ? round2(input.currentMultiplier) : null;
  const known = current ?? (isValidWeightFlowMultiplier(input.lastWritten) ? round2(input.lastWritten) : null);
  if (known != null && Math.abs(known - valid.value) < STOP_TUNING_DEDUPE_EPS) {
    return { action: "skip", reason: "unchanged", value: valid.value, previousValue: current };
  }
  return { action: "write", value: valid.value, previousValue: current, profileKey: key, profileTitle: key };
}

/** Pure safety & bounds planner for one-tap Undo. */
export function planStopUndo(input: {
  previousValue: unknown;
  currentMultiplier?: number | null;
  shotRunning: boolean;
}): StopWritePlan {
  if (input.shotRunning) {
    return { action: "block", reason: "shot-running", message: "Wait until the shot finishes before undoing stop look-ahead." };
  }
  const valid = validateWeightFlowMultiplier(input.previousValue);
  if (!valid.ok) {
    return { action: "block", reason: "out-of-bounds", message: valid.reason };
  }
  const current = isValidWeightFlowMultiplier(input.currentMultiplier) ? round2(input.currentMultiplier) : null;
  if (current != null && Math.abs(current - valid.value) < STOP_TUNING_DEDUPE_EPS) {
    return { action: "skip", reason: "unchanged", value: valid.value, previousValue: current };
  }
  return { action: "write", value: valid.value, previousValue: current };
}

export interface StopTuningHostApi {
  getDecaidSettings(): Promise<{ weightFlowMultiplier?: number | null } | null>;
  setDecaidSettings(patch: { weightFlowMultiplier: number }): Promise<unknown>;
  getConfig(): Promise<StopTuningConfig | null>;
  setConfig(
    updater: (fresh: StopTuningConfig) => StopTuningConfig,
  ): Promise<StopTuningConfig>;
  isShotRunning(): boolean;
  now?: () => string;
}

export type StopApplyOutcome =
  | { status: "applied"; wroteDecaid: boolean; alreadySet?: boolean; value: number; change: StopChangeRecord | null; config: StopTuningConfig }
  | { status: "skipped"; reason: string; value?: number }
  | { status: "blocked"; reason: "shot-running" | "out-of-bounds"; message: string };

/**
 * Execute an explicit Apply for a profile: validates bounds, guards against a running shot,
 * reads Decaid's current `weightFlowMultiplier` for Undo, deduplicates the Decaid write,
 * and persists the per-profile setting via read-and-merge KV.
 */
export async function applyProfileStopTuning(
  host: StopTuningHostApi,
  input: { profileTitle: string; multiplier: number; loadedProfileTitle?: string | null },
): Promise<StopApplyOutcome> {
  const key = profileStopKey(input.profileTitle);
  if (!key) return { status: "blocked", reason: "out-of-bounds", message: "Choose a profile before applying stop look-ahead." };
  if (host.isShotRunning()) {
    return { status: "blocked", reason: "shot-running", message: "Wait until the shot finishes before changing stop look-ahead." };
  }
  const valid = validateWeightFlowMultiplier(input.multiplier);
  if (!valid.ok) return { status: "blocked", reason: "out-of-bounds", message: valid.reason };

  const currentSettings = await host.getDecaidSettings();
  const currentMultiplier = isValidWeightFlowMultiplier(currentSettings?.weightFlowMultiplier)
    ? round2(currentSettings!.weightFlowMultiplier!)
    : null;
  const plan = planManualStopApply({
    value: valid.value,
    currentMultiplier,
    shotRunning: host.isShotRunning(),
  });
  if (plan.action === "block") return { status: "blocked", reason: plan.reason, message: plan.message };

  const beforeConfig = normalizeStopTuningConfig(await host.getConfig());
  const previousProfileMultiplier = beforeConfig.profiles[key]?.multiplier ?? null;
  const now = host.now?.() ?? new Date().toISOString();
  let wroteDecaid = false;
  let change: StopChangeRecord | null = null;
  if (plan.action === "write" && plan.previousValue != null && profileStopKey(input.loadedProfileTitle) === key) {
    if (host.isShotRunning()) {
      return { status: "blocked", reason: "shot-running", message: "Wait until the shot finishes before changing stop look-ahead." };
    }
    await host.setDecaidSettings({ weightFlowMultiplier: plan.value });
    wroteDecaid = true;
    const from = plan.previousValue;
    change = {
      profileKey: key,
      profileTitle: key,
      from,
      to: plan.value,
      at: now,
      mode: "manual",
      previousProfileMultiplier,
    };
  }

  const config = await host.setConfig((fresh) =>
    mergeStopTuningRecord(fresh, {
      setProfile: { profileTitle: key, multiplier: valid.value, previousMultiplier: currentMultiplier, now },
      ...(wroteDecaid ? { captureBaseline: currentMultiplier } : {}),
    }),
  );
  return { status: "applied", wroteDecaid, alreadySet: plan.action === "skip" && profileStopKey(input.loadedProfileTitle) === key, value: valid.value, change, config };
}

/**
 * Execute opt-in auto-apply on profile load. Defaults OFF, never writes while a shot
 * is running, validates bounds, deduplicates against Decaid's current value (falling
 * back to `lastWritten` if unavailable), and returns a change record for one-tap Undo
 * when a write occurred.
 */
export async function autoApplyProfileStopTuning(
  host: StopTuningHostApi,
  input: { profileTitle: string | null | undefined; lastWritten?: number | null },
): Promise<StopApplyOutcome> {
  if (host.isShotRunning()) {
    return { status: "blocked", reason: "shot-running", message: "Skipped stop look-ahead update while a shot is running." };
  }
  const config = normalizeStopTuningConfig(await host.getConfig());
  if (!config.autoApply) return { status: "skipped", reason: "disabled" };

  const key = profileStopKey(input.profileTitle);
  if (!key || (!config.profiles[key] && config.baselineMultiplier == null)) return { status: "skipped", reason: "no-profile-value" };

  const currentSettings = await host.getDecaidSettings();
  const currentMultiplier = isValidWeightFlowMultiplier(currentSettings?.weightFlowMultiplier)
    ? round2(currentSettings!.weightFlowMultiplier!)
    : null;

  const plan = planProfileStopApply({
    profileTitle: key,
    config,
    currentMultiplier,
    lastWritten: input.lastWritten,
    shotRunning: host.isShotRunning(),
  });
  if (plan.action === "skip") return { status: "skipped", reason: plan.reason, value: plan.value };
  if (plan.action === "block") return { status: "blocked", reason: plan.reason, message: plan.message };
  const from = plan.previousValue;
  if (from == null) return { status: "skipped", reason: "decaid-unreadable" };

  if (host.isShotRunning()) {
    return { status: "blocked", reason: "shot-running", message: "Skipped stop look-ahead update while a shot is running." };
  }
  let nextConfig = config;
  if (config.baselineMultiplier == null) {
    nextConfig = await host.setConfig((fresh) => mergeStopTuningRecord(fresh, { captureBaseline: from }));
  }
  await host.setDecaidSettings({ weightFlowMultiplier: plan.value });
  const now = host.now?.() ?? new Date().toISOString();
  const change: StopChangeRecord = { profileKey: key, profileTitle: key, from, to: plan.value, at: now, mode: "auto" };
  return { status: "applied", wroteDecaid: true, value: plan.value, change, config: nextConfig };
}

/**
 * Restore the previous `weightFlowMultiplier` in Decaid (and, for manual applies,
 * restore or clear the saved per-profile entry). Bounds-checked and blocked mid-shot.
 */
export async function undoStopTuningChange(
  host: StopTuningHostApi,
  change: StopChangeRecord,
  opts: { restoreProfile?: boolean } = {},
): Promise<{ status: "undone" | "skipped" | "blocked"; value?: number; message?: string; config?: StopTuningConfig }> {
  if (host.isShotRunning()) {
    return { status: "blocked", message: "Wait until the shot finishes before undoing stop look-ahead." };
  }
  const currentSettings = await host.getDecaidSettings();
  const currentMultiplier = isValidWeightFlowMultiplier(currentSettings?.weightFlowMultiplier)
    ? round2(currentSettings!.weightFlowMultiplier!)
    : null;
  const plan = planStopUndo({
    previousValue: change.from,
    currentMultiplier,
    shotRunning: host.isShotRunning(),
  });
  if (plan.action === "block") return { status: "blocked", message: plan.message };
  if (plan.action === "write") {
    if (host.isShotRunning()) {
      return { status: "blocked", message: "Wait until the shot finishes before undoing stop look-ahead." };
    }
    await host.setDecaidSettings({ weightFlowMultiplier: plan.value });
  }

  let config: StopTuningConfig | undefined;
  if (opts.restoreProfile && change.profileKey && change.mode === "manual") {
    const prevSaved = change.previousProfileMultiplier;
    const now = host.now?.() ?? new Date().toISOString();
    config = await host.setConfig((fresh) =>
      isValidWeightFlowMultiplier(prevSaved)
        ? mergeStopTuningRecord(fresh, { setProfile: { profileTitle: change.profileKey!, multiplier: prevSaved, now } })
        : mergeStopTuningRecord(fresh, { removeProfile: change.profileKey! }),
    );
  }
  return { status: plan.action === "write" ? "undone" : "skipped", value: plan.value, config };
}
