import { z } from "zod";
import { requestDecaid } from "../decaid.js";
import type { AppSettings } from "../shared/defaults.js";
import { formatReviewSource } from "../control/review-source.js";
import { isEspresso } from "../control/shot.js";
import { resolveGrinder } from "../shared/grinders.js";

// IDs are a single Decaid path segment. Never resolve a path supplied by the model.
export const ShotId = z.string().regex(/^[a-zA-Z0-9_:-][a-zA-Z0-9_:.-]{0,159}$/).refine(id => id !== "latest");
export const Tag = z.enum(["Sour", "Bitter", "Balanced", "Sweet", "Thin", "Harsh", "Heavy", "Fruity"]);
const Note = z.strictObject({ text: z.string().max(4000), tags: z.array(Tag).max(8).refine(tags => new Set(tags).size === tags.length) });
export const Edit = z.strictObject({ id: ShotId, before: Note, after: Note });

// Stored records span app versions and other Decaid clients: a bad optional field reads as missing.
const optional = <T extends z.ZodType>(schema: T) => schema.nullish().catch(undefined);
const text = optional(z.string());
const number = optional(z.union([z.number(), z.string().trim().min(1).transform(Number).pipe(z.number())]));
const Review = z.object({
  source: text, sourceDetails: optional(z.object({ provider: text, model: text, reasoningEffort: text })),
  coach: optional(z.object({
    headline: optional(z.object({ sentence: text })),
    recommendation: optional(z.object({ action: text })),
  })),
  curve: optional(z.object({ summary: text })),
  review: optional(z.object({ summary: text, nextShot: optional(z.object({ change: text })) })),
});
const Crema = z.object({
  review: optional(Review),
  tasteTags: optional(z.array(z.unknown()).transform(tags => tags.filter(tag => typeof tag === "string"))),
  sourBitter: number, body: number,
});
const Workflow = z.object({
  name: text, profile: optional(z.object({ title: text, target_weight: number })),
  context: optional(z.object({
    coffeeName: text, coffeeRoaster: text, beanBatchId: text, targetDoseWeight: number, targetYield: number,
    grinderSetting: optional(z.union([z.string(), z.number()])), grinderModel: text,
  })),
});
const Shot = z.object({
  id: ShotId, timestamp: z.string(), stopReason: text,
  workflow: optional(Workflow),
  annotations: optional(z.object({
    actualDoseWeight: number, actualYield: number, enjoyment: number, espressoNotes: text, stopReason: text,
    extras: optional(z.object({ crema: optional(Crema) })),
  })),
  measurements: optional(z.array(z.object({
    machine: optional(z.object({ timestamp: text, pressure: number, flow: number })),
    scale: optional(z.object({ weight: number })),
  }).catch({ machine: undefined, scale: undefined }))),
});
// Strict on everything a save replaces or merges, so unreadable stored data is never overwritten.
const Writable = z.object({
  annotations: z.object({
    espressoNotes: z.string().nullish(),
    extras: z.looseObject({ crema: z.looseObject({ tasteTags: z.array(z.string()).nullish() }).nullish() }).nullish(),
  }).nullish(),
});
const Summaries = z.object({ items: z.array(Shot.pick({ id: true, workflow: true })), total: number });
const Beans = z.array(z.object({ name: text, roaster: text, country: text, processing: text })
  .catch({ name: undefined, roaster: undefined, country: undefined, processing: undefined }));
const Settings = z.looseObject({ aiEnabled: z.boolean().optional() });

function describe(s: z.infer<typeof Shot>, live = false) {
  const ctx = s.workflow?.context;
  const a = s.annotations;
  const crema = a?.extras?.crema;
  const review = crema?.review;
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
    doseG: a?.actualDoseWeight ?? ctx?.targetDoseWeight, ...(live ? { doseIsTarget: a?.actualDoseWeight == null } : {}),
    yieldG: a?.actualYield ?? last?.weight,
    targetYieldG: ctx?.targetYield ?? s.workflow?.profile?.target_weight, seconds: last?.t, peakBar,
    stop: s.stopReason ?? a?.stopReason,
    curve: points.filter((p, i) => i % Math.ceil(points.length / 64) === 0 || p === last),
    review: review?.coach?.headline?.sentence ?? review?.curve?.summary ?? review?.review?.summary,
    author: formatReviewSource(review)?.text,
    suggestion: review?.coach?.recommendation?.action ?? review?.review?.nextShot?.change,
    enjoyment: a?.enjoyment, sourBitter: crema?.sourBitter, body: crema?.body,
    note: { text: a?.espressoNotes ?? "", tags: crema?.tasteTags ?? [] },
  };
}
export type Snapshot = Awaited<ReturnType<ReturnType<typeof shotStore>["snapshot"]>>;

export class VoiceError extends Error {
  constructor(readonly status: 403 | 409 | 422 | 502, message: string) { super(message); }
}

export function shotStore(url: string) {
  const base = url.replace(/\/+$/, "") + "/api/v1";
  async function get(path: string, optional = false, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(8000);
    const res = await requestDecaid(new URL(base + path), { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!res.ok) {
      await res.body?.cancel();
      if (optional && res.status === 404) return null;
      throw new Error("Decaid read failed");
    }
    return res.json();
  }
  async function shot(id: string, signal?: AbortSignal, live = false) {
    const raw = await get("/shots/" + encodeURIComponent(id), false, signal);
    const s = Shot.parse(raw);
    if (s.id !== id) throw new Error("Wrong shot");
    return { raw, view: describe(s, live) };
  }
  async function recent(limit: number, signal?: AbortSignal, live = false) {
    const ids: string[] = [];
    for (let offset = 0; ids.length < limit && offset < 1000;) {
      const { items, total } = Summaries.parse(await get("/shots?limit=50&offset=" + offset, false, signal));
      ids.push(...items.filter(s => isEspresso(s.workflow?.profile?.title ?? s.workflow?.name)).map(s => s.id));
      offset += items.length;
      if (!items.length || offset >= (total ?? 0)) break;
    }
    return Promise.all(ids.slice(0, limit).map(async id => (await shot(id, signal, live)).view));
  }

  // Serialize voice saves, including the fresh read. Other Decaid clients
  // can still race a PUT, so also reject stale notes shown in a confirmation sheet.
  let writes = Promise.resolve();
  async function save({ id, before, after }: z.infer<typeof Edit>) {
    const { raw, view: { note } } = await shot(id);
    const stored = Writable.safeParse(raw);
    if (!stored.success) throw new VoiceError(409, "This shot’s saved notes can’t be read, so voice won’t replace them.");
    if (note.text !== before.text || JSON.stringify(note.tags) !== JSON.stringify(before.tags)) {
      throw new VoiceError(409, "This shot’s notes changed. Refresh the shot and try again.");
    }
    const extras = stored.data.annotations?.extras ?? {};
    const annotations = {
      espressoNotes: after.text,
      extras: { ...extras, crema: { ...extras.crema, tasteTags: after.tags } },
    };
    const res = await requestDecaid(new URL(base + "/shots/" + encodeURIComponent(id)), {
      method: "PUT", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json" }, body: JSON.stringify({ annotations }),
    });
    await res.body?.cancel();
    if (!res.ok) throw new VoiceError(502, "Couldn’t save those notes in Decaid. Check the shot before retrying.");
  }
  async function requireAI(signal?: AbortSignal) {
    const settings = Settings.parse(await get("/store/crema/settings", true, signal) ?? {});
    if (settings.aiEnabled === false) throw new VoiceError(403, "AI is off in Crema Settings.");
    return settings;
  }
  // A persistent microphone needs an explicit, fresh opt-in. Keep the existing
  // default for one-shot voice calls on older installations.
  async function liveSettings(signal: AbortSignal) {
    const settings = Settings.parse(await get("/store/crema/settings", false, signal));
    if (settings.aiEnabled !== true) throw new VoiceError(403, "Turn AI on in Crema Settings to use live voice.");
    return settings;
  }
  return {
    recent, requireAI, liveSettings,
    edit(edit: z.infer<typeof Edit>) {
      const pending = writes.then(() => save(edit));
      writes = pending.catch(() => {});
      return pending;
    },
    async snapshot(liveSignal?: AbortSignal) {
      const settings = liveSignal ? await liveSettings(liveSignal) : await requireAI();
      const [shots, beans] = await Promise.all([recent(12, liveSignal, !!liveSignal), get("/beans?includeArchived=false", false, liveSignal)]);
      return { shots, beans: Beans.parse(beans).slice(0, 30), activeGrinder: resolveGrinder(settings as Partial<AppSettings>) };
    },
  };
}
