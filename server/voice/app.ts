import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { formatModelName } from "../control/review-source.js";
import { GeminiApiProvider } from "../llm/gemini-api.js";
import { Edit, shotStore, Tag, VoiceError } from "./shots.js";
import { discuss, Turn } from "./turn.js";

const model = "gemini-3.1-flash-lite";
const asset = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

function quota(limit: number) {
  const calls: number[] = [];
  return () => {
    const now = Date.now();
    while (calls.length && calls[0] <= now - 60_000) calls.shift();
    if (calls.length >= limit) return false;
    calls.push(now);
    return true;
  };
}

function validWav(wav: Buffer) {
  // Only accept the recorder's mono PCM format, including its duration bound.
  return wav.length > 44 && wav.length <= 32_000 * 31 + 44 && wav.length % 2 === 0 &&
    wav.toString("ascii", 0, 4) === "RIFF" && wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString("ascii", 8, 16) === "WAVEfmt " && wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === 16000 &&
    wav.readUInt32LE(28) === 32000 && wav.readUInt16LE(32) === 2 && wav.readUInt16LE(34) === 16 &&
    wav.toString("ascii", 36, 40) === "data" && wav.readUInt32LE(40) === wav.length - 44;
}

/** Also usable in isolation behind Serve, without mounting the machine proxy. */
export function createVoiceApp(decaidUrl?: string | null) {
  const app = new Hono();
  const token = process.env.CREMA_VOICE_TOKEN?.trim();
  const store = decaidUrl ? shotStore(decaidUrl) : null;
  const gemini = new GeminiApiProvider(process.env.GEMINI_API_KEY, model, model);
  const reads = quota(30), turns = quota(10), edits = quota(10);
  const html = asset("index.html"), script = asset("phone.js");

  app.get("/voice", c => {
    c.header("content-security-policy", "default-src 'none'; script-src 'self' blob:; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
    c.header("cache-control", "no-store");
    return c.html(html);
  });
  // The skin may be bind-mounted separately. An older mount must not break server startup.
  app.get("/voice/audio.js", c => c.body(asset("../../skin/voice-audio.js"), 200, { "content-type": "text/javascript" }));
  app.get("/voice/phone.js", c => c.body(script, 200, { "content-type": "text/javascript" }));

  app.use("/api/voice/*", async (c, next) => {
    c.header("cache-control", "no-store");
    if (!token || token.length < 24 || !store || !gemini.configured) {
      return c.json({ error: "Voice needs a pairing token, Decaid address and Gemini key on the server. See voice-setup.md." }, 503);
    }
    const expected = Buffer.from("Bearer " + token);
    const actual = Buffer.from(c.req.header("authorization") ?? "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return c.json({ error: "Check your pairing token." }, 401);
    }
    const allow = c.req.path.endsWith("/turn") ? turns : c.req.path.endsWith("/note") ? edits : reads;
    if (!allow()) return c.json({ error: "Too many requests. Try again in a minute." }, 429);
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof VoiceError) return c.json({ error: error.message }, error.status);
    // Never echo upstream request bodies, provider errors, audio or private notes.
    return c.json({ error: "Couldn’t reach Decaid or Gemini. Check the connection and try again." }, 502);
  });
  app.get("/api/voice/latest", async c => {
    const [shot] = await store!.recent(1);
    return c.json({ shot: shot ?? null, tags: Tag.options, model: formatModelName(gemini.id, model) });
  });
  app.post("/api/voice/turn", bodyLimit({ maxSize: 1_100_000, onError: c => c.json({ error: "Recording too long." }, 413) }), async c => {
    const form = await c.req.formData().catch(() => null);
    const data = form?.get("turn"), audio = form?.get("audio");
    const input = Turn.safeParse(typeof data === "string" && data.length <= 16000 ? parseJson(data) : null);
    if (!input.success || (input.data.question == null) !== (audio != null)) return c.json({ error: "Send a question or a recording." }, 400);
    let wav: Buffer | undefined;
    if (audio != null) {
      if (!(audio instanceof File) || audio.type !== "audio/wav") return c.json({ error: "Expected a WAV file." }, 400);
      wav = Buffer.from(await audio.arrayBuffer());
      if (!validWav(wav)) return c.json({ error: "Send a short mono WAV recording." }, 400);
    }
    const snapshot = await store!.snapshot();
    return c.json(await discuss(gemini, snapshot, input.data, wav));
  });
  app.post("/api/voice/note", bodyLimit({ maxSize: 40_000, onError: c => c.json({ error: "Note too long." }, 413) }), async c => {
    const edit = Edit.safeParse(await c.req.json().catch(() => null));
    if (!edit.success) return c.json({ error: "Check the note and tasting tags." }, 400);
    await store!.edit(edit.data);
    return c.json({ saved: true });
  });
  return app;
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}
