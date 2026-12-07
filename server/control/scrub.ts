/**
 * Touch/pointer scrubbing for completed shot charts. Pure: binary-searches the
 * recorded points and linearly interpolates pressure, flow, weight, water/puck
 * temperatures and targets at any elapsed time without touching the DOM.
 */

export interface ScrubPoint {
  t: number;
  p?: number | null;
  f?: number | null;
  w?: number | null;
  temp?: number | null;
  tp?: number | null;
  tf?: number | null;
  targetTemp?: number | null;
  groupTemp?: number | null;
  targetGroupTemp?: number | null;
}

export interface ScrubPlanPoint {
  t: number;
  tp?: number | null;
  tf?: number | null;
  temp?: number | null;
}

export interface ScrubReading {
  t: number;
  p: number | null;
  tp: number | null;
  f: number | null;
  tf: number | null;
  w: number | null;
  temp: number | null;
  targetTemp: number | null;
  groupTemp: number | null;
  targetGroupTemp: number | null;
}

function num(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function lerpChannel(a: unknown, b: unknown, frac: number): number | null {
  const va = num(a), vb = num(b);
  if (va != null && vb != null) return va + (vb - va) * frac;
  if (va != null && frac <= 0.5) return va;
  if (vb != null && frac >= 0.5) return vb;
  return va ?? vb;
}

function bracket<T extends { t: number }>(points: readonly T[], timeS: number): { a: T; b: T; frac: number } {
  const last = points.length - 1;
  if (timeS <= points[0].t || last === 0) return { a: points[0], b: points[0], frac: 0 };
  if (timeS >= points[last].t) return { a: points[last], b: points[last], frac: 0 };
  let lo = 0, hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= timeS) lo = mid;
    else hi = mid;
  }
  const a = points[lo], b = points[hi];
  const span = b.t - a.t;
  const frac = span > 0 ? Math.max(0, Math.min(1, (timeS - a.t) / span)) : 0;
  return { a, b, frac };
}

/**
 * Map a client X coordinate on a chart canvas to elapsed seconds in `[0, maxT]`.
 * Matches `drawChart`'s non-compact horizontal padding (`l: 30, r: 34`).
 */
export function chartTimeFromX(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  maxT: number,
  padLeft = 30,
  padRight = 34,
): number | null {
  if (![clientX, rectLeft, rectWidth, maxT].every(Number.isFinite) || maxT <= 0) return null;
  const innerWidth = rectWidth - padLeft - padRight;
  if (innerWidth <= 0) return null;
  const frac = Math.max(0, Math.min(1, (clientX - rectLeft - padLeft) / innerWidth));
  return frac * maxT;
}

/**
 * Interpolate a completed shot's telemetry at `timeS`. Clamps `timeS` into the
 * recorded time span. When recorded target channels are absent, falls back to
 * `planPoints` (from `E.profileCurve`) if supplied.
 */
export function scrubSample(
  points: readonly ScrubPoint[] | null | undefined,
  timeS: number,
  planPoints?: readonly ScrubPlanPoint[] | null,
): ScrubReading | null {
  if (!points?.length || !Number.isFinite(timeS)) return null;
  const firstT = points[0].t, lastT = points[points.length - 1].t;
  if (!Number.isFinite(firstT) || !Number.isFinite(lastT)) return null;
  const t = Math.max(firstT, Math.min(lastT, timeS));
  const { a, b, frac } = bracket(points, t);

  let tp = lerpChannel(a.tp, b.tp, frac);
  let tf = lerpChannel(a.tf, b.tf, frac);
  let targetTemp = lerpChannel(a.targetTemp, b.targetTemp, frac);

  if (planPoints?.length && (tp == null || tf == null || targetTemp == null)) {
    const plan = bracket(planPoints, t);
    if (tp == null) tp = lerpChannel(plan.a.tp, plan.b.tp, plan.frac);
    if (tf == null) tf = lerpChannel(plan.a.tf, plan.b.tf, plan.frac);
    if (targetTemp == null) targetTemp = lerpChannel(plan.a.temp, plan.b.temp, plan.frac);
  }

  return {
    t,
    p: lerpChannel(a.p, b.p, frac),
    tp,
    f: lerpChannel(a.f, b.f, frac),
    tf,
    w: lerpChannel(a.w, b.w, frac),
    temp: lerpChannel(a.temp, b.temp, frac),
    targetTemp,
    groupTemp: lerpChannel(a.groupTemp, b.groupTemp, frac),
    targetGroupTemp: lerpChannel(a.targetGroupTemp, b.targetGroupTemp, frac),
  };
}
