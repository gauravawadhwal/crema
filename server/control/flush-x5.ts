/**
 * The ×5 flush: Decaid's own "Cleaning/Forward Flush x5" profile, run from the Flush
 * menu. It is a profile, so it runs in the espresso state and takes the place of the
 * coffee's recipe in Decaid's workflow. Crema keeps a small record in Decaid's
 * key-value store of what was there before and puts it back afterwards, so any device
 * (or the same one after a reload) can finish the job. Pure: the requests, timers and
 * screens are in skin/app.js.
 */

import { SHOT_SAVE_MS } from "./shot-save.js";

interface StepLike { name?: string; pump?: string; pressure?: string | number; flow?: string | number; seconds?: string | number }
interface ProfileLike { title?: string; beverage_type?: string; steps?: StepLike[]; [key: string]: unknown }
interface ProfileRecordLike { visibility?: string; isDefault?: boolean; profile: ProfileLike }
interface WorkflowLike { profile?: ProfileLike | null; context?: Record<string, unknown> | null }

/** The profile's title in Decaid's bundled profiles. */
export const FLUSH_X5_TITLE = "Cleaning/Forward Flush x5";
/**
 * How long after a run ends before the recipe is put back. Decaid closes a run up to
 * 4 s after the machine stops and looks at the workflow's profile then: a cleaning
 * profile isn't saved as a shot, an espresso one is. Putting the recipe back sooner
 * would file the flush in the shot history as a coffee.
 */
export const FLUSH_X5_SETTLE_MS = SHOT_SAVE_MS;
/** Loaded but never started: put the recipe back after this long. */
export const FLUSH_X5_EXPIRES_MS = 10 * 60_000;

/** Kept in Decaid's store (key `flushX5`) from just before the profile is loaded until the recipe is back. */
export interface FlushX5Record {
  /** "armed": loaded, not seen running yet. "running": it has started. */
  phase: "armed" | "running";
  /** When it was loaded (ISO). Also tells one use from the next. */
  armedAt: string;
  startedAt?: string | null;
  /** The profile's steps, reduced to what the running screen shows. */
  steps: { on: boolean; seconds: number }[];
  /** What the workflow held before. Null when the ×5 profile was already there, loaded elsewhere. */
  previous: { profile: ProfileLike; context: { targetYield: number; targetWaterVolume: number | null } } | null;
}

const sameTitle = (title: unknown) => String(title ?? "").trim().toLowerCase() === FLUSH_X5_TITLE.toLowerCase();
export const isFlushX5 = (p: ProfileLike | null | undefined): boolean => !!p && p.beverage_type === "cleaning" && sameTitle(p.title);

/** The installed profile to run: a visible one first, then one hidden in Decaid (its steps are still there). */
export function findFlushX5<T extends ProfileRecordLike>(profiles: T[]): T | null {
  const found = profiles.filter((p) => p.visibility !== "deleted" && isFlushX5(p.profile) && !!p.profile.steps?.length);
  return found.find((p) => (p.visibility ?? "visible") === "visible") ?? found[0] ?? null;
}

const finite = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** The record to store before loading. `existing` is the one in the store: a second ×5 in a row keeps its `previous`. */
export function flushX5Record(i: { profile: ProfileLike; workflow: WorkflowLike; existing: FlushX5Record | null; now: string }): FlushX5Record {
  const w = i.workflow;
  const steps = (i.profile.steps ?? []).map((s) => ({ on: (finite(s.pump === "flow" ? s.flow : s.pressure) ?? 0) > 0.1, seconds: finite(s.seconds) ?? 0 }));
  const previous = isFlushX5(w.profile) ? i.existing?.previous ?? null
    // Decaid leaves an unset target out of the context, treats a missing yield as 0, and refuses null for it.
    : w.profile ? { profile: w.profile, context: { targetYield: finite(w.context?.targetYield) ?? 0, targetWaterVolume: finite(w.context?.targetWaterVolume) } } : null;
  return { phase: "armed", armedAt: i.now, startedAt: null, steps, previous };
}

/**
 * The workflow write that loads it. The targets are zeroed because Decaid stops a run on
 * the context's yield or volume whatever the profile is. The coffee stays as it is.
 */
export const flushX5Load = (profile: ProfileLike) => ({ profile, context: { targetYield: 0, targetWaterVolume: 0 } });

export interface FlushX5StepInput {
  armedAt: string;
  /** When the recipe may go back, once the run has ended or been cancelled. */
  endAt: number | null;
  now: number;
  /** The machine is running it, or is about to. */
  busy: boolean;
  /** There is a current reading from the machine. */
  linked: boolean;
}
/** Whether to put the recipe back now, or how long until it's worth asking again (null: wait for the machine to change). */
export function flushX5Next(i: FlushX5StepInput): { restore: true } | { restore: false; waitMs: number | null } {
  if (i.busy) return { restore: false, waitMs: null };
  if (!i.linked) return { restore: false, waitMs: 2000 }; // it may be running: don't write blind
  const armed = Date.parse(i.armedAt);
  // A device with a slow clock can see a time in the future; it still expires, just later.
  const due = i.endAt ?? (Number.isFinite(armed) ? Math.min(armed, i.now) + FLUSH_X5_EXPIRES_MS : i.now);
  return i.now >= due ? { restore: true } : { restore: false, waitMs: Math.max(50, due - i.now) };
}

/** Which pulse is running, from the machine's profile step. */
export function flushX5Progress(steps: FlushX5Record["steps"], frame: number | null | undefined): { pulse: number; pulses: number; resting: boolean; totalS: number } {
  const at = Math.max(0, Math.min(steps.length - 1, Math.trunc(finite(frame) ?? 0)));
  return {
    pulse: Math.max(1, steps.slice(0, at + 1).filter((s) => s.on).length),
    pulses: steps.filter((s) => s.on).length,
    resting: steps.length > 0 && !steps[at].on,
    totalS: steps.reduce((n, s) => n + s.seconds, 0),
  };
}

/** A stand-in for the simulators and the demo: Crema's own outline, not Decaid's file. */
export function flushX5Outline() {
  const steps = Array.from({ length: 9 }, (_, i) => {
    const on = i % 2 === 0, n = Math.floor(i / 2) + 1;
    return { name: on ? `Pulse ${n}` : `Rest ${n}`, pump: "pressure", transition: "fast", pressure: on ? "9" : "0", flow: "6", seconds: "15", temperature: "85", sensor: "coffee", volume: "0", weight: "0", exit: null, limiter: null };
  });
  return { version: "2", title: FLUSH_X5_TITLE, author: "Crema simulator", notes: "", beverage_type: "cleaning", target_weight: 0, target_volume: 0, target_volume_count_start: 0, tank_temperature: 0, steps };
}
