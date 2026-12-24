import { describe, expect, it } from "vitest";
import {
  INITIAL_SHOT_SAVE, SHOT_SAVE_MS, saveFrame, saveFrameLost, saveShotEnd, saveShotStart, saveUnknown, shotSaving, type ShotSave,
} from "../server/control/index.js";

const now = 1_000_000;
const frames = (s: ShotSave, ...states: string[]) => states.reduce(saveFrame, s);
/** Decaid's stream through a shot, up to the machine's stop. */
const poured = frames(saveShotStart(frames(INITIAL_SHOT_SAVE, "idle")), "preheating", "pouring");

describe("waiting for Decaid to save a shot", () => {
  it("waits from the stop until Decaid says it has closed the shot", () => {
    const ended = saveShotEnd(poured, now);
    expect(shotSaving(ended, now)).toBe(true);
    expect(shotSaving(frames(ended, "stopping"), now + 3000)).toBe(true);
    expect(shotSaving(frames(ended, "stopping", "finished"), now + 3000)).toBe(false);
  });
  it("doesn't wait when Decaid closed the shot before the reading that shows the stop", () => {
    expect(shotSaving(saveShotEnd(frames(poured, "stopping", "finished", "idle"), now), now)).toBe(false);
  });
  it("gives up after the limit, which is longer than Decaid's own 4 s", () => {
    const ended = saveShotEnd(poured, now);
    expect(SHOT_SAVE_MS).toBeGreaterThan(4000);
    expect(shotSaving(ended, now + SHOT_SAVE_MS - 1)).toBe(true);
    expect(shotSaving(ended, now + SHOT_SAVE_MS)).toBe(false);
    expect(shotSaving(ended, now - 3_600_000)).toBe(false); // the tablet's clock was set back
  });
  it("without the stream, or when it never mentioned this shot, waits the whole time", () => {
    expect(shotSaving(saveShotEnd(saveShotStart(INITIAL_SHOT_SAVE), now), now + 5000)).toBe(true);
    expect(shotSaving(saveShotEnd(saveShotStart(frames(INITIAL_SHOT_SAVE, "idle")), now), now + 5000)).toBe(true);
  });
  it("doesn't trust what the stream said before it dropped", () => {
    const lost = saveFrameLost(frames(poured, "stopping", "finished"));
    expect(shotSaving(saveShotEnd(lost, now), now)).toBe(true);
    // It reconnects and sends the current state: closed.
    expect(shotSaving(frames(saveShotEnd(lost, now), "idle"), now)).toBe(false);
  });
  it("a shot that starts while the last one is being saved has its own wait", () => {
    const second = saveShotStart(frames(saveShotEnd(poured, now), "stopping"));
    expect(shotSaving(second, now + 100)).toBe(false); // a running shot holds loads by itself
    const both = frames(second, "finished", "idle", "preheating", "pouring");
    expect(shotSaving(saveShotEnd(both, now + 9000), now + 9000)).toBe(true);
  });
  it("Crema opened just after a shot: waits, unless Decaid says nothing is open", () => {
    expect(shotSaving(saveUnknown(INITIAL_SHOT_SAVE, now), now)).toBe(true);
    expect(shotSaving(frames(saveUnknown(INITIAL_SHOT_SAVE, now), "stopping"), now)).toBe(true);
    expect(shotSaving(frames(saveUnknown(INITIAL_SHOT_SAVE, now), "idle"), now)).toBe(false);
    expect(shotSaving(saveUnknown(frames(INITIAL_SHOT_SAVE, "idle"), now), now)).toBe(false);
  });
  it("the demo's shot is saved by the time it ends", () => {
    expect(shotSaving(saveShotEnd(saveShotStart(INITIAL_SHOT_SAVE), now, true), now)).toBe(false);
  });
  it("ignores a frame it doesn't know", () => {
    const ended = saveShotEnd(poured, now);
    expect(saveFrame(ended, "somethingNew")).toBe(ended);
    expect(saveFrame(ended, undefined)).toBe(ended);
  });
});
