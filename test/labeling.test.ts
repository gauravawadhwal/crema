import { mkdtempSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { StructuredRequest } from "../server/llm/types.js";
import type { CliPin } from "../evals/lib/iteration/providers.js";
import { capture } from "../evals/label/capture.js";
import { fixtureReviews, fixtureSnapshot } from "../evals/label/fixtures/prepare.js";
import { buildRequests, reviewableDataset, sampleShots } from "../evals/label/requests.js";
import { LabelStore, exportLabels, makePanel, shuffled, summarize } from "../evals/label/labels.js";
import { ReviewRun, type Windows } from "../evals/label/runner.js";
import { lockWriter } from "../evals/label/files.js";

const folders: string[] = [];
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "crema-label-test-"));
  folders.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("read-only requests", () => {
  it("pages every shot and fetches details only by GET", async () => {
    const sample = fixtureSnapshot();
    const shots = Array.from({ length: 41 }, (_, i) => ({ ...sample.summaries[0], id: String(i) }));
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.method).toBe("GET");
      const path = url as URL;
      if (path.pathname === "/api/v1/shots") {
        const offset = Number(path.searchParams.get("offset"));
        return Response.json({ items: shots.slice(offset, offset + 20), total: shots.length, offset });
      }
      if (path.pathname.startsWith("/api/v1/shots/")) return Response.json(shots[Number(path.pathname.split("/").at(-1))]);
      if (path.pathname === "/api/v1/store/crema") return Response.json({ "bean%3Atest": { finished: true } });
      if (path.pathname === "/api/v1/profiles") return Response.json(sample.profiles);
      if (path.pathname === "/api/v1/beans") return Response.json(sample.beans);
      if (path.pathname === "/api/v1/beans/fixture-bean/batches") return Response.json(sample.batches["fixture-bean"]);
      return new Response(null, { status: 500 });
    });
    const result = await capture("http://decaid.invalid", fetcher);
    expect(result.summaries).toHaveLength(41);
    expect(Object.keys(result.shots)).toHaveLength(41);
    expect(result.store["bean:test"]).toEqual({ finished: true });
    expect(fetcher.mock.calls.filter(([url]) => (url as URL).pathname === "/api/v1/shots")
      .map(([url]) => (url as URL).searchParams.get("offset"))).toEqual(["0", "20", "40"]);
  });

  it("captures the skin wire payload with recorded grind, prior bag history and taste", async () => {
    const snapshot = fixtureSnapshot();
    snapshot.shots["fixture-shot-2"]!.measurements = [];
    const data = await buildRequests(snapshot);
    expect(data.skipped).toEqual([{ id: "fixture-shot-2", reason: "Too few recorded samples" }]);
    const first = data.usable[0].request;
    expect(first).toMatchObject({
      grinderSetting: "4.2", doseG: 18, yieldG: 37.5, targetTimeS: [25, 35],
      timeBasis: "recorded", notes: "Sweet\nCocoa finish and a little citrus.",
      feedback: { sourBitter: null, body: null, enjoyment: 8, notes: null },
      bean: { name: { value: "House blend" }, roastDate: { value: "2025-12-29" } },
      profile: { title: "Synthetic house espresso" },
      history: [{ durationS: null }, { durationS: expect.any(Number), trace: expect.any(Object) }],
    });
    expect(first.points[0]).toMatchObject({ t: 0, p: 0.5, f: 3, scaleSampleS: 0, scaleAgeS: 0 });
  });

  it("removes captured entries that cannot trigger a mechanical model review", async () => {
    const original = await buildRequests(fixtureSnapshot());
    const fixture = original.usable[0];
    const noTelemetry = { ...fixture,
      shot: { ...fixture.shot, id: "low-signal" },
      request: { ...fixture.request, points: [] },
    };
    const captured = { ...original, usable: [...original.usable, noTelemetry], sampled: [...original.sampled, "low-signal"] };
    const report = reviewableDataset(captured);
    expect(report.usable).toEqual(original.usable);
    expect(report.sampled).toEqual(original.sampled);
    expect(report.skipped).toEqual([{ id: "low-signal", reason: "No mechanical review evidence" }]);
  });

  it("samples deterministically across dates and keeps tasted shots", async () => {
    const fixture = (await buildRequests(fixtureSnapshot())).usable[0];
    const rows = Array.from({ length: 70 }, (_, i) => ({ ...fixture, shot: { ...fixture.shot, id: String(i),
      timestamp: new Date(Date.UTC(2025, 0, i + 1)).toISOString(), profile: `Profile ${i % 5}`,
      grinder: i < 8 ? "Alternate 4.2" : "4.2", tasteNotes: i % 10 === 0 ? "Sweet" : null } }));
    const picked = sampleShots(rows);
    expect(picked).toHaveLength(40);
    expect(picked).toEqual(sampleShots(rows));
    expect(picked).toEqual(expect.arrayContaining(["0", "10", "20", "30", "40", "50", "60"]));
  });
});

describe("resumable writer", () => {
  type Meter = Parameters<Parameters<ReviewRun["review"]>[3]>[0];
  const pin = { provider: "codex-cli", model: "gpt-6.1-terra", effort: "medium", tier: "standard",
    binary: "/test", cliVersion: "fixture 1", maxCallTokens: 10_000 } satisfies CliPin;
  it("counts a timeout, saves the next answer, resumes without a call and enforces the ceiling", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = directory();
    const dataset = await buildRequests(fixtureSnapshot());
    let calls = 0;
    const build = (meter: Meter) => ({
      id: pin.provider, model: pin.model, billing: "fixture",
      async structured<T extends z.ZodType>(req: StructuredRequest<T>) {
        const value = await meter.call("codex", 1, async () => {
          if (++calls === 1) throw new Error("Subprocess timed out");
          return { value: { raw: { rewrites: [{ slot: "headline", text: "Fixture review", evidenceIds: [] }] },
            usage: { inputTokens: 11, outputTokens: 5 } }, tokens: 16 };
        });
        req.onUsage?.(value.usage);
        return req.schema.parse(value.raw);
      },
    });
    let runner = new ReviewRun(dir, "fixture", dataset);
    const result = await runner.review(dataset.usable[1], "terra", pin, build, 1);
    expect(result).toBeNull();
    expect(calls).toBe(1);
    runner = new ReviewRun(dir, "fixture", dataset);
    const ready = await runner.review(dataset.usable[1], "terra", pin, build, 2);
    expect(ready).toMatchObject({ status: "ready", stages: [{ attempts: 2, usage: { inputTokens: 11 } }] });
    runner = new ReviewRun(dir, "fixture", dataset);
    expect(await runner.review(dataset.usable[1], "terra", pin, build, 2)).toEqual(ready);
    expect(await runner.review(dataset.usable[2], "terra", pin, build, 2)).toBeNull();
    expect(calls).toBe(2);
    expect(runner.attempts("codex")).toBe(2);
  });
  it("replays the saved curve stage when the taste stage resumes separately", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = directory();
    const dataset = await buildRequests(fixtureSnapshot());
    const calls: string[] = [];
    const build = (meter: Meter) => ({
      id: pin.provider, model: pin.model, billing: "fixture",
      async structured<T extends z.ZodType>(req: StructuredRequest<T>) {
        const value = await meter.call("codex", 1, async () => {
          calls.push(req.schemaName);
          const raw = req.schemaName === "CurveNarrative"
            ? { rewrites: [{ slot: "headline", text: "Fixture review", evidenceIds: [] }] }
            : { report: null };
          return { value: { raw, usage: { inputTokens: 4, outputTokens: 1 } }, tokens: 5 };
        });
        req.onUsage?.(value.usage);
        return req.schema.parse(value.raw);
      },
    });
    const record = dataset.usable[0];
    const first = new ReviewRun(dir, "fixture", dataset);
    expect(await first.review(record, "terra", pin, build, 1)).toBeNull();
    expect(calls).toEqual(["CurveNarrative"]);
    const resumed = new ReviewRun(dir, "fixture", dataset);
    const answer = await resumed.review(record, "terra", pin, build, 2);
    expect(answer?.status).toBe("ready");
    expect(answer?.stages.map(stage => [stage.stage, stage.attempts])).toEqual([["CurveNarrative", 1], ["ReviewNotes", 1]]);
    expect(calls).toEqual(["CurveNarrative", "ReviewNotes"]);
  });
  it("resumes an authorized Claude budget in a fresh quota window, retrying only missing reviews", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = directory();
    const dataset = await buildRequests(fixtureSnapshot());
    const claude = { ...pin, provider: "claude-cli", model: "sonnet" } satisfies CliPin;
    let calls = 0;
    const provider = (meter: Meter) => ({
      id: claude.provider, model: claude.model, billing: "fixture",
      async structured<T extends z.ZodType>(req: StructuredRequest<T>) {
        const value = await meter.call("claude", 1, async () => {
          calls++;
          if (calls <= 2) throw new Error("Subprocess timed out");
          return { value: { raw: { rewrites: [{ slot: "headline", text: "Fixture review", evidenceIds: [] }] } }, tokens: 1 };
        });
        return req.schema.parse(value.raw);
      },
    });
    const windows = (resetsAt: string, percentRemaining = 100, sessionRemaining = 70): Windows => [
      { id: "five_hour", kind: "session", percentRemaining: sessionRemaining, resetsAt },
      { id: "seven_day", kind: "weekly", percentRemaining, resetsAt },
    ];
    const lastWeek = windows("2099-12-01T00:00:00Z");
    const newWeek = windows("2099-12-08T00:00:00Z");
    let runner = new ReviewRun(dir, "fixture", dataset);
    runner.quota("claude", lastWeek);
    const incomplete = dataset.usable[1];
    const complete = dataset.usable[2];
    expect((await runner.review(incomplete, "sonnet", claude, provider))?.status).toBe("unavailable");
    expect((await runner.review(complete, "sonnet", claude, provider))?.status).toBe("ready");
    expect(() => runner.quota("claude", newWeek)).toThrow("Weekly quota window changed");
    const budget = { id: "approved", priorCalls: 3, additionalCalls: 1, sessionFloor: 20 };
    runner.useClaudeContinuation(budget);
    expect(runner.claudeFinished(complete.shot.id, "sonnet")).toBe(true);
    expect(runner.claudeFinished(incomplete.shot.id, "sonnet")).toBe(false);
    runner.quota("claude", newWeek);
    expect((await runner.review(incomplete, "sonnet", claude, provider))?.status).toBe("ready");
    expect(calls).toBe(4);
    runner = new ReviewRun(dir, "fixture", dataset);
    expect(() => runner.quota("claude", newWeek)).toThrow("Supply the authorized Claude continuation");
    runner.useClaudeContinuation(budget);
    expect(runner.ceiling("claude")).toBe(4);
    expect((await runner.review(incomplete, "sonnet", claude, provider))?.status).toBe("ready");
    expect(await runner.review(dataset.usable[0], "sonnet", claude, provider)).toBeNull();
    expect(calls).toBe(4);
    expect(() => runner.quota("claude", windows(newWeek[0].resetsAt!, 98, 20))).toThrow("Quota ceiling or reserve reached");
  });
});

describe("label persistence and export", () => {
  it("keeps an exclusive writer lock", () => {
    const lock = join(directory(), "journal.lock");
    const release = lockWriter(lock);
    expect(() => lockWriter(lock)).toThrow("already has an active writer");
    release();
    lockWriter(lock)();
  });

  it("stably randomizes all five letters and separates the mapping from the journal", async () => {
    const dir = directory();
    const data = await buildRequests(fixtureSnapshot());
    const reviews = fixtureReviews(data);
    const first = makePanel(dir, data, reviews);
    expect(makePanel(dir, data, [...reviews].reverse()).mapping).toEqual(first.mapping);
    expect(Object.values(first.mapping).every(row => Object.keys(row).length === 5)).toBe(true);
    expect(shuffled("seed", "id", ["a", "b", "c", "d", "e"])).toEqual(shuffled("seed", "id", ["e", "d", "c", "b", "a"]));
    expect(new Set(Array.from({ length: 20 }, (_, i) => shuffled("seed", String(i), ["a", "b", "c", "d", "e"]).join())).size).toBeGreaterThan(5);
  });

  it("recovers from a torn write, deduplicates, rejects conflicts and exports preferences from submitted drafts", async () => {
    const dir = directory();
    const data = await buildRequests(fixtureSnapshot());
    const panel = makePanel(dir, data, fixtureReviews(data));
    const shotId = panel.shots[0].id;
    let store = new LabelStore(dir, panel.mapping);
    const edit = (id: string, action: Parameters<LabelStore["apply"]>[3]) => store.apply(id, shotId, store.get(shotId).revision, action);
    const card = { thumb: "up", tags: ["Good insight"], note: "Useful", rank: null, tied: false } as const;
    edit("1", { type: "choose", value: "A" });
    edit("2", { type: "card", letter: "A", value: { ...card, tags: [...card.tags] } });
    edit("3", { type: "note", value: "Shot note" });
    expect(() => store.apply("conflict", shotId, 0, { type: "skip" })).toThrow("another tab");
    expect(edit("3", { type: "note", value: "Shot note" }).revision).toBe(3);
    expect(exportLabels(panel, store).reviews).toHaveLength(0);
    appendFileSync(store.path, '{"torn":');
    store = new LabelStore(dir, panel.mapping);
    expect(store.resume).toBe(shotId);
    expect(edit("4", { type: "submit" }).label.revealed).toBe(true);
    store = new LabelStore(dir, panel.mapping);
    const exported = exportLabels(panel, store);
    expect(exported.preferences).toHaveLength(4);
    expect(exported.preferences[0].leftReviewId).toBe(panel.mapping[shotId].A);
    expect(exported.reviews.find(row => row.reviewId === panel.mapping[shotId].A)).toMatchObject({ thumb: "up", note: "Useful" });
    expect(summarize(panel, store).models[0]).toMatchObject({ wins: 1, tags: { "Good insight": 1 } });
    expect(readFileSync(store.path, "utf8")).not.toContain("fixture-terra");
    expect(edit("5", { type: "undo" }).label).toMatchObject({ status: "draft", revealed: true, note: "Shot note" });
    expect(edit("6", { type: "undo" }).label.note).toBe("");
  });

  it("exports a tie with comparisons to the remaining cards and none-good without pairs", async () => {
    const dir = directory();
    const data = await buildRequests(fixtureSnapshot());
    const panel = makePanel(dir, data, fixtureReviews(data));
    const store = new LabelStore(dir, panel.mapping);
    const [tied, rejected] = panel.shots;
    let id = 0;
    const edit = (shot: string, action: Parameters<LabelStore["apply"]>[3]) =>
      store.apply(String(++id), shot, store.get(shot).revision, action);
    edit(tied.id, { type: "choose", value: "tie" });
    expect(() => edit(tied.id, { type: "submit" })).toThrow("at least two");
    for (const letter of ["A", "E"] as const) edit(tied.id, { type: "card", letter,
      value: { thumb: null, tags: [], note: "", rank: null, tied: true } });
    edit(tied.id, { type: "submit" });
    edit(rejected.id, { type: "choose", value: "none" });
    edit(rejected.id, { type: "submit" });
    const result = exportLabels(panel, store);
    expect(result.preferences).toHaveLength(7);
    expect(result.preferences.filter(row => row.preference === "tie")).toHaveLength(1);
    expect(result.shots.map(row => row.decision)).toEqual(["tie", "none_good"]);
  });
});
