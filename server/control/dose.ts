/**
 * Inline single-dosing bean weight indicator. Pure: takes live scale weight and
 * the next-shot target dose and returns whether to show an add/remove/done cue,
 * staying silent on an empty scale, heavy mug, disconnected scale, or active
 * machine operation.
 */

export type DoseStatus = "add" | "ready" | "remove";

export interface DoseInput {
  connected: boolean;
  active: boolean;
  weightG: number | null | undefined;
  targetG: number | null | undefined;
  toleranceG?: number;
}

export interface DoseReading {
  status: DoseStatus;
  weightG: number;
  targetG: number;
  deltaG: number;
  absDeltaG: number;
  fraction: number;
  reading: string;
  label: string;
}

function fmtCompact(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/**
 * Active only when `connected && !active`, `targetG > 0`, and `0.3 <= weightG <= 1.5 * targetG`.
 * Within `±toleranceG` (default `0.1 g`) reports `"ready"`.
 */
export function doseProgress(input: DoseInput): DoseReading | null {
  const { connected, active, weightG, targetG, toleranceG = 0.1 } = input;
  if (!connected || active) return null;
  if (weightG == null || targetG == null) return null;
  const w = Number(weightG), t = Number(targetG);
  if (!Number.isFinite(w) || !Number.isFinite(t) || t <= 0) return null;
  if (w < 0.3 || w > t * 1.5) return null;

  const delta = t - w;
  const absRaw = Math.abs(delta);
  const absDeltaG = Math.round(absRaw * 10) / 10;
  const status: DoseStatus = absRaw <= toleranceG + 1e-9 ? "ready" : delta > 0 ? "add" : "remove";
  const label = status === "ready"
    ? "Dose ready"
    : status === "add"
      ? `Add ${absDeltaG.toFixed(1)} g`
      : `Remove ${absDeltaG.toFixed(1)} g`;

  return {
    status,
    weightG: Math.round(w * 10) / 10,
    targetG: t,
    deltaG: Math.round(delta * 10) / 10,
    absDeltaG,
    fraction: Math.max(0, Math.min(1, w / t)),
    reading: `${w.toFixed(1)} / ${fmtCompact(t)} g`,
    label,
  };
}
