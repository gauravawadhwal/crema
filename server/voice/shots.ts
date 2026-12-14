import { z } from "zod";
import { formatReviewSource } from "../control/review-source.js";
import { resolveGrinder } from "../shared/grinders.js";

// IDs are a single Decaid path segment. Never resolve a path supplied by the model.
export const ShotId = z.string().regex(/^[a-zA-Z0-9_:-][a-zA-Z0-9_:.-]{0,159}$/).refine(id => id !== "latest");
export const Tag = z.enum(["Sour", "Bitter", "Balanced", "Sweet", "Thin", "Harsh", "Heavy", "Fruity"]);
const Note = z.strictObject({ text: z.string().max(4000), tags: z.array(Tag).max(8).refine(tags => new Set(tags).size === tags.length) });
export const Edit = z.strictObject({ id: ShotId, before: Note, after: Note });

const text = z.string().nullish();
const number = z.number().nullish();
const Review = z.object({
  source: text, sourceDetails: z.object({ provider: text, model: text, reasoningEffort: text }).nullish(),
  coach: z.object({
    headline: z.object({ sentence: text }).nullish(),
    recommendation: z.object({ action: text }).nullish(),
  }).nullish(),
  curve: z.object({ summary: text }).nullish(),
  review: z.object({ summary: text, nextShot: z.object({ change: text }).nullish() }).nullish(),
});
const Crema = z.looseObject({
  review: Review.nullish().catch(null), tasteTags: z.array(z.string()).nullish(),
  sourBitter: number, body: number,
});
const Shot = z.object({
  id: ShotId, timestamp: z.string(), stopReason: text,
  workflow: z.object({
    name: text, profile: z.object({ title: text, target_weight: number }).nullish(),
    context: z.object({
      coffeeName: text, coffeeRoaster: text, beanBatchId: text, targetDoseWeight: number, targetYield: number,
      grinderSetting: z.union([z.string(), z.number()]).nullish(), grinderModel: text,
    }).nullish(),
  }).nullish(),
  annotations: z.object({
    actualDoseWeight: number, actualYield: number, enjoyment: number, espressoNotes: text, stopReason: text,
    // Keep the raw extras for read/merge/write. Never serialize the projected review back to Decaid.
    extras: z.record(z.string(), z.unknown()).nullish(),
  }).nullish(),
  measurements: z.array(z.object({
    machine: z.object({ timestamp: text, pressure: number, flow: number }).nullish(),
    scale: z.object({ weight: number }).nullish(),
  })).nullish(),
});
const Beans = z.array(z.object({ name: text, roaster: text, country: text, processing: text }));
const Settings = z.object({
  aiEnabled: z.boolean().optional(), grinderId: text, grindStart: z.number().optional(), grindStep: z.number().optional(),
  grinders: z.record(z.string(), z.object({ name: z.string(), start: z.number(), step: z.number(), finer: z.enum(["lower", "higher"]) })).optional(),
});

function describe(s: z.infer<typeof Shot>) {
  const ctx = s.workflow?.context;
  const a = s.annotations;
  const crema = Crema.parse(a?.extras?.crema ?? {});
  const review = crema.review;
  const points: { t: number; pressure?: number | null; flow?: number | null; weight?: number | null }[] = [];
  let start: number | undefined, peakBar: number | null = null;
  for (const { machine, scale } of s.measurements ?? []) {
    const ms = Date.parse(machine?.timestamp ?? "");
    if (!Number.isFinite(ms)) continue;
    start ??= ms;
    const t = (ms - start) / 1000;
    if (t < (points.at(-1)?.t ?? 0)) continue;
    if (machine?.pressure != null) peakBar = Math.max(peakBar ?? machine.pressure, machine.pressure);
    if (t === points.at(-1)?.t) points.pop();
    points.push({ t, pressure: machine?.pressure, flow: machine?.flow, weight: scale?.weight });
  }
  const last = points.at(-1);
  return {
    id: s.id, timestamp: s.timestamp, coffee: ctx?.coffeeName, roaster: ctx?.coffeeRoaster, batch: ctx?.beanBatchId,
    profile: s.workflow?.profile?.title ?? s.workflow?.name, grinder: ctx?.grinderModel, grind: ctx?.grinderSetting,
    doseG: a?.actualDoseWeight ?? ctx?.targetDoseWeight, yieldG: a?.actualYield ?? last?.weight,
    targetYieldG: ctx?.targetYield ?? s.workflow?.profile?.target_weight, seconds: last?.t, peakBar,
    stop: s.stopReason ?? a?.stopReason,
    curve: points.filter((p, i) => i % Math.ceil(points.length / 64) === 0 || p === last),
    review: review?.coach?.headline?.sentence ?? review?.curve?.summary ?? review?.review?.summary,
    author: formatReviewSource(review)?.text,
    suggestion: review?.coach?.recommendation?.action ?? review?.review?.nextShot?.change,
    enjoyment: a?.enjoyment, sourBitter: crema.sourBitter, body: crema.body,
    note: { text: a?.espressoNotes ?? "", tags: crema.tasteTags ?? [] },
  };
}
export type Snapshot = Awaited<ReturnType<ReturnType<typeof shotStore>["snapshot"]>>;

export class VoiceError extends Error {
  constructor(readonly status: 403 | 409 | 422 | 502, message: string) { super(message); }
}

export function shotStore(url: string) {
  const base = url.replace(/\/+$/, "") + "/api/v1";
  async function get(path: string, optional = false) {
    const res = await fetch(base + path, { signal: AbortSignal.timeout(8000), redirect: "error" });
    if (optional && res.status === 404) return null;
    if (!res.ok) throw new Error("Decaid read failed");
    return res.json();
  }
  async function shot(id: string) {
    const s = Shot.parse(await get("/shots/" + encodeURIComponent(id)));
    if (s.id !== id) throw new Error("Wrong shot");
    return s;
  }
  async function recent(limit: number) {
    const page = z.object({ items: z.array(z.object({ id: ShotId })) }).parse(await get("/shots?limit=" + limit));
    return Promise.all(page.items.slice(0, limit).map(async ({ id }) => describe(await shot(id))));
  }

  // Serialize voice saves and Undo, including the fresh read. Other Decaid clients
  // can still race a PUT, so also reject stale notes shown in a confirmation sheet.
  let writes = Promise.resolve();
  async function save({ id, before, after }: z.infer<typeof Edit>) {
    const s = await shot(id);
    const { note } = describe(s);
    if (note.text !== before.text || JSON.stringify(note.tags) !== JSON.stringify(before.tags)) {
      throw new VoiceError(409, "This shot’s notes changed. Refresh the shot and try again.");
    }
    const extras = s.annotations?.extras ?? {};
    const annotations = {
      espressoNotes: after.text,
      extras: { ...extras, crema: { ...z.record(z.string(), z.unknown()).parse(extras.crema ?? {}), tasteTags: after.tags } },
    };
    const res = await fetch(base + "/shots/" + encodeURIComponent(id), {
      method: "PUT", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json" }, body: JSON.stringify({ annotations }),
    });
    await res.body?.cancel();
    if (!res.ok) throw new VoiceError(502, "Couldn’t save those notes in Decaid. Check the shot before retrying.");
  }
  return {
    recent,
    edit(edit: z.infer<typeof Edit>) {
      const pending = writes.then(() => save(edit));
      writes = pending.catch(() => {});
      return pending;
    },
    async snapshot() {
      const settings = Settings.parse(await get("/store/crema/settings", true) ?? {});
      if (settings.aiEnabled === false) throw new VoiceError(403, "AI is off in Crema Settings.");
      const [shots, beans] = await Promise.all([recent(12), get("/beans?includeArchived=false")]);
      return { shots, beans: Beans.parse(beans).slice(0, 30), activeGrinder: resolveGrinder(settings) };
    },
  };
}
