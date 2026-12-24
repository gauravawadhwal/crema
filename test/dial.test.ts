import { describe, expect, it } from "vitest";
import { mockBean } from "../server/llm/mock.js";
import type { ProviderChain } from "../server/llm/index.js";
import { CATALOG, findProfile } from "../server/profiles/catalog.js";
import { dialSignals, dialTarget, readPace } from "../server/profiles/dial.js";
import { rankProfiles } from "../server/profiles/match.js";
import { rulesDialIn, rulesRecipe, toPastShot, volumeStop, type PastShot } from "../server/recommend/index.js";
import type { Recipe } from "../server/schema.js";

const base = rulesRecipe({ bean: mockBean("light") });
const recipeFor = (title: string): Recipe => {
  const p = findProfile(title)!;
  return { ...base, profileTitle: p.title, doseG: p.recipe.doseG, yieldG: p.recipe.yieldG, tempC: p.recipe.tempC, targetTimeS: [...p.recipe.timeS] };
};
const taste = (sourBitter: number, body = 0) => ({ sourBitter, body, enjoyment: sourBitter ? 5 : 9, notes: null });
const advise = (title: string, sourBitter: number, shot: Partial<PastShot>, body = 0) => rulesDialIn(taste(sourBitter, body), { timestamp: "", ...shot }, recipeFor(title));

describe("dial-in by the profile's own signal", () => {
  it("never re-grinds a balanced shot for its time", () => {
    for (const p of CATALOG) for (const timeS of [5, 20, 90]) {
      const advice = advise(p.title, 0, { timeS });
      expect(advice, `${p.title} at ${timeS} s`).toMatchObject({ grindDelta: "same", yieldDeltaG: 0 });
      expect(advice.change).toMatch(/Keep/);
    }
    // Body can still be adjusted, by yield.
    expect(advise("Londonium", 0, { timeS: 20 }, -1)).toMatchObject({ grindDelta: "same", yieldDeltaG: -3 });
  });

  it("corrects taste with yield once the end flow is where the author wants it", () => {
    expect(advise("Extractamundo Dos!", -1, { timeS: 13, endFlowMlS: 3.4 })).toMatchObject({ grindDelta: "same", yieldDeltaG: 3 });
    expect(advise("Extractamundo Dos!", 2, { timeS: 50, endFlowMlS: 3.4 })).toMatchObject({ grindDelta: "same", yieldDeltaG: -5 });
  });

  it("fixes the grind first when the flow is out of range", () => {
    expect(advise("Extractamundo Dos!", -1, { timeS: 25, endFlowMlS: 5.5 }).grindDelta).toBe("much-finer");
    expect(advise("Extractamundo Dos!", 1, { timeS: 25, endFlowMlS: 1.5 }).grindDelta).toBe("much-coarser");
    // The fallback trickle of the Adaptive Allongé means the grind is too fine, whatever the taste.
    expect(advise("Gagné/Adaptive Allongé 94C v1.0", -1, { timeS: 60, endFlowMlS: 1 }).grindDelta).toBe("coarser");
  });

  it("reads pressure the right way round, and catches a choked shot at the pressure cap", () => {
    expect(advise("Adaptive v2", -1, { timeS: 32, peakPressureBar: 6 }).grindDelta).toBe("much-finer");
    expect(advise("D-Flow / default", 1, { timeS: 32, peakPressureBar: 9 }).grindDelta).toBe("much-coarser");
    expect(advise("Adaptive v2", -1, { timeS: 60, peakPressureBar: 8.8 }).grindDelta).toBe("coarser");
  });

  it("moves toward range gently when taste points the other way", () => {
    expect(advise("Londonium", 1, { timeS: 22 }).grindDelta).toBe("finer");
    expect(advise("Adaptive v2", -1, { timeS: 42 }).grindDelta).toBe("coarser");
  });

  it("falls back to time, then to taste, when the signal wasn't recorded", () => {
    expect(advise("Extractamundo Dos!", -1, { timeS: 10 }).grindDelta).toBe("much-finer");
    expect(advise("Extractamundo Dos!", -1, {}).grindDelta).toBe("finer");
    expect(advise("Londonium", 1, {}).grindDelta).toBe("coarser");
  });

  it("dials the time-steered easy bloom by ratio", () => {
    expect(advise("Easy blooming - active pressure decline", -1, { timeS: 35 })).toMatchObject({ grindDelta: "same", yieldDeltaG: 3 });
  });

  it("uses time and grind for a profile outside the guide", () => {
    expect(dialTarget(findProfile("Somebody's own profile"))).toEqual({ signal: "time", first: "grind" });
  });

  it("changes one thing at a time", () => {
    for (const p of CATALOG) for (const sb of [-2, -1, 0, 1, 2]) for (const body of [-2, 0, 2]) for (const shot of [{ timeS: 10 }, { timeS: 35, endFlowMlS: 3, peakPressureBar: 8, dripsG: 8 }, { timeS: 90, endFlowMlS: 0.5 }]) {
      const a = advise(p.title, sb, shot, body);
      expect([a.grindDelta !== "same", a.yieldDeltaG !== 0, a.tempDeltaC !== 0].filter(Boolean).length).toBeLessThanOrEqual(1);
    }
  });
});

describe("dial signals from a Decaid record", () => {
  const T0 = Date.parse("2026-11-05T08:00:00Z");
  const sample = (t: number, flow: number, pressure: number, over: { substate?: string; frame?: number; weight?: number } = {}) => ({
    machine: { timestamp: new Date(T0 + t * 1000).toISOString(), flow, pressure, profileFrame: over.frame ?? 0, state: { state: "espresso", substate: over.substate ?? "pouring" } },
    ...(over.weight != null ? { scale: { weight: over.weight } } : {}),
  });

  it("measures the end of the pour, not the tail after the stop", () => {
    const shot = [...Array.from({ length: 20 }, (_, t) => sample(t, t < 16 ? 2 : 3.5, t === 8 ? 6.2 : 5)), ...[20, 21, 22].map((t) => sample(t, 0, 0.1, { substate: "pouringDone" }))];
    expect(dialSignals(shot)).toEqual({ endFlowMlS: 3.5, peakPressureBar: 6.2 });
  });

  it("reads the drips just before the ramp, only for profiles steered by them", () => {
    const shot = Array.from({ length: 40 }, (_, t) => sample(t, 2, 3, { frame: t < 5 ? 1 : t < 30 ? 2 : 3, weight: t < 20 ? 0 : t < 30 ? 7.6 : 7.6 + t - 29 }));
    expect(dialSignals(shot, "Blooming Espresso").dripsG).toBe(7.6);
    expect(dialSignals(shot, "Londonium")).not.toHaveProperty("dripsG");
    expect(dialSignals(shot.map(({ scale: _s, ...rest }) => rest), "Blooming Espresso")).not.toHaveProperty("dripsG");
  });

  it("leaves out what a short or empty record can't show", () => {
    expect(dialSignals(undefined)).toEqual({});
    expect(dialSignals([sample(0, 2, 5), sample(1, 2, 5)])).toEqual({});
    expect(dialSignals([null, {}, { machine: {} }] as unknown[])).toEqual({});
  });

  it("reaches the shot summary the rules and the AI get", () => {
    const past = toPastShot({ timestamp: "x", workflow: { profile: { title: "Extractamundo Dos!" } }, measurements: Array.from({ length: 21 }, (_, t) => sample(t, 3.4, 5)) });
    expect(past).toMatchObject({ timeS: 20, endFlowMlS: 3.4, peakPressureBar: 5 });
    expect(rulesDialIn(taste(0), past, recipeFor("Extractamundo Dos!")).change).toMatch(/Keep/);
  });

  it("gives a reason with the reading in it", () => {
    const dial = findProfile("Extractamundo Dos!")!.dial!;
    expect(readPace(dial, { endFlowMlS: 6 }, [15, 35])).toEqual({ pace: "open", because: "Ended at 6 ml/s against 3–3.8" });
  });
});

describe("stop by volume without a scale", () => {
  it("follows the yield by the amount it moved", () => {
    expect(volumeStop({ target_weight: "36.0", target_volume: "36.0" }, 50)).toBe(50);
    expect(volumeStop({ target_weight: 36, target_volume: 37 }, 30)).toBe(31);
    expect(volumeStop({ target_weight: 135, target_volume: 180 }, 90)).toBe(135);
  });
  it("leaves the profile's own stop alone when nothing needs to move", () => {
    expect(volumeStop({ target_weight: 36, target_volume: 36 }, 36)).toBeNull();
    expect(volumeStop({ target_weight: 36, target_volume: "0.0" }, 50)).toBeNull();
    expect(volumeStop({ target_weight: 0, target_volume: 100 }, 50)).toBeNull();
    expect(volumeStop({ target_weight: 36, target_volume: 36 }, 0)).toBeNull();
    expect(volumeStop({}, 40)).toBeNull();
  });
});

describe("the profile guide", () => {
  it("finds a profile by another title for the same steps, without listing it twice", () => {
    expect(findProfile("damian's lrv2")?.title).toBe("Londonium");
    const names = CATALOG.flatMap((p) => [p.title, ...(p.aliases ?? [])]).map((t) => t.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
  });
  it("has sane dial targets", () => {
    for (const p of CATALOG) if (p.dial && p.dial.signal !== "time") expect(p.dial.range[0], p.title).toBeLessThan(p.dial.range[1]);
  });
  it("doesn't let a few favourites win for every coffee", () => {
    const roasts = ["light", "medium-light", "medium", "medium-dark", "dark"] as const;
    const notes = [["strawberry", "peach"], ["jasmine", "bergamot"], ["milk chocolate", "hazelnut"], ["cherry", "brown sugar"]];
    const first = new Map<string, number>();
    for (const roast of roasts) for (const n of notes) for (const drink of ["milk", "straight", "both"] as const) {
      const bean = { ...mockBean("light"), roastLevel: { value: roast, source: "web" as const }, tastingNotes: { value: n, source: "web" as const } };
      const { title } = rankProfiles(bean, { drink, hasScale: true })[0];
      first.set(title, (first.get(title) ?? 0) + 1);
    }
    const topThree = [...first.values()].sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
    expect(topThree / 60).toBeLessThan(0.75);
  });
});

describe("the AI prompts", () => {
  it("carry the signal to steer by", async () => {
    const { dialInWithSource, recommend } = await import("../server/recommend/index.js");
    const prompts: string[] = [];
    const chain = { structuredWithProvider: async (r: { prompt: string }) => { prompts.push(r.prompt); throw new Error("captured"); } } as unknown as ProviderChain;
    const bean = mockBean("light");
    const recipe = recipeFor("Extractamundo Dos!");
    await recommend(chain, { bean });
    await dialInWithSource(chain, { bean, recipe, shot: { timestamp: "", timeS: 20, endFlowMlS: 3.2 }, feedback: taste(-1) });
    expect(prompts[0]).toContain('"steerBy"');
    expect(JSON.parse(prompts[1])).toMatchObject({ steerBy: { signal: "endFlow", target: [3, 3.8], correctTasteWith: "yield" }, shot: { endFlowMlS: 3.2 } });
  });
});
