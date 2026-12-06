import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { lockWriter, privateDirectory, readJson, writeJson } from "./files.js";
import { actionSchema, exportLabels, LabelError, LabelStore, LETTERS, makePanel, summarize, TAGS, type Panel } from "./labels.js";
import { readRun, type ReviewRecord } from "./runner.js";
import { reviewableDataset, type Dataset } from "./requests.js";

const files = {
  "/": [readFileSync(new URL("./index.html", import.meta.url)), "text/html; charset=utf-8"],
  "/app.js": [readFileSync(new URL("./app.js", import.meta.url)), "text/javascript; charset=utf-8"],
} as const;
const editSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  shotId: z.string().min(1).max(160),
  revision: z.number().int().nonnegative(),
  action: actionSchema,
});

function json(res: ServerResponse, value: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

async function body(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new LabelError("JSON required.", 415);
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 120_000) throw new LabelError("Request too large.", 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw new LabelError("Invalid JSON."); }
}

export function serveLabels(dir: string, panel: Panel, lan = false) {
  const store = new LabelStore(dir, panel.mapping);
  const hosts = new Set(["localhost", "127.0.0.1"]);
  if (lan) for (const entries of Object.values(networkInterfaces())) {
    for (const nic of entries ?? []) if (nic.family === "IPv4") hosts.add(nic.address);
  }
  const host = (req: IncomingMessage) => {
    const value = req.headers.host;
    if (value && hosts.has(value.replace(/:\d+$/, ""))) return value;
    throw new LabelError("Host unavailable.", 403);
  };
  const progress = () => {
    const states = panel.shots.map(shot => store.get(shot.id).label.status);
    return {
      total: states.length, saved: states.filter(state => state === "saved").length,
      skipped: states.filter(state => state === "skipped").length,
    };
  };

  function shotResponse(index: number) {
    const shot = panel.shots[index];
    if (!shot) throw new LabelError("Shot unavailable.", 404);
    const state = store.get(shot.id);
    const reviews = LETTERS.map(letter => {
      const id = panel.mapping[shot.id][letter] ?? "";
      const review = panel.reviews.get(id);
      return { letter, coach: review?.review?.coach ?? null, ...(state.label.revealed && review && {
        model: review.review?.sourceDetails.model ?? review.provenance.model,
        effort: review.provenance.effort,
      }) };
    });
    return { index, shot, reviews, ...state, progress: progress() };
  }

  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'");
    void (async () => {
      const address = host(req);
      if (req.headers["sec-fetch-site"] === "cross-site") throw new LabelError("This request must come from the labeling app.", 403);
      const url = new URL(req.url ?? "/", `http://${address}`);
      const file = files[url.pathname as keyof typeof files];
      if (req.method === "GET" && Object.hasOwn(files, url.pathname)) {
        res.writeHead(200, { "Content-Type": file[1] });
        res.end(file[0]);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/session") {
        const found = panel.shots.findIndex(shot => shot.id === store.resume);
        const first = panel.shots.findIndex(shot => store.get(shot.id).label.status === "draft");
        const index = found >= 0 ? found : Math.max(0, first);
        json(res, { progress: progress(), tags: TAGS, current: panel.shots.length ? shotResponse(index) : null });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/shot") {
        const index = url.searchParams.get("index");
        if (index == null || !/^\d+$/.test(index)) throw new LabelError("Select a shot.");
        json(res, shotResponse(Number(index)));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/summary") {
        json(res, summarize(panel, store));
        return;
      }
      if (req.method === "POST") {
        if (req.headers.origin !== `http://${address}`) throw new LabelError("This request must come from the labeling app.", 403);
        if (url.pathname === "/api/action") {
          const edit = editSchema.safeParse(await body(req));
          if (!edit.success) throw new LabelError("Invalid label edit.");
          const { id, shotId, revision, action } = edit.data;
          const index = panel.shots.findIndex(shot => shot.id === shotId);
          if (index < 0) throw new LabelError("Shot unavailable.", 404);
          const state = store.apply(id, shotId, revision, action);
          if (["submit", "skip", "undo"].includes(action.type)) json(res, shotResponse(index));
          else json(res, { ...state, progress: progress() });
          return;
        }
        if (url.pathname === "/api/export") {
          await body(req);
          const data = exportLabels(panel, store);
          writeJson(join(dir, "human-labels.v1.json"), data);
          json(res, { file: "human-labels.v1.json", shots: data.shots.length, preferences: data.preferences.length });
          return;
        }
      }
      throw new LabelError("Page unavailable.", 404);
    })().catch(error => {
      if (res.destroyed) return;
      if (error instanceof LabelError) json(res, { error: error.message }, error.status);
      else json(res, { error: "Local data could not be saved or loaded." }, 500);
    });
  });
  return server;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { data: { type: "string" }, port: { type: "string", default: "8799" },
      lan: { type: "boolean" } } });
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Use a TCP port between 0 and 65535");
    const dir = privateDirectory(values.data ?? "");
    const release = lockWriter(join(dir, "labels.lock"));
    const dataset = reviewableDataset(readJson<Dataset>(join(dir, "requests.json")));
    const records = readRun(dir).filter((entry): entry is ReviewRecord => entry.kind === "review");
    const panel = makePanel(dir, dataset, records);
    const server = serveLabels(dir, panel, values.lan);
    server.on("close", release);
    server.on("error", () => {
      console.error("Label server failed to listen");
      process.exitCode = 1;
    });
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => server.close());
    server.listen(port, values.lan ? "0.0.0.0" : "127.0.0.1", () => {
      const bound = server.address();
      if (bound && typeof bound === "object") console.log(`http://127.0.0.1:${bound.port} · ${panel.shots.length} shots · ${[...panel.shots].reduce((n, s) => n + Object.keys(panel.mapping[s.id]).length, 0)} reviews`);
    });
  } catch (error) {
    const safe = error instanceof Error && /^(Use |This directory)/.test(error.message);
    console.error(safe ? (error as Error).message : "Could not open the labeling dataset");
    process.exitCode = 1;
  }
}
