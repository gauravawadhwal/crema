import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildRequests, type DecaidShot, type Snapshot } from "./requests.js";
import { lockWriter, privateDirectory, readJson, writeJson } from "./files.js";

export async function capture(base: string, fetcher = fetch): Promise<Snapshot> {
  const endpoint = new URL(base);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.pathname !== "/" || endpoint.search || endpoint.hash) throw new Error("Use the Decaid API origin");
  async function get<T>(path: string, missing = false): Promise<T> {
    let response: Response;
    try {
      response = await fetcher(new URL(`/api/v1/${path}`, endpoint), {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      });
    } catch { throw new Error("Decaid GET did not return"); }
    if (missing && response.status === 404) return null as T;
    if (!response.ok) throw new Error(`Decaid GET returned HTTP ${response.status}`);
    return await response.json() as T;
  }

  const summaries = [];
  const seen = new Set<string>();
  const pageSize = 20;
  let total: number | undefined;
  for (let offset = 0; total === undefined || offset < total;) {
    const page = await get<{ items: DecaidShot[]; total: number; offset: number }>(`shots?limit=${pageSize}&offset=${offset}`);
    if (!Number.isSafeInteger(page.total) || page.total < 0 || (total !== undefined && page.total !== total) ||
        page.offset !== offset || !Array.isArray(page.items) || page.items.length > pageSize || offset + page.items.length > page.total ||
        (!page.items.length && offset < page.total)) throw new Error("Decaid shot pages shifted during capture");
    total = page.total;
    for (const shot of page.items) {
      if (!shot.id || seen.has(shot.id)) throw new Error("Decaid returned a missing or repeated shot ID");
      seen.add(shot.id);
      summaries.push(shot);
    }
    offset += page.items.length;
  }

  const [entries, profiles, beans] = await Promise.all([
    get<Record<string, unknown>>("store/crema?full=1"), get<unknown[]>("profiles?visibility=visible"),
    get<Snapshot["beans"]>("beans?includeArchived=false"),
  ]);
  const store = Object.fromEntries(Object.entries(entries).map(([key, value]) => [decodeURIComponent(key), value]));
  const batches = Object.fromEntries(await Promise.all(beans.map(async ({ id }) =>
    [id, await get<Snapshot["batches"][string]>(`beans/${encodeURIComponent(id)}/batches?includeArchived=false`)] as const)));
  const batchesById: Snapshot["batchesById"] = Object.fromEntries(Object.values(batches).flat().map(batch => [batch.id, batch]));
  const shots: Snapshot["shots"] = Object.create(null);
  for (let offset = 0; offset < summaries.length; offset += 4) {
    await Promise.all(summaries.slice(offset, offset + 4).map(async ({ id }) => {
      const shot = await get<DecaidShot | null>(`shots/${encodeURIComponent(id)}`, true);
      if (shot && shot.id !== id) throw new Error("Decaid returned the wrong shot detail");
      shots[id] = shot;
    }));
  }
  for (const shot of Object.values(shots)) {
    const id = shot?.workflow?.context?.beanBatchId;
    if (id && !Object.hasOwn(batchesById, id)) {
      batchesById[id] = await get<Snapshot["batchesById"][string]>(`bean-batches/${encodeURIComponent(id)}`, true);
    }
  }
  return { summaries, shots, store, profiles, beans, batches, batchesById };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { data: { type: "string" }, decaid: { type: "string" } } });
    const dir = privateDirectory(values.data ?? "");
    const release = lockWriter(join(dir, "capture.lock"));
    try {
      const snapshotPath = join(dir, "decaid-snapshot.json");
      if (!existsSync(snapshotPath)) writeJson(snapshotPath, await capture(values.decaid ?? ""));
      const dataset = await buildRequests(readJson<Snapshot>(snapshotPath));
      if (existsSync(join(dir, "requests.json"))) throw new Error("This directory already has a captured dataset");
      writeJson(join(dir, "requests.json"), dataset);
      console.log(JSON.stringify({ exported: dataset.exported, usable: dataset.usable.length, sampled: dataset.sampled.length,
        tasteNotes: dataset.usable.filter(item => item.shot.tasteNotes).length, skipped: dataset.skipped.length }));
    } finally { release(); }
  } catch (error) {
    // Unexpected parser/skin error bodies can contain private inputs.
    const safe = error instanceof Error && /^(Use |Decaid |More tasted shots|This directory)/.test(error.message);
    console.error(safe ? (error as Error).message : "Offline request capture failed");
    process.exitCode = 1;
  }
}
