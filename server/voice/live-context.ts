import { z } from "zod";
import { type Snapshot, Tag } from "./shots.js";

export const lookups = ["recent", "previous_same_batch", "shot_detail", "open_coffees"] as const;
export const Lookup = z.strictObject({
  kind: z.enum(lookups),
  refs: z.array(z.string().regex(/^S([1-9]|1[0-2])$/)).default([]),
});

const short = (s?: string | null) => s?.slice(0, 80);
type Shot = Snapshot["shots"][number];

function bounded<T>(rows: T[]) {
  const limited = [...rows];
  while (limited.length && Buffer.byteLength(JSON.stringify(limited)) > 4000) limited.pop();
  return limited;
}

// This module owns only a frozen view. It has no Decaid client or write capability.
export function liveContext({ shots, beans, activeGrinder }: Snapshot, timeZone: string) {
  const when = new Intl.DateTimeFormat("en-AU", { timeZone, dateStyle: "medium", timeStyle: "short" });
  const rows = shots.map((s, i) => ({
    ref: "S" + (i + 1), when: when.format(new Date(s.timestamp)), coffee: short(s.coffee),
    roaster: short(s.roaster), profile: short(s.profile), grinder: short(s.grinder),
    grind: typeof s.grind === "string" ? short(s.grind) : s.grind,
    ...s.doseIsTarget ? { targetDoseG: s.doseG } : { doseG: s.doseG },
    yieldG: s.yieldG, targetYieldG: s.targetYieldG, seconds: s.seconds, peakBar: s.peakBar,
  }));
  const coffees = bounded(beans.map(b => ({
    name: short(b.name), roaster: short(b.roaster), country: short(b.country), processing: short(b.processing),
  })));
  function detail(s: Shot) {
    return {
      ...rows[shots.indexOf(s)], headline: s.review?.slice(0, 250), stop: short(s.stop),
      tags: s.note.tags.filter(t => Tag.safeParse(t).success).slice(0, 8),
      samples: s.curve.filter((_, i) => i % 12 === 0),
    };
  }
  const initial = {
    now: when.format(new Date()), shot: rows[0] ?? null, headline: shots[0]?.review?.slice(0, 250),
    activeGrinder: activeGrinder.id ? {
      name: short(activeGrinder.name), finer: activeGrinder.finer, step: activeGrinder.step,
    } : null,
  };
  return {
    initial,
    read(input: unknown) {
      const { kind, refs } = Lookup.parse(input);
      if (refs.length > 3) return { error: "At most three shot refs. Call again with three or fewer." };
      const selected = refs.map(ref => {
        const shot = shots[rows.findIndex(r => r.ref === ref)];
        if (!shot) throw new Error("Unknown live shot");
        return shot;
      });
      if (kind === "open_coffees") {
        return { data: { coffees }, cards: [], coffees };
      }
      const batch = shots[0]?.batch;
      const cards = kind === "previous_same_batch" ?
        shots.slice(1).filter(s => batch && s.batch === batch).slice(0, 2) :
        selected.length ? selected : kind === "recent" ? shots : shots.slice(0, 3);
      const records = kind === "shot_detail" ? cards.map(detail) : cards.map(s => rows[shots.indexOf(s)]);
      const included = bounded(records);
      const visible = cards.slice(0, included.length).map(s => ({
        id: s.id, timestamp: s.timestamp, coffee: short(s.coffee), grind: rows[shots.indexOf(s)].grind,
        doseG: s.doseG, doseIsTarget: s.doseIsTarget, yieldG: s.yieldG, seconds: s.seconds,
      }));
      const data = { records: included, ...kind === "previous_same_batch" && { batchRecorded: !!batch } };
      return { data, cards: visible, coffees: [] };
    },
  };
}
