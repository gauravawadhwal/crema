import { describe, expect, it } from "vitest";
import {
  FLUSH_X5_EXPIRES_MS, FLUSH_X5_TITLE, findFlushX5, flushX5Load, flushX5Next, flushX5Outline, flushX5Progress, flushX5Record, isEspresso, isFlushX5,
} from "../server/control/index.js";
import { blindSim } from "../server/profiles/curve.js";

const x5 = flushX5Outline();
const coffee = { title: "Adaptive v2", beverage_type: "espresso", target_weight: 36, steps: [{ pump: "flow", flow: "4", seconds: "20" }] };
const at = "2026-01-01T08:00:00.000Z", t0 = Date.parse(at);

describe("finding the profile", () => {
  it("wants Decaid's title and the cleaning type", () => {
    expect(isFlushX5(x5)).toBe(true);
    expect(isFlushX5({ ...x5, title: "cleaning/forward flush X5" })).toBe(true);
    expect(isFlushX5({ ...x5, beverage_type: "espresso" })).toBe(false);
    expect(isFlushX5({ ...x5, title: "Cleaning/Forward flush" })).toBe(false);
    expect(isFlushX5(null)).toBe(false);
    expect(isEspresso(FLUSH_X5_TITLE)).toBe(false); // never counted as a coffee
  });
  it("prefers a visible one, falls back to a hidden one, and never uses a deleted or empty one", () => {
    const hidden = { id: "h", visibility: "hidden", profile: x5 }, visible = { id: "v", visibility: "visible", profile: x5 };
    expect(findFlushX5([hidden, visible])).toBe(visible);
    expect(findFlushX5([{ id: "c", visibility: "visible", profile: coffee }, hidden])).toBe(hidden);
    expect(findFlushX5([{ visibility: "deleted", profile: x5 }, { visibility: "visible", profile: { ...x5, steps: [] } }])).toBeNull();
  });
});

describe("the record of what to put back", () => {
  const workflow = { profile: coffee, context: { targetYield: 36, targetDoseWeight: 18, beanBatchId: "b1" } };
  it("keeps the profile and the two targets the flush zeroes", () => {
    const r = flushX5Record({ profile: x5, workflow, existing: null, now: at });
    expect(r).toMatchObject({ phase: "armed", armedAt: at, previous: { profile: coffee, context: { targetYield: 36, targetWaterVolume: null } } });
    expect(Object.keys(flushX5Load(x5).context).sort()).toEqual(Object.keys(r.previous!.context).sort());
    expect(flushX5Load(x5).context).toEqual({ targetYield: 0, targetWaterVolume: 0 });
  });
  it("never writes a null yield, which Decaid refuses", () => {
    expect(flushX5Record({ profile: x5, workflow: { profile: coffee, context: {} }, existing: null, now: at }).previous!.context).toEqual({ targetYield: 0, targetWaterVolume: null });
  });
  it("a second ×5 in a row still goes back to the coffee", () => {
    const first = flushX5Record({ profile: x5, workflow, existing: null, now: at });
    const again = flushX5Record({ profile: x5, workflow: { profile: x5, context: { targetYield: 0 } }, existing: { ...first, phase: "running" }, now: at });
    expect(again.phase).toBe("armed");
    expect(again.previous).toEqual(first.previous);
  });
  it("has nothing to go back to when another skin had loaded it, and ignores a stale record", () => {
    expect(flushX5Record({ profile: x5, workflow: { profile: x5 }, existing: null, now: at }).previous).toBeNull();
    const stale = { ...flushX5Record({ profile: x5, workflow, existing: null, now: at }) };
    const other = { ...coffee, title: "Londonium" };
    expect(flushX5Record({ profile: x5, workflow: { profile: other, context: { targetYield: 40 } }, existing: stale, now: at }).previous!.profile).toBe(other);
  });
});

describe("when the recipe goes back", () => {
  const base = { armedAt: at, endAt: null, now: t0, busy: false, linked: true };
  it("not while it runs, nor without a reading from the machine", () => {
    expect(flushX5Next({ ...base, endAt: t0 - 1, busy: true })).toEqual({ restore: false, waitMs: null });
    expect(flushX5Next({ ...base, endAt: t0 - 1, linked: false })).toMatchObject({ restore: false });
  });
  it("once Decaid has had time to close the run", () => {
    expect(flushX5Next({ ...base, endAt: t0 + 6000 })).toEqual({ restore: false, waitMs: 6000 });
    expect(flushX5Next({ ...base, endAt: t0 + 6000, now: t0 + 6000 })).toEqual({ restore: true });
  });
  it("after ten minutes if it was never started, whatever the clocks say", () => {
    expect(flushX5Next(base)).toEqual({ restore: false, waitMs: FLUSH_X5_EXPIRES_MS });
    expect(flushX5Next({ ...base, now: t0 + FLUSH_X5_EXPIRES_MS })).toEqual({ restore: true });
    expect(flushX5Next({ ...base, now: t0 - 3600_000 })).toEqual({ restore: false, waitMs: FLUSH_X5_EXPIRES_MS });
    expect(flushX5Next({ ...base, armedAt: "nonsense" })).toEqual({ restore: true });
  });
});

describe("progress and the simulated run", () => {
  const { steps } = flushX5Record({ profile: x5, workflow: {}, existing: null, now: at });
  it("counts pulses, not steps", () => {
    expect(flushX5Progress(steps, 0)).toMatchObject({ pulse: 1, pulses: 5, resting: false, totalS: 135 });
    expect(flushX5Progress(steps, 1)).toMatchObject({ pulse: 1, resting: true });
    expect(flushX5Progress(steps, 8)).toMatchObject({ pulse: 5, resting: false });
    expect(flushX5Progress(steps, 99).pulse).toBe(5);
    expect(flushX5Progress(steps, null).pulse).toBe(1);
  });
  it("reads tiny leftovers in a rest's pressure as zero", () => {
    const r = flushX5Record({ profile: { ...x5, steps: [{ pump: "pressure", pressure: "9.99" }, { pump: "pressure", pressure: "-3.8e-16" }, { pump: "flow", flow: "4", pressure: "0" }] }, workflow: {}, existing: null, now: at });
    expect(r.steps.map((s) => s.on)).toEqual([true, false, true]);
  });
  it("builds and drops pressure five times and puts nothing in the cup", () => {
    const sim = blindSim(x5);
    let rises = 0, high = false, s = sim.tick();
    while (!sim.done) { s = sim.tick(); if (!high && s.p > 7) { high = true; rises++; } if (high && s.p < 1) high = false; }
    expect(rises).toBe(5);
    expect(s.w).toBe(0);
    expect(Math.abs(s.t - 135)).toBeLessThan(2);
  });
});
