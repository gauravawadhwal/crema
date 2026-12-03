import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appendJournal, readJournal, readJson, writeJson } from "./files.js";
import type { Dataset, LabelShot } from "./requests.js";
import type { ReviewRecord } from "./runner.js";

export const LETTERS = ["A", "B", "C", "D", "E"] as const;
export const TAGS = ["Generic", "Wrong or invented fact", "Misses the point", "Too long", "Too technical",
  "Good insight", "Good recommendation", "Bad recommendation", "Tone"] as const;
const letter = z.enum(LETTERS);
type Letter = z.infer<typeof letter>;
const cardSchema = z.strictObject({
  thumb: z.enum(["up", "neutral", "down"]).nullable(),
  tags: z.array(z.enum(TAGS)).max(TAGS.length).refine(tags => new Set(tags).size === tags.length),
  note: z.string().max(8_000),
  rank: z.number().int().min(1).max(LETTERS.length).nullable(),
  tied: z.boolean(),
});

const choice = z.enum([...LETTERS, "none", "tie"]).nullable();
export const actionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("choose"), value: choice }),
  z.strictObject({ type: z.literal("note"), value: z.string().max(8_000) }),
  z.strictObject({ type: z.literal("card"), letter, value: cardSchema }),
  z.strictObject({ type: z.literal("submit") }),
  z.strictObject({ type: z.literal("skip") }),
  z.strictObject({ type: z.literal("undo") }),
  z.strictObject({ type: z.literal("visit") }),
]);
export type Action = z.infer<typeof actionSchema>;
type Card = z.infer<typeof cardSchema>;
export type Label = {
  choice: z.infer<typeof choice>;
  note: string;
  cards: Partial<Record<Letter, Card>>;
  status: "draft" | "saved" | "skipped";
  revealed: boolean;
};
type Event = {
  version: 1;
  id: string;
  at: string;
  shotId: string;
  revision: number;
  action: Action["type"];
  label: Label;
  undo?: string;
};

const blank = (): Label => ({ choice: null, note: "", cards: {}, status: "draft", revealed: false });

export function shuffled<T extends string>(seed: string, shotId: string, values: readonly T[]) {
  return [...values].map(value => ({ value, draw: createHmac("sha256", seed).update(JSON.stringify([shotId, value])).digest("hex") }))
    .sort((a, b) => a.draw.localeCompare(b.draw) || a.value.localeCompare(b.value)).map(entry => entry.value);
}

export type Mapping = Record<string, Partial<Record<Letter, string>>>;
const writers = ["terra", "luna", "sol", "gemini", "sonnet"];

export function makePanel(dir: string, dataset: Dataset, records: ReviewRecord[]) {
  const file = join(dir, "anonymous.json");
  const data = new Map(dataset.usable.map(({ shot }) => [shot.id, shot]));
  const reviews = new Map(records.filter(r => r.status === "ready" && r.review).map(r => [r.reviewId, r]));
  const latest = new Map<string, Map<string, ReviewRecord>>();
  for (const review of reviews.values()) {
    const panel = latest.get(review.shotId) ?? new Map();
    panel.set(review.writer, review);
    latest.set(review.shotId, panel);
  }
  const existing = existsSync(file) ? readJson<{ seed: string; mapping: Mapping }>(file) : {
    seed: randomBytes(32).toString("hex"), mapping: Object.create(null) as Mapping,
  };
  let changed = !existsSync(file);
  for (const id of dataset.sampled) {
    const panel = latest.get(id);
    if (!panel?.size) continue;
    const mapping = existing.mapping[id] ??= {};
    shuffled(existing.seed, id, writers).forEach((writer, index) => {
      const reviewId = panel.get(writer)?.reviewId;
      const name = LETTERS[index];
      if (reviewId && !mapping[name]) { mapping[name] = reviewId; changed = true; }
    });
  }
  if (changed) writeJson(file, existing);
  const shots = dataset.sampled.flatMap(id => {
    const shot = data.get(id);
    if (!shot || !Object.keys(existing.mapping[id] ?? {}).length) return [];
    for (const reviewId of Object.values(existing.mapping[id])) {
      if (!reviews.has(reviewId)) throw new Error("An assigned review is missing from the run journal");
    }
    return [shot];
  });
  return { shots, reviews, mapping: existing.mapping };
}
export type Panel = { shots: LabelShot[]; reviews: Map<string, ReviewRecord>; mapping: Mapping };

export class LabelError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function validateSave(label: Label, letters: Letter[]) {
  if (!label.choice) throw new LabelError("Choose a review, Tie, or None good.");
  const ties = letters.filter(key => label.cards[key]?.tied);
  if (label.choice === "tie" && ties.length < 2) throw new LabelError("Mark at least two reviews as tied.");
  const ranked = letters.filter(key => label.cards[key]?.rank != null);
  if (!ranked.length) return;
  if (ranked.length !== letters.length || new Set(ranked.map(key => label.cards[key]?.rank)).size !== letters.length ||
      ranked.some(key => label.cards[key]!.rank! > letters.length)) {
    throw new LabelError("Use each rank once, or clear the ranking.");
  }
  if (letter.safeParse(label.choice).success && label.cards[label.choice as Letter]?.rank !== 1) {
    throw new LabelError("Give your preferred review rank 1.");
  }
  if (label.choice === "tie") throw new LabelError("Clear the ranking to save a tie.");
  if (label.choice === "none") throw new LabelError("Clear the ranking to save None good.");
}

export class LabelStore {
  readonly path: string;
  private readonly eventsById = new Map<string, Event>();
  private readonly history = new Map<string, Event[]>();
  private resumeId: string | null = null;

  constructor(dir: string, private readonly mapping: Mapping) {
    this.path = join(dir, "labels.jsonl");
    for (const event of readJournal<Event>(this.path)) this.remember(event);
  }

  private remember(event: Event) {
    this.eventsById.set(event.id, event);
    if (event.action !== "visit") {
      const events = this.history.get(event.shotId) ?? [];
      events.push(event);
      this.history.set(event.shotId, events);
    }
    this.resumeId = event.shotId;
  }

  get resume() { return this.resumeId; }

  private target(events: Event[]) {
    const undone = new Set(events.flatMap(event => event.undo ? [event.undo] : []));
    return events.findLast(event => event.action !== "undo" && !undone.has(event.id));
  }

  get(shotId: string) {
    const events = this.history.get(shotId) ?? [];
    const last = events.at(-1);
    return { label: last?.label ?? blank(), revision: last?.revision ?? 0, canUndo: !!this.target(events) };
  }

  apply(id: string, shotId: string, revision: number, action: Action) {
    const slots = this.mapping[shotId] ?? {};
    const letters = LETTERS.filter(key => slots[key]);
    if (!letters.length) throw new LabelError("Shot unavailable.", 404);
    const state = this.get(shotId);
    const duplicate = this.eventsById.get(id);
    if (duplicate) {
      if (duplicate.shotId !== shotId) throw new LabelError("This edit ID already belongs to another shot.", 409);
      return state;
    }
    if (action.type !== "visit" && revision !== state.revision) {
      throw new LabelError("This shot changed in another tab. Reload before editing again.", 409);
    }
    let label = structuredClone(state.label);
    let undo: string | undefined;
    switch (action.type) {
      case "choose":
        if (action.value && action.value !== "tie" && action.value !== "none" && !slots[action.value]) {
          throw new LabelError("Review unavailable.");
        }
        label.choice = action.value;
        break;
      case "note": label.note = action.value; break;
      case "card":
        if (!slots[action.letter]) throw new LabelError("Review unavailable.");
        label.cards[action.letter] = action.value;
        break;
      case "submit":
        validateSave(label, letters);
        label.status = "saved";
        label.revealed = true;
        break;
      case "skip": label.status = "skipped"; break;
      case "undo": {
        const events = this.history.get(shotId) ?? [];
        const target = this.target(events);
        if (!target) return state;
        // Each undo steps back over the latest action that remains active.
        const index = events.indexOf(target);
        label = { ...(events[index - 1]?.label ?? blank()), revealed: label.revealed };
        undo = target.id;
        break;
      }
      case "visit": break;
    }
    if (["choose", "note", "card"].includes(action.type)) {
      // Keep new notes durable immediately, and revalidate edited judgments on submit.
      label.status = "draft";
    }
    const event: Event = { version: 1, id, at: new Date().toISOString(), shotId, revision: state.revision + Number(action.type !== "visit"),
      action: action.type, label, undo };
    appendJournal(this.path, event);
    this.remember(event);
    return this.get(shotId);
  }
}

const reference = (review: ReviewRecord) => ({
  reviewId: review.reviewId,
  writer: review.writer,
  provider: review.provenance.provider,
  requestedModel: review.provenance.model,
  model: review.review?.sourceDetails.model ?? review.provenance.model,
  effort: review.provenance.effort,
});

export function exportLabels(panel: Panel, store: LabelStore) {
  const shots = panel.shots.flatMap(shot => {
    const { label } = store.get(shot.id);
    return label.status === "saved" ? [{ shotId: shot.id, choice: label.choice,
      note: label.note, assigned: LETTERS.flatMap(letter => {
        const review = panel.reviews.get(panel.mapping[shot.id][letter] ?? "");
        return review ? [{ letter, review: reference(review), rank: label.cards[letter]?.rank ?? null,
          thumb: label.cards[letter]?.thumb ?? null, tags: label.cards[letter]?.tags ?? [],
          note: label.cards[letter]?.note ?? "", tied: label.choice === "tie" && !!label.cards[letter]?.tied }] : [];
      }) }] : [];
  });
  return {
    version: 1 as const,
    shots: shots.map(({ shotId, choice, note, assigned }) => ({
      shotId, decision: choice === "none" ? "none_good" : choice === "tie" ? "tie" : "preferred", note,
      bestReviewId: assigned.find(item => item.letter === choice)?.review.reviewId ?? null,
      tiedReviewIds: assigned.filter(item => item.tied).map(item => item.review.reviewId),
    })),
    reviews: shots.flatMap(({ shotId, assigned }) => assigned.map(({ review, rank, thumb, tags, note }) => ({
      shotId, ...review, rank, thumb, tags, note,
    }))),
    preferences: shots.flatMap(({ shotId, choice, assigned }) => {
      if (choice === "none") return [];
      return assigned.flatMap((a, i) => assigned.slice(i + 1).flatMap(b => {
        const pair = (left: typeof a, right: typeof b, preference: "left" | "tie") =>
          [{ shotId, leftReviewId: left.review.reviewId, rightReviewId: right.review.reviewId, preference }];
        if (a.rank != null && b.rank != null) return a.rank < b.rank ? pair(a, b, "left") : pair(b, a, "left");
        if (choice === "tie" && a.tied && b.tied) return pair(a, b, "tie");
        if (a.letter === choice || a.tied) return pair(a, b, "left");
        if (b.letter === choice || b.tied) return pair(b, a, "left");
        return [];
      }));
    }),
  };
}

export function summarize(panel: Panel, store: LabelStore) {
  const data = exportLabels(panel, store);
  const models = new Map<string, { model: string; reviewed: number; wins: number; ties: number;
    thumbs: Record<string, number>; tags: Record<string, number>; notes: { note: string; type: "review" | "shot" }[] }>();
  const decisions = new Map(data.shots.map(shot => [shot.shotId, shot]));
  for (const review of panel.reviews.values()) {
    const { model } = reference(review);
    if (!models.has(model)) models.set(model, { model, reviewed: 0, wins: 0, ties: 0,
      thumbs: { up: 0, neutral: 0, down: 0 }, tags: {}, notes: [] });
  }
  for (const review of data.reviews) {
    const model = models.get(review.model)!;
    const decision = decisions.get(review.shotId)!;
    model.reviewed++;
    if (review.reviewId === decision.bestReviewId) model.wins++;
    if (decision.tiedReviewIds.includes(review.reviewId)) model.ties++;
    if (review.thumb) model.thumbs[review.thumb]++;
    for (const tag of review.tags) model.tags[tag] = (model.tags[tag] ?? 0) + 1;
    if (review.note.trim()) model.notes.push({ note: review.note, type: "review" });
    if (decision.note.trim()) model.notes.push({ note: decision.note, type: "shot" });
  }
  return { models: [...models.values()].sort((a, b) => b.wins - a.wins || a.model.localeCompare(b.model)),
    saved: data.shots.length, skipped: panel.shots.filter(shot => store.get(shot.id).label.status === "skipped").length,
    total: panel.shots.length };
}
