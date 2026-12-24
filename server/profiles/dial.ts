import { findProfile, type CatalogProfile, type DialTarget } from "./catalog.js";

/**
 * Reads a shot by the signal its profile is steered by, rather than by shot
 * time alone. Pure, and bundled into the web app through server/engine.ts.
 */

export interface DialSignals {
  /** Mean machine flow over the last seconds of the pour, ml/s. */
  endFlowMlS?: number;
  /** Highest pressure while brewing, bar. */
  peakPressureBar?: number;
  /** Grams in the cup when the profile's extraction step begins. */
  dripsG?: number;
}

/** "open" ran too freely (grind finer), "tight" too slowly (grind coarser). */
export interface Pace { pace: "open" | "tight" | "ok" | "unknown"; because: string }

interface Sample {
  machine?: { timestamp?: string; pressure?: number; flow?: number; profileFrame?: number; state?: { substate?: string } };
  scale?: { weight?: number };
}

const END_WINDOW_S = 3;
/** How far a reading may sit outside its target before the grind is blamed. */
const SLACK = { endFlow: 0.3, peakPressure: 0.5, dripWeight: 1 } as const;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const tenth = (n: number) => Math.round(n * 10) / 10;

/** What the profile is steered by. Profiles without a better signal use the recipe's time. */
export const dialTarget = (p: CatalogProfile | null): DialTarget => p?.dial ?? { signal: "time", first: "grind" };

/** The dial-in readings in a Decaid shot record. Anything that wasn't recorded is left out. */
export function dialSignals(measurements: unknown[] | undefined, profileTitle?: string): DialSignals {
  const all = ((measurements ?? []) as Sample[])
    .map((s) => ({ ...s?.machine, t: Date.parse(s?.machine?.timestamp ?? "") / 1000, substate: s?.machine?.state?.substate, w: s?.scale?.weight }))
    .filter((s) => Number.isFinite(s.t));
  // The record runs on after the pump stops; those samples would read as a slow pour.
  const phased = all.some((s) => s.substate);
  const brew = phased ? all.filter((s) => /^(pour(ing)?|preinfusion)$/i.test(s.substate ?? "")) : all;
  if (brew.length < 5 || brew.at(-1)!.t - brew[0].t < 2 * END_WINDOW_S) return {};
  const out: DialSignals = {};

  const pressures = brew.map((s) => s.pressure).filter(num);
  if (pressures.length) out.peakPressureBar = tenth(Math.max(...pressures));

  const end = brew.at(-1)!.t - END_WINDOW_S;
  const flows = brew.filter((s) => s.t >= end).map((s) => s.flow).filter(num);
  if (flows.length >= 2) out.endFlowMlS = tenth(flows.reduce((a, b) => a + b, 0) / flows.length);

  const dial = profileTitle ? findProfile(profileTitle)?.dial : null;
  if (dial?.signal === "dripWeight") {
    const ramp = brew.findIndex((s) => num(s.profileFrame) && s.profileFrame >= dial.beforeStep);
    const before = ramp > 0 ? brew.slice(0, ramp).map((s) => s.w).filter(num).at(-1) : undefined;
    if (before != null) out.dripsG = tenth(Math.max(0, before));
  }
  return out;
}

/** Did the shot run open, tight or as the profile intends? */
export function readPace(dial: DialTarget, shot: DialSignals & { timeS?: number }, timeS: [number, number]): Pace {
  const fast = shot.timeS != null && shot.timeS < timeS[0], slow = shot.timeS != null && shot.timeS > timeS[1];
  const window = `${shot.timeS} s against ${timeS[0]}–${timeS[1]} s`;
  const byTime: Pace = fast ? { pace: "open", because: `Ran fast (${window})` } : slow ? { pace: "tight", because: `Ran slow (${window})` }
    : { pace: "unknown", because: "" };
  if (dial.signal === "time") return byTime.pace === "unknown" && shot.timeS != null ? { pace: "ok", because: `Ran in ${shot.timeS} s, inside its window` } : byTime;

  const [low, high] = dial.range, slack = SLACK[dial.signal];
  const read = {
    endFlow: { value: shot.endFlowMlS, say: "Ended at", unit: "ml/s", highIs: "open" },
    peakPressure: { value: shot.peakPressureBar, say: "Peaked at", unit: "bar", highIs: "tight" },
    dripWeight: { value: shot.dripsG, say: "Dripped", unit: "g before the ramp", highIs: "open" },
  }[dial.signal] as { value?: number; say: string; unit: string; highIs: "open" | "tight" };
  // No telemetry for this signal: the clock is the next best thing.
  if (read.value == null) return byTime;
  const because = `${read.say} ${read.value} ${read.unit} against ${low}–${high}`;
  if (read.value > high + slack) return { pace: read.highIs, because };
  if (read.value < low - slack) return { pace: read.highIs === "open" ? "tight" : "open", because };
  // The profile caps pressure, so a choked shot still shows a normal peak. Time catches it.
  if (dial.signal === "peakPressure" && slow) return byTime;
  return { pace: "ok", because: `${read.say} ${read.value} ${read.unit}, where this profile should be` };
}
