import { describe, expect, it } from "vitest";
import {
  chartTimeFromX,
  doseProgress,
  planBrewAgain,
  scrubSample,
  snapGrind,
  type BrewAgainLibraryProfile,
  type BrewAgainShelfBag,
  type ScrubPoint,
} from "../server/control/index.js";
import { BUILT_IN_GRINDERS } from "../server/shared/grinders.js";

describe("chartTimeFromX and scrubSample", () => {
  const points: ScrubPoint[] = [
    { t: 0, p: 0.2, tp: 2.0, f: 4.0, tf: 4.0, w: 0, temp: 92.0, targetTemp: 93.0, groupTemp: 92.2, targetGroupTemp: 93.0 },
    { t: 10, p: 8.2, tp: 9.0, f: 2.0, tf: 2.4, w: 10.0, temp: 93.0, targetTemp: 93.0, groupTemp: 92.8, targetGroupTemp: 93.0 },
    { t: 20, p: 6.2, tp: 6.0, f: 2.4, tf: 2.6, w: 36.0, temp: 92.6, targetTemp: 92.0, groupTemp: 92.4, targetGroupTemp: 92.0 },
  ];

  it("maps canvas client X to elapsed time and clamps to [0, maxT]", () => {
    // rectLeft=100, rectWidth=464, padL=30, padR=34 -> innerWidth=400
    expect(chartTimeFromX(130, 100, 464, 40)).toBeCloseTo(0, 6);
    expect(chartTimeFromX(330, 100, 464, 40)).toBeCloseTo(20, 6);
    expect(chartTimeFromX(530, 100, 464, 40)).toBeCloseTo(40, 6);
    expect(chartTimeFromX(50, 100, 464, 40)).toBe(0);
    expect(chartTimeFromX(700, 100, 464, 40)).toBe(40);
    expect(chartTimeFromX(200, 100, 50, 40)).toBeNull();
    expect(chartTimeFromX(200, 100, 464, 0)).toBeNull();
  });

  it("linearly interpolates all channels and targets between samples", () => {
    const mid = scrubSample(points, 5);
    expect(mid).not.toBeNull();
    expect(mid!.t).toBeCloseTo(5, 6);
    expect(mid!.p).toBeCloseTo(4.2, 6);
    expect(mid!.tp).toBeCloseTo(5.5, 6);
    expect(mid!.f).toBeCloseTo(3.0, 6);
    expect(mid!.tf).toBeCloseTo(3.2, 6);
    expect(mid!.w).toBeCloseTo(5.0, 6);
    expect(mid!.temp).toBeCloseTo(92.5, 6);
    expect(mid!.targetTemp).toBeCloseTo(93.0, 6);
    expect(mid!.groupTemp).toBeCloseTo(92.5, 6);
    expect(mid!.targetGroupTemp).toBeCloseTo(93.0, 6);
  });

  it("clamps time to recorded bounds and handles single-point or empty arrays", () => {
    expect(scrubSample([], 5)).toBeNull();
    expect(scrubSample(null, 5)).toBeNull();
    expect(scrubSample(points, Number.NaN)).toBeNull();
    expect(scrubSample(points, -4)?.t).toBe(0);
    expect(scrubSample(points, 99)?.t).toBe(20);
    expect(scrubSample([points[1]], 15)?.p).toBe(8.2);
  });

  it("falls back to plan targets when recorded target channels are missing", () => {
    const bare: ScrubPoint[] = [
      { t: 0, p: 2, f: 3, w: 0, temp: 92 },
      { t: 10, p: 8, f: 2, w: 14, temp: 93 },
    ];
    const plan = [
      { t: 0, tp: 3, tf: null, temp: 93 },
      { t: 10, tp: 9, tf: null, temp: 93 },
    ];
    const s = scrubSample(bare, 5, plan);
    expect(s?.tp).toBeCloseTo(6, 6);
    expect(s?.tf).toBeNull();
    expect(s?.targetTemp).toBeCloseTo(93, 6);
  });
});

describe("snapGrind and planBrewAgain", () => {
  const niche = { id: "niche-zero", ...BUILT_IN_GRINDERS["niche-zero"] };
  const lagom = { id: "lagom-p80", ...BUILT_IN_GRINDERS["lagom-p80"] };

  const library: BrewAgainLibraryProfile[] = [
    { id: "p-adapt-old", title: "Adaptive v2", profileShape: "shape-old", tempC: 92, targetWeight: 36 },
    { id: "p-adapt-new", title: "Adaptive v2", profileShape: "shape-new", tempC: 93, targetWeight: 40 },
    { id: "p-londinium", title: "Londinium", profileShape: "shape-lon", tempC: 91, targetWeight: 38 },
    { id: "p-manual", title: "GHC/Manual pressure control", profileShape: "shape-man", manual: "pressure", tempC: 93, targetWeight: 0 },
  ];

  const shelf: BrewAgainShelfBag[] = [
    {
      key: "batch-1", id: "bean-1", batch: "batch-1", bagNo: 1, bags: 2,
      info: { name: { value: "La Fincona" }, roaster: { value: "ONA" } },
      recipe: { profileTitle: "Adaptive v2", doseG: 18, yieldG: 36, tempC: 93, targetTimeS: [26, 32] },
    },
    {
      key: "batch-2", id: "bean-1", batch: "batch-2", bagNo: 2, bags: 2,
      info: { name: { value: "La Fincona" }, roaster: { value: "ONA" } },
      recipe: { profileTitle: "Adaptive v2", doseG: 18, yieldG: 36, tempC: 93, targetTimeS: [26, 32] },
    },
    {
      key: "batch-3", id: "bean-2", batch: "batch-3", bagNo: 1, bags: 1,
      info: { name: { value: "Raspberry Candy" }, roaster: { value: "ONA" } },
      recipe: { profileTitle: "Londinium", doseG: 20, yieldG: 40, tempC: 91, targetTimeS: [28, 35] },
    },
  ];

  it("quantizes numeric grind settings to the active grinder step and keeps text verbatim", () => {
    expect(snapGrind("14.25", niche)).toEqual({ value: "14.25", adjusted: false });
    expect(snapGrind("14.2", niche)).toEqual({ value: "14.25", adjusted: true });
    expect(snapGrind("1.37", lagom)).toEqual({ value: "1.35", adjusted: true });
    expect(snapGrind("1.40", lagom)).toEqual({ value: "1.4", adjusted: false });
    expect(snapGrind("A-3", niche)).toEqual({ value: "A-3", adjusted: false });
    expect(snapGrind("  ", niche)).toEqual({ value: null, adjusted: false });
  });

  it("restores exact profile by shape, exact bag, recipe values, and snapped grind", () => {
    const plan = planBrewAgain({
      shot: {
        profileTitle: "Adaptive v2",
        profileShape: "shape-new",
        batch: "batch-1",
        coffee: "La Fincona",
        roaster: "ONA",
        doseG: 18.5,
        targetYieldG: 42,
        yieldG: 41.3,
        tempC: 92.5,
        grinderSetting: "14.2",
      },
      library,
      shelf,
      grinder: niche,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.bagMode).toBe("exact");
    expect(plan.bagKey).toBe("batch-1");
    expect(plan.next).toMatchObject({
      beanId: "bean-1",
      profileId: "p-adapt-new",
      profileTitle: "Adaptive v2",
      profileShape: "shape-new",
      doseG: 18.5,
      yieldG: 42,
      tempC: 92.5,
      grind: "14.25",
      fromHistory: true,
      direct: false,
    });
    expect(plan.grindAdjusted).toBe(true);
    expect(plan.notes.some((n) => n.includes("14.25"))).toBe(true);
  });

  it("falls back to the newest open bag of the same coffee when the shot's original bag is finished", () => {
    const plan = planBrewAgain({
      shot: {
        profileTitle: "Adaptive v2",
        profileShape: "shape-old",
        batch: "batch-finished",
        beanId: null,
        coffee: "La Fincona",
        roaster: "ONA",
        doseG: 18,
        targetYieldG: 38,
        tempC: 93,
        grinderSetting: "1.35",
      },
      library,
      shelf,
      grinder: lagom,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.bagMode).toBe("fallbackBag");
    expect(plan.bagKey).toBe("batch-2");
    expect(plan.next.profileId).toBe("p-adapt-old");
    expect(plan.next.grind).toBe("1.35");
    expect(plan.notes.some((n) => n.includes("Bag 2"))).toBe(true);
  });

  it("falls back to noBag with a note when the coffee is no longer on the shelf", () => {
    const plan = planBrewAgain({
      shot: {
        profileTitle: "Londinium",
        batch: "gone-batch",
        coffee: "Old Gesha",
        doseG: 17,
        yieldG: 44.6,
        tempC: 94,
      },
      library,
      shelf,
      grinder: niche,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.bagMode).toBe("noBag");
    expect(plan.bagKey).toBeNull();
    expect(plan.next.yieldG).toBe(45);
    expect(plan.next.grind).toBeNull();
    expect(plan.notes.some((n) => n.includes("Old Gesha"))).toBe(true);
  });

  it("rejects missing profiles and manual profiles without a group-head controller", () => {
    const missing = planBrewAgain({
      shot: { profileTitle: "Removed Profile", doseG: 18, yieldG: 36, tempC: 93 },
      library,
      shelf,
      grinder: niche,
    });
    expect(missing).toMatchObject({ ok: false, reason: "profile_missing" });

    const manualNoGhc = planBrewAgain({
      shot: { profileTitle: "GHC/Manual pressure control", manual: "pressure", doseG: 18, targetYieldG: 0, tempC: 93 },
      library,
      shelf,
      grinder: niche,
      hasGhc: false,
    });
    expect(manualNoGhc).toMatchObject({ ok: false, reason: "needs_ghc" });

    const manualWithGhc = planBrewAgain({
      shot: { profileTitle: "GHC/Manual pressure control", manual: "pressure", doseG: 18, targetYieldG: 0, tempC: 93 },
      library,
      shelf,
      grinder: niche,
      hasGhc: true,
    });
    expect(manualWithGhc.ok).toBe(true);
    if (manualWithGhc.ok) expect(manualWithGhc.next.yieldG).toBe(0);
  });
});

describe("doseProgress", () => {
  it("stays silent when disconnected, active, empty, or holding a heavy vessel", () => {
    expect(doseProgress({ connected: false, active: false, weightG: 16, targetG: 18 })).toBeNull();
    expect(doseProgress({ connected: true, active: true, weightG: 16, targetG: 18 })).toBeNull();
    expect(doseProgress({ connected: true, active: false, weightG: null, targetG: 18 })).toBeNull();
    expect(doseProgress({ connected: true, active: false, weightG: 16, targetG: null })).toBeNull();
    expect(doseProgress({ connected: true, active: false, weightG: 0.2, targetG: 18 })).toBeNull();
    expect(doseProgress({ connected: true, active: false, weightG: 27.1, targetG: 18 })).toBeNull();
  });

  it("reports add, ready within ±0.1 g, and remove with target vs on-scale grams", () => {
    const under = doseProgress({ connected: true, active: false, weightG: 16.4, targetG: 18 });
    expect(under).toMatchObject({ status: "add", reading: "16.4 / 18 g", label: "Add 1.6 g", absDeltaG: 1.6 });
    expect(under!.fraction).toBeCloseTo(16.4 / 18, 4);

    for (const w of [17.9, 18.0, 18.1]) {
      const done = doseProgress({ connected: true, active: false, weightG: w, targetG: 18 });
      expect(done?.status).toBe("ready");
      expect(done?.label).toBe("Dose ready");
    }

    const over = doseProgress({ connected: true, active: false, weightG: 18.4, targetG: 18 });
    expect(over).toMatchObject({ status: "remove", reading: "18.4 / 18 g", label: "Remove 0.4 g", absDeltaG: 0.4, fraction: 1 });

    const half = doseProgress({ connected: true, active: false, weightG: 18.5, targetG: 18.5 });
    expect(half).toMatchObject({ status: "ready", reading: "18.5 / 18.5 g", label: "Dose ready" });
  });
});
