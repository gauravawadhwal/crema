import { RECIPE_LIMITS } from "../shared/recipe-limits.js";

/**
 * Plan loading a historical shot back into Crema's next-shot draft ("Brew this
 * again"). Pure: resolves the installed profile, shelf bag, recipe numbers, and
 * grind quantized to the active grinder's step without mutating state or
 * touching the machine.
 */

export interface BrewAgainShot {
  profileTitle?: string | null;
  profileShape?: string | null;
  manual?: string | null;
  batch?: string | null;
  beanId?: string | null;
  coffee?: string | null;
  roaster?: string | null;
  doseG?: number | null;
  yieldG?: number | null;
  targetYieldG?: number | null;
  tempC?: number | null;
  grinderSetting?: string | null;
  grinderModel?: string | null;
  targetTimeS?: [number, number] | null;
}

export interface BrewAgainLibraryProfile {
  id: string;
  title: string;
  profileShape?: string | null;
  manual?: string | null;
  tempC?: number | null;
  targetWeight?: number | null;
}

export interface BrewAgainShelfBag {
  key: string;
  id: string;
  batch?: string | null;
  bagNo?: number;
  bags?: number;
  info?: {
    name?: { value?: string | null } | null;
    roaster?: { value?: string | null } | null;
  } | null;
  recipe?: {
    profileTitle?: string | null;
    doseG?: number | null;
    yieldG?: number | null;
    tempC?: number | null;
    targetTimeS?: [number, number] | null;
  } | null;
}

export interface BrewAgainGrinder {
  id: string | null;
  name: string;
  start: number;
  step: number;
  finer: "lower" | "higher";
}

export interface BrewAgainInput {
  shot: BrewAgainShot;
  library: readonly BrewAgainLibraryProfile[];
  shelf: readonly BrewAgainShelfBag[];
  grinder: BrewAgainGrinder;
  defaultDoseG?: number;
  hasGhc?: boolean;
}

export interface BrewAgainDraft {
  beanId: string | null;
  profileTitle: string;
  profileId: string;
  profileShape: string | null;
  direct: boolean;
  manual: string | null;
  fromHistory: true;
  doseG: number;
  yieldG: number;
  tempC: number;
  targetTimeS: [number, number] | null;
  grind: string | null;
}

export type BrewAgainPlan =
  | { ok: false; reason: "profile_missing" | "needs_ghc" | "invalid_profile"; message: string }
  | {
      ok: true;
      bagMode: "exact" | "fallbackBag" | "noBag";
      bagKey: string | null;
      coffeeName: string | null;
      next: BrewAgainDraft;
      grindAdjusted: boolean;
      notes: string[];
    };

function decimalPlaces(n: number): number {
  const [digits, exp = "0"] = String(n).split("e");
  return Math.max(0, (digits.split(".")[1]?.length ?? 0) - Number(exp));
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function finite(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normText(s: unknown): string {
  return String(s ?? "").trim().toLowerCase();
}

/**
 * Snap a recorded numeric grinder setting to the active grinder's step size.
 * Non-numeric settings are preserved verbatim; missing/blank settings return null.
 */
export function snapGrind(
  setting: string | null | undefined,
  grinder: Pick<BrewAgainGrinder, "step">,
): { value: string | null; adjusted: boolean } {
  const raw = String(setting ?? "").trim();
  if (!raw) return { value: null, adjusted: false };
  const parsed = Number(raw);
  const step = Number(grinder?.step);
  if (!Number.isFinite(parsed) || !Number.isFinite(step) || step <= 0) {
    return { value: raw, adjusted: false };
  }
  const decimals = Math.min(6, decimalPlaces(step));
  const snapped = Math.round(parsed / step) * step;
  const formatted = String(+snapped.toFixed(decimals));
  const adjusted = Math.abs(snapped - parsed) > 1e-6;
  return { value: formatted, adjusted };
}

function matchProfile(
  shot: BrewAgainShot,
  library: readonly BrewAgainLibraryProfile[],
): BrewAgainLibraryProfile | null {
  const title = shot.profileTitle?.trim() || "";
  const titleLower = title.toLowerCase();
  const shape = shot.profileShape || null;
  if (shape) {
    const exactBoth = title ? library.find((p) => p.profileShape === shape && p.title === title) : null;
    if (exactBoth) return exactBoth;
    const byShape = library.find((p) => p.profileShape === shape);
    if (byShape) return byShape;
  }
  if (title) {
    const exactTitle = library.find((p) => p.title === title);
    if (exactTitle) return exactTitle;
    const ciTitle = library.find((p) => p.title.toLowerCase() === titleLower);
    if (ciTitle) return ciTitle;
  }
  return null;
}

function matchBag(
  shot: BrewAgainShot,
  shelf: readonly BrewAgainShelfBag[],
): { bagMode: "exact" | "fallbackBag" | "noBag"; bag: BrewAgainShelfBag | null; note: string | null } {
  const hasRecordedCoffee = !!(shot.batch || shot.beanId || normText(shot.coffee));
  if (!hasRecordedCoffee) return { bagMode: "noBag", bag: null, note: null };

  if (shot.batch) {
    const exact = shelf.find((b) => b.batch === shot.batch);
    if (exact) return { bagMode: "exact", bag: exact, note: null };
  }

  let candidates: BrewAgainShelfBag[] = [];
  if (shot.beanId) {
    candidates = shelf.filter((b) => b.id === shot.beanId);
  }
  if (!candidates.length && normText(shot.coffee)) {
    const wantName = normText(shot.coffee);
    const wantRoaster = normText(shot.roaster);
    candidates = shelf.filter((b) => {
      if (normText(b.info?.name?.value) !== wantName) return false;
      if (wantRoaster && normText(b.info?.roaster?.value) && normText(b.info?.roaster?.value) !== wantRoaster) return false;
      return true;
    });
  }

  if (candidates.length) {
    // Prefer the newest open bag (highest bagNo, or last in shelf order).
    const newest = candidates.reduce((best, cur) =>
      (cur.bagNo ?? 0) >= (best.bagNo ?? 0) ? cur : best,
    );
    const label = newest.info?.name?.value || shot.coffee || "this coffee";
    const bagSuffix = (newest.bags ?? 0) > 1 && newest.bagNo ? ` (Bag ${newest.bagNo})` : "";
    return {
      bagMode: "fallbackBag",
      bag: newest,
      note: shot.batch ? `Original bag finished; using ${label}${bagSuffix}` : null,
    };
  }

  const missingName = shot.coffee?.trim();
  return {
    bagMode: "noBag",
    bag: null,
    note: missingName ? `${missingName} is no longer on the shelf; loaded without a bag` : "Original bag is no longer on the shelf; loaded without a bag",
  };
}

export function planBrewAgain(input: BrewAgainInput): BrewAgainPlan {
  const { shot, library, shelf, grinder, defaultDoseG = 18, hasGhc = false } = input;
  const profile = matchProfile(shot, library);
  if (!profile) {
    const title = shot.profileTitle?.trim();
    return {
      ok: false,
      reason: "profile_missing",
      message: title ? `The profile "${title}" isn't installed on the machine` : "That shot's profile isn't installed on the machine",
    };
  }

  const manual = profile.manual ?? shot.manual ?? null;
  if (manual && !hasGhc) {
    return {
      ok: false,
      reason: "needs_ghc",
      message: "Manual brewing needs a connected group-head controller",
    };
  }

  const { bagMode, bag, note: bagNote } = matchBag(shot, shelf);
  const notes: string[] = [];
  if (bagNote) notes.push(bagNote);

  const rawDose = finite(shot.doseG) ?? finite(bag?.recipe?.doseG) ?? finite(defaultDoseG) ?? 18;
  const { dose, yield: yields, temp } = RECIPE_LIMITS;
  const doseG = +clamp(Math.round(rawDose * 10) / 10, dose.min, dose.max).toFixed(1);

  const sameAsBagRecipe = !!bag?.recipe && bag.recipe.profileTitle === profile.title;
  const direct = !sameAsBagRecipe;
  const allowManualYield = !!(manual || direct || bagMode === "noBag");
  const minYield = allowManualYield ? 0 : yields.min;

  const targetYield = finite(shot.targetYieldG);
  const actualYield = finite(shot.yieldG);
  const fallbackYield = finite(profile.targetWeight) ?? finite(bag?.recipe?.yieldG) ?? 36;
  let yieldG: number;
  if (targetYield != null && targetYield >= minYield) {
    yieldG = +clamp(Math.round(targetYield * 10) / 10, minYield, yields.max).toFixed(1);
  } else if (actualYield != null && actualYield > 0) {
    yieldG = clamp(Math.round(actualYield), minYield, yields.max);
  } else {
    yieldG = +clamp(Math.round(fallbackYield * 10) / 10, minYield, yields.max).toFixed(1);
  }

  const rawTemp = finite(shot.tempC) ?? finite(profile.tempC) ?? finite(bag?.recipe?.tempC);
  if (rawTemp == null) {
    return {
      ok: false,
      reason: "invalid_profile",
      message: "That shot has no usable temperature. Check the profile in Decaid",
    };
  }
  const tempC = +clamp(Math.round(rawTemp * 10) / 10, temp.min, temp.max).toFixed(1);

  const { value: grind, adjusted: grindAdjusted } = snapGrind(shot.grinderSetting, grinder);
  if (shot.grinderModel && grinder.name && normText(shot.grinderModel) !== normText(grinder.name)) {
    notes.push(`Shot used ${shot.grinderModel}; active grinder is ${grinder.name}`);
  } else if (grindAdjusted && grind != null) {
    notes.push(`Grind rounded to ${grind} for ${grinder.name || "active grinder"} step (${grinder.step})`);
  }

  const targetTimeS = manual ? null : (shot.targetTimeS ?? (sameAsBagRecipe ? bag?.recipe?.targetTimeS ?? null : null));

  return {
    ok: true,
    bagMode,
    bagKey: bag?.key ?? null,
    coffeeName: bag?.info?.name?.value ?? null,
    grindAdjusted,
    notes,
    next: {
      beanId: bag?.id ?? null,
      profileTitle: profile.title,
      profileId: profile.id,
      profileShape: profile.profileShape ?? shot.profileShape ?? null,
      direct,
      manual,
      fromHistory: true,
      doseG,
      yieldG,
      tempC,
      targetTimeS,
      grind,
    },
  };
}
