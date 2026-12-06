import { readFileSync } from "node:fs";
import vm from "node:vm";
import { ReviewBody } from "../../server/schema.js";
import { buildReviewEvidence, fullReviewTrace } from "../../server/recommend/review-evidence.js";

const skinApp = readFileSync(new URL("../../skin/app.js", import.meta.url), "utf8");
const engine = readFileSync(new URL("../../skin/engine.js", import.meta.url), "utf8");
const boot = /\bboot\(\);\s*$/;
if (!boot.test(skinApp)) throw new Error("The skin entry point changed. Update offline review capture.");

export interface DecaidShot {
  id: string;
  timestamp: string;
  workflow?: {
    name?: string;
    profile?: { title?: string; beverage_type?: string };
    context?: { beanId?: string; beanBatchId?: string; grinderSetting?: string };
  };
  annotations?: {
    enjoyment?: number;
    espressoNotes?: string;
    extras?: { crema?: { tasteTags?: string[]; sourBitter?: number; body?: number } };
  };
  measurements?: unknown[];
}

export interface Snapshot {
  summaries: DecaidShot[];
  shots: Record<string, DecaidShot | null>;
  store: Record<string, unknown>;
  profiles: unknown[];
  beans: { id: string }[];
  batches: Record<string, { id: string; beanId: string }[]>;
  batchesById: Record<string, { id: string; beanId: string } | null>;
}

export interface LabelShot {
  id: string;
  timestamp: string;
  profile: string;
  grinder: string | null;
  doseG: number | null;
  yieldG: number | null;
  timeS: number | null;
  tasteNotes: string | null;
  feedback: ReviewBody["feedback"];
  points: { t: number; p: number | null; f: number | null }[];
}

export interface RequestRecord {
  shot: LabelShot;
  request: ReviewBody;
}

export interface Dataset {
  version: 1;
  exported: number;
  skipped: { id: string; reason: string }[];
  usable: RequestRecord[];
  sampled: string[];
}

const stopped = new Error("Offline annotation");
const asJson = (value: unknown, status = 200) => Response.json(value, { status });

const noMechanicalEvidence = "No mechanical review evidence";
function supportsModelReview({ fullTrace, ...input }: ReviewBody) {
  const { enoughTelemetry, observedWindows } =
    buildReviewEvidence(input, fullTrace ?? fullReviewTrace(input)).analysis.metrics;
  return enoughTelemetry || observedWindows > 0;
}

/** Keep finished slots and fill gaps in captures made before eligibility was checked. */
export function reviewableDataset(dataset: Dataset): Dataset {
  const usable: RequestRecord[] = [];
  const newlySkipped: Dataset["skipped"] = [];
  for (const record of dataset.usable) {
    if (supportsModelReview(record.request)) usable.push(record);
    else newlySkipped.push({ id: record.shot.id, reason: noMechanicalEvidence });
  }
  if (!newlySkipped.length) return dataset;
  const sampled = sampleShots(usable, 40, new Set(dataset.sampled));
  return { ...dataset, usable, sampled, skipped: [...dataset.skipped, ...newlySkipped] };
}

export async function buildRequests(snapshot: Snapshot): Promise<Dataset> {
  let payload: string | null = null;
  const fetchSnapshot = async (address: string, init: RequestInit) => {
    const url = new URL(address);
    const { origin, pathname, searchParams } = url;
    if (origin === "http://crema.invalid" && pathname === "/api/review" && init.method === "POST" && typeof init.body === "string") {
      payload = init.body;
      return asJson({ coach: {}, curve: {}, taste: {}, review: {}, evidence: { version: evidenceVersion } });
    }
    if (origin !== "http://decaid.invalid") throw new Error("Unexpected offline origin");
    if (init.method === "PUT" && /^\/api\/v1\/shots\/[^/]+$/.test(pathname)) throw stopped;
    if (init.method && init.method !== "GET") throw new Error("Unexpected offline mutation");
    const path = pathname.replace(/^\/api\/v1\//, "");
    const parts = path.split("/").map(decodeURIComponent);
    if (path === "profiles") return asJson(snapshot.profiles);
    if (path === "beans") return asJson(snapshot.beans);
    if (path === "shots") {
      const batch = searchParams.get("beanBatchId");
      const filtered = batch ? snapshot.summaries.filter(shot => shot.workflow?.context?.beanBatchId === batch) : snapshot.summaries;
      const offset = Number(searchParams.get("offset") ?? 0);
      const limit = Number(searchParams.get("limit") ?? 20);
      return asJson({ items: filtered.slice(offset, offset + limit), total: filtered.length });
    }
    if (parts[0] === "shots" && parts.length === 2) {
      const shot = snapshot.shots[parts[1]];
      return shot ? asJson(shot) : asJson(null, 404);
    }
    if (parts[0] === "store" && parts[1] === "crema" && parts.length === 3) {
      const value = snapshot.store[parts[2]] ?? null;
      // Force the skin to emit its wire request even if the owner disabled AI.
      // The exported grinder and every other setting retain the saved values.
      return asJson(parts[2] === "settings" ? { ...(value as object | null), aiEnabled: true } : value);
    }
    if (parts[0] === "bean-batches" && parts.length === 2) return asJson(snapshot.batchesById[parts[1]] ?? null);
    if (parts[0] === "beans" && parts.length === 3 && parts[2] === "batches") return asJson(snapshot.batches[parts[1]] ?? []);
    throw new Error("Unexpected offline Decaid read");
  };

  // Run the checked-in browser request builder verbatim against a frozen data
  // snapshot. The VM has no live fetch, sockets, filesystem or real DOM.
  const page = { addEventListener() {}, dispatchEvent() {} };
  const context = vm.createContext({
    window: page, document: { addEventListener() {}, documentElement: { getAttribute() { return null; } } },
    location: { origin: "http://crema.invalid" }, URLSearchParams, FormData, AbortSignal, Event,
    fetch: fetchSnapshot, console: { warn() {} },
  });
  vm.runInContext(engine + "\nwindow.CremaEngine = CremaEngine;", context);
  const { api, feedbackFor, beanFor, isEspresso, evidenceVersion } = vm.runInContext(
    skinApp.replace(boot, "") + `
      ({
        api: makeLiveApi({ decaid: "http://decaid.invalid", crema: "http://crema.invalid",
          cremaInfo: { shotReviewVersion: E.SHOT_REVIEW_VERSION } }),
        feedbackFor(shot) {
          const sourBitter = shot.taste?.sourBitter ?? null, body = shot.taste?.body ?? null, enjoyment = shot.enjoyment ?? null;
          return sourBitter != null || body != null || enjoyment != null ? { sourBitter, body, enjoyment, notes: null } : null;
        },
        beanFor(shot, shelf) { S.shelf = shelf; return bagInfoForShot(shot); },
        isEspresso, evidenceVersion: E.REVIEW_EVIDENCE_VERSION
      });
    `, context) as {
      api: { settings: { get(): Promise<unknown> }; shelf(): Promise<unknown>; shot(id: string): Promise<{
        profileTitle?: string; timeS: number | null; points: LabelShot["points"];
      } | null>; review(id: string, feedback: unknown, bean: unknown): Promise<unknown> };
      feedbackFor(shot: unknown): unknown;
      beanFor(shot: unknown, shelf: unknown): unknown;
      isEspresso(profile?: string): boolean;
      evidenceVersion: number;
    };
  await api.settings.get();
  const shelf = await api.shelf();
  const usable: RequestRecord[] = [];
  const skipped: Dataset["skipped"] = [];
  for (const summary of snapshot.summaries) {
    const raw = snapshot.shots[summary.id];
    const shot = await api.shot(summary.id);
    const skip = (reason: string) => skipped.push({ id: summary.id, reason });
    if (!raw || !shot) { skip("Shot detail unavailable"); continue; }
    if (!isEspresso(shot.profileTitle) || !["espresso", "manual"].includes(raw.workflow?.profile?.beverage_type ?? "espresso")) {
      skip("Non-espresso recording"); continue;
    }
    if (shot.points.length < 4) { skip("Too few recorded samples"); continue; }
    payload = null;
    try { await api.review(summary.id, feedbackFor(shot), beanFor(shot, shelf)); }
    catch (error) { if (error !== stopped) throw error; }
    if (!payload) { skip("Skin produced no review request"); continue; }
    if (Buffer.byteLength(payload) > 1_000_000) { skip("Review request exceeds server limit"); continue; }
    const parsed = ReviewBody.safeParse(JSON.parse(payload));
    if (!parsed.success) { skip("Live review schema rejected the recording"); continue; }
    const request = parsed.data;
    const hydraulic = request.points.filter(point => point.p != null && point.f != null);
    if (hydraulic.length < 4 || hydraulic.at(-1)!.t - hydraulic[0].t < 2) {
      skip("Too little pressure and flow telemetry"); continue;
    }
    if (!supportsModelReview(request)) { skip(noMechanicalEvidence); continue; }
    usable.push({ shot: {
      id: summary.id, timestamp: raw.timestamp, profile: shot.profileTitle ?? "Unknown profile",
      grinder: request.grinderSetting ?? null, doseG: request.doseG, yieldG: request.yieldG, timeS: shot.timeS,
      tasteNotes: request.notes ?? null, feedback: request.feedback,
      points: request.points.map(({ t, p, f }) => ({ t, p, f })),
    }, request });
  }
  return { version: 1, exported: snapshot.summaries.length, skipped, usable, sampled: sampleShots(usable) };
}

export function sampleShots(usable: RequestRecord[], limit = 40, retain: ReadonlySet<string> = new Set()): string[] {
  if (usable.length <= limit) return usable.map(({ shot }) => shot.id);
  const ordered = [...usable].sort((a, b) => a.shot.timestamp.localeCompare(b.shot.timestamp) || a.shot.id.localeCompare(b.shot.id));
  const strata = (entry: RequestRecord, i: number) => {
    const grinder = entry.shot.grinder?.replace(/\s*[-+]?\d+(?:[.,]\d+)?\s*$/, "").trim().toLowerCase();
    return [`profile:${entry.shot.profile}`, `grind:${grinder || (entry.shot.grinder ? "dial only" : "unrecorded")}`,
      `date:${Math.floor(8 * i / ordered.length)}`];
  };
  const selected = new Set<string>();
  const counts = new Map<string, number>();
  const add = (entry: RequestRecord, i: number) => {
    selected.add(entry.shot.id);
    for (const stratum of strata(entry, i)) counts.set(stratum, (counts.get(stratum) ?? 0) + 1);
  };
  ordered.forEach((entry, i) => {
    if (entry.shot.tasteNotes?.trim() || retain.has(entry.shot.id)) add(entry, i);
  });
  if (selected.size > limit) throw new Error("More tasted shots than the sample allows");
  while (selected.size < limit) {
    let best = -1;
    let highest = -1;
    ordered.forEach((entry, i) => {
      if (selected.has(entry.shot.id)) return;
      const score = strata(entry, i).reduce((sum, stratum) => sum + 1 / (1 + (counts.get(stratum) ?? 0)), 0);
      if (score > highest) { best = i; highest = score; }
    });
    add(ordered[best], best);
  }
  return usable.flatMap(({ shot }) => selected.has(shot.id) ? [shot.id] : []);
}
