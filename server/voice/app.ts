import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { crossSite, knownHost } from "../browser-access.js";
import { formatModelName } from "../control/review-source.js";
import { GeminiApiProvider } from "../llm/gemini-api.js";
import { Edit, shotStore, Tag, VoiceError } from "./shots.js";
import { approveSpeech, latestWords, synthesize, validWav, verifiedSpeech } from "./speech.js";
import type { LiveRelay } from "./live-relay.js";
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

/** Also usable in isolation behind Serve, without mounting the machine proxy. */
export function createVoiceApp(decaidUrl?: string | null, live?: LiveRelay) {
  const app = new Hono();
  const pairing = process.env.CREMA_VOICE_PAIRING === "on";
  const token = pairing ? process.env.CREMA_VOICE_TOKEN?.trim() : undefined;
  const store = decaidUrl ? shotStore(decaidUrl) : null;
  const key = process.env.GEMINI_API_KEY;
  const gemini = new GeminiApiProvider(key, model, model);
  const cloudSpeech = process.env.CREMA_VOICE_TTS === "gemini";
  const voice = process.env.CREMA_TTS_VOICE?.trim() || "Sulafat";
  const speech = quota(10);
  let speaking = false;
  const reads = quota(30), turns = quota(10), edits = quota(10);
  const html = asset("index.html").replace("{{pairing}}", pairing ? "on" : "off");
  const script = asset("phone.js");
  const connect = live ? " wss://" + live.host : "";
  if (live) {
    app.get("/voice/live.js", c => c.body(asset("live.js"), 200, { "content-type": "text/javascript" }));
    app.get("/voice/live-audio.js", c => c.body(asset("live-audio.js"), 200, { "content-type": "text/javascript" }));
  }

  // The dedicated page still cannot be framed. Only the companion panel can
  // be embedded, and only by the same Crema origin.
  app.on("GET", ["/voice", "/voice/home"], c => {
    const ancestors = c.req.path === "/voice/home" ? "'self'" : "'none'";
    c.header("content-security-policy", "default-src 'none'; script-src 'self' blob:; style-src 'unsafe-inline'; connect-src 'self'" + connect + "; media-src blob:; frame-ancestors " + ancestors + "; form-action 'none'; base-uri 'none'");
    c.header("cache-control", "no-store");
    return c.html(live ? html.replace("</head>", '<script defer src="/voice/live.js"></script></head>') : html);
  });
  // The skin may be bind-mounted separately. An older mount must not break server startup.
  app.get("/voice/audio.js", c => c.body(asset("../../skin/voice-audio.js"), 200, { "content-type": "text/javascript" }));
  app.get("/voice/phone.js", c => c.body(script, 200, { "content-type": "text/javascript" }));

  app.use("/api/voice/*", async (c, next) => {
    c.header("cache-control", "no-store");
    await next();
  }, knownHost, async (c, next) => {
    if (crossSite(c)) return c.json({ error: "Open Ask Crema on this server to use voice." }, 403);
    if (!store || !gemini.configured) {
      return c.json({ error: "Voice needs a Decaid address and Gemini key on the server. See voice-setup.md." }, 503);
    }
    if (pairing) {
      if (!token || token.length < 24) return c.json({ error: "Set a voice pairing token of at least 24 characters on the server." }, 503);
      const expected = Buffer.from("Bearer " + token);
      const actual = Buffer.from(c.req.header("authorization") ?? "");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        return c.json({ error: "Check your pairing token." }, 401);
      }
    }
    const allow = c.req.path.endsWith("/turn") ? turns : c.req.path.endsWith("/note") ? edits :
      c.req.path.endsWith("/speech") ? speech : reads;
    if (!allow()) return c.json({ error: "Too many requests. Try again in a minute." }, 429);
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof VoiceError) return c.json({ error: error.message }, error.status);
    // Never echo upstream request bodies, provider errors, audio or private notes.
    return c.json({ error: "Couldn’t reach Decaid or Gemini. Check the connection and try again." }, 502);
  });
  if (live) {
    app.post("/api/voice/live/ticket", bodyLimit({ maxSize: 1024 }), async c => {
      if (!live.allowed(c.req.header("host"), c.req.header("origin"), c.req.header("sec-fetch-site")) ||
        c.req.header("content-type") !== "application/json" || c.req.header("x-crema-live") !== "1" ||
        new URL(c.req.url).search) return c.json({ error: "Open live on the private voice page." }, 403);
      const result = await live.issue(await c.req.json().catch(() => null), c.req.raw.signal);
      if (result === null) return c.json({ error: "Live is busy or at its limit. Try push to talk." }, 429);
      if (!result) return c.json({ error: "Refresh the shot and try again." }, 400);
      return c.json(result);
    });
  }
  app.get("/api/voice/latest", async c => {
    const [shot] = await store!.recent(1, undefined, !!live);
    const words = shot ? latestWords(shot) : "";
    return c.json({
      live: !!live && c.req.header("host") === live.host && await live.ready(c.req.raw.signal),
      shot: shot ?? null, tags: Tag.options, model: formatModelName(gemini.id, model),
      cloudSpeech, words, speech: cloudSpeech ? approveSpeech(words, "latest") : null,
    });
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
      if (!validWav(wav, 16_000, 31)) return c.json({ error: "Send a short mono WAV recording." }, 400);
    }
    const snapshot = await store!.snapshot();
    const turn = await discuss(gemini, snapshot, input.data, wav);
    return c.json({ ...turn, speech: cloudSpeech ? approveSpeech(turn.answer, "answer") : null });
  });
  app.post("/api/voice/speech", bodyLimit({ maxSize: 4096, onError: c => c.json({ error: "Speech too long." }, 413) }), async c => {
    if (!cloudSpeech) return c.json({ error: "Gemini speech is off." }, 404);
    const text = verifiedSpeech(await c.req.json().catch(() => null));
    if (!text) return c.json({ error: "Invalid or expired speech request." }, 400);
    if (speaking) return c.json({ error: "Speech is busy." }, 429);
    speaking = true;
    try {
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(30_000)]);
      await store!.requireAI(signal);
      const wav = await synthesize(text, key!, voice, signal);
      return c.body(wav, 200, { "content-type": "audio/wav" });
    } finally {
      speaking = false;
    }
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
