import { rankProfiles, type Candidate, type Preferences } from "../profiles/match.js";
import { findProfile } from "../profiles/catalog.js";
import { dialSignals, dialTarget, readPace, type DialSignals } from "../profiles/dial.js";
import type { BeanInfo, DialInAdvice, Recipe, TasteFeedback } from "../schema.js";
import { baseline } from "./rules.js";

/**
 * The parts of recommendation that need no AI and no server. This module is
 * pure (no Node APIs, no runtime zod), so it is bundled into the web app as
 * skin/engine.js (see server/engine.ts) and runs on the tablet when the Crema
 * server is unavailable or AI features are switched off.
 */

export interface PastShot extends DialSignals {
  timestamp: string;
  profileTitle?: string;
  doseG?: number;
  yieldG?: number;
  timeS?: number;
  grinderSetting?: string;
  enjoyment?: number;
  notes?: string;
}

export interface RecommendInput {
  bean: BeanInfo;
  /** Titles installed on the machine. Undefined = assume the catalog is installed (Decaid ships it). */
  profileTitles?: string[];
  history?: PastShot[];
  preferences?: Preferences;
  /** Skip the model and return the rules-only recipe. */
  rulesOnly?: boolean;
}

export function strip({ profile: _p, ...rest }: Candidate) {
  return rest;
}

export function rulesRecipe(input: RecommendInput, ranked = rankProfiles(input.bean, input.preferences, input.profileTitles)): Recipe {
  const b = baseline(input.bean, { doseG: input.preferences?.basketDoseG });
  const usable = ranked.filter((c) => c.installed);
  const top = usable[0] ?? ranked[0];
  const r = top.recipe;
  return {
    profileTitle: top.title,
    profileId: null,
    doseG: r.doseG,
    yieldG: r.yieldG,
    tempC: r.tempC,
    targetTimeS: r.timeS,
    grindHint: b.grindHint,
    restAdvice: b.rest.advice,
    dialIn: top.profile.dialIn,
    rationale: [...top.reasons.slice(0, 3), `Recipe from ${r.basis}`].slice(0, 4),
    alternatives: usable.slice(1, 3).map((c) => ({ profileTitle: c.title, why: c.reasons[0] ?? c.profile.character })),
  };
}

/**
 * One change for the next shot. Taste decides whether anything changes at all: a
 * shot that tastes balanced is never re-ground because of its time. When it isn't
 * balanced, first bring the profile's own signal into range with the grind, then
 * correct the taste with whatever the profile's author adjusts first.
 */
export function rulesDialIn(f: TasteFeedback, shot: PastShot, recipe: Recipe): DialInAdvice {
  const [tMin, tMax] = recipe.targetTimeS;
  const keep = { grindDelta: "same", yieldDeltaG: 0, tempDeltaC: 0, switchProfile: null } as const;
  const dial = dialTarget(findProfile(recipe.profileTitle));
  const { pace, because } = readPace(dial, shot, [tMin, tMax]);
  const sour = f.sourBitter <= -1, bitter = f.sourBitter >= 1;
  const strong = Math.abs(f.sourBitter) >= 2;

  if (sour || bitter) {
    const taste = sour ? "sour" : "bitter";
    if (pace === "open" || pace === "tight") {
      const finer = pace === "open";
      // Sour and open, or bitter and tight, point the same way. Otherwise go gently.
      const agrees = finer === sour;
      return { ...keep, change: finer ? "Grind finer" : "Grind coarser", grindDelta: agrees ? (finer ? "much-finer" : "much-coarser") : finer ? "finer" : "coarser",
        reasoning: agrees ? `${because} and tasted ${taste}: ${sour ? "under" : "over"}-extracted.` : `${because}. Bring that into range first, then judge the ${taste} taste again.` };
    }
    if (dial.first === "yield" && pace === "ok") {
      const g = strong ? 5 : 3;
      return { ...keep, change: sour ? `Lengthen the yield by ${g} g` : `Shorten the yield by ${g} g`, yieldDeltaG: sour ? g : -g,
        reasoning: `${because}, so leave the grind alone. A ${sour ? "longer" : "shorter"} shot is less ${taste}.` };
    }
    return sour
      ? { ...keep, change: "Grind finer", grindDelta: strong ? "much-finer" : "finer", reasoning: "Sour means under-extracted. Finer grinding pulls out more sweetness." }
      : { ...keep, change: "Grind coarser", grindDelta: strong ? "much-coarser" : "coarser", reasoning: "Bitter or harsh means over-extracted." };
  }
  if (f.body <= -1) return { ...keep, change: "Shorten the yield by 3 g for more body", yieldDeltaG: -3, reasoning: "Balanced but thin: a tighter ratio adds body." };
  if (f.body >= 2) return { ...keep, change: "Lengthen the yield by 3 g for more clarity", yieldDeltaG: 3, reasoning: "Balanced but heavy: a longer ratio opens it up." };
  return { ...keep, change: "Keep it. You're dialled in.", reasoning: pace === "open" || pace === "tight" ? `${because}, but it tastes balanced, so there's nothing to fix.` : "Balanced taste and body." };
}

/** Shot summary from Decaid's shot record. */
export function toPastShot(s: {
  timestamp: string;
  workflow?: { name?: string; profile?: { title?: string }; context?: { targetDoseWeight?: number; targetYield?: number; grinderSetting?: string } };
  annotations?: { actualDoseWeight?: number; actualYield?: number; enjoyment?: number; espressoNotes?: string };
  measurements?: unknown[];
}): PastShot {
  const m = s.measurements as { machine?: { timestamp?: string } }[] | undefined;
  let timeS: number | undefined;
  if (m && m.length > 1) {
    const t0 = Date.parse(m[0].machine?.timestamp ?? "");
    const t1 = Date.parse(m.at(-1)!.machine?.timestamp ?? "");
    if (!Number.isNaN(t0) && !Number.isNaN(t1)) timeS = Math.round((t1 - t0) / 1000);
  }
  return {
    timestamp: s.timestamp,
    profileTitle: s.workflow?.profile?.title ?? s.workflow?.name,
    doseG: s.annotations?.actualDoseWeight ?? s.workflow?.context?.targetDoseWeight,
    yieldG: s.annotations?.actualYield ?? s.workflow?.context?.targetYield,
    timeS,
    grinderSetting: s.workflow?.context?.grinderSetting,
    enjoyment: s.annotations?.enjoyment,
    notes: s.annotations?.espressoNotes,
    ...dialSignals(s.measurements, s.workflow?.profile?.title),
  };
}

/**
 * Shift every step's temperature so the first step matches the recipe, keeping
 * the profile's own temperature curve (declining-temperature profiles stay
 * declining). This is what the DE1 app does when you change brew temperature.
 */
export function withTemperature(profile: Record<string, unknown>, tempC: number) {
  const steps = Array.isArray(profile.steps) ? (profile.steps as Record<string, unknown>[]) : [];
  const first = Number(steps[0]?.temperature);
  if (!steps.length || !Number.isFinite(first)) return profile;
  const delta = tempC - first;
  return {
    ...profile,
    steps: steps.map((st) => {
      const t = Number(st.temperature);
      return Number.isFinite(t) ? { ...st, temperature: Math.round((t + delta) * 10) / 10 } : st;
    }),
  };
}

/**
 * Many profiles carry a stop by volume (36 ml beside a 36 g target), which Decaid
 * uses when there's no scale or it drops out. Changing the yield alone would leave
 * a 50 g recipe ending near 36 ml, so move that stop by the same amount. Returns
 * null when the profile's own stop is already right, or it has none to move.
 */
export function volumeStop(profile: { target_volume?: unknown; target_weight?: unknown }, yieldG: number): number | null {
  const volume = Number(profile.target_volume), weight = Number(profile.target_weight);
  if (!(volume > 0 && weight > 0 && yieldG > 0) || yieldG === weight) return null;
  return Math.max(1, Math.round((volume + yieldG - weight) * 10) / 10);
}
