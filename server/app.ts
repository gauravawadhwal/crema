import type { LiveRelay } from "./voice/live-relay.js";
import { createVoiceApp } from "./voice/app.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z, ZodError } from "zod";
import { crossSite, knownHost } from "./browser-access.js";
import { requestDecaid } from "./decaid.js";
import { identifyWithProvider, isRoasterSite } from "./identify.js";
import { cacheImage, fetchProductPhoto, readCachedImage } from "./images.js";
import type { ProviderChain } from "./llm/index.js";
import type { AudioInput, ImageInput } from "./llm/types.js";
import { dialInWithSource, recommend } from "./recommend/index.js";
import { SHOT_REVIEW_VERSION } from "./recommend/review-types.js";
import { reviewShot } from "./recommend/review.js";
import { BeanInfo, Recipe, ReviewBody, TasteFeedback } from "./schema.js";
import { validGrinder } from "./shared/grinders.js";
import { SETUP_NOTES_LIMIT } from "./shared/defaults.js";

const IdentifyText = z.object({
  query: z.string().max(300).optional(),
  description: z.string().max(2000).optional(),
  url: z.string().max(2000).optional(),
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/**
 * The Crema server is an optional AI add-on. It is stateless: the web app keeps
 * its data in Decaid (beans, shots, workflow) and Decaid's key-value store
 * (Crema's records and settings), and sends whatever an AI call needs with the
 * request. Everything here can be unavailable and the app keeps working with
 * its built-in rules (skin/engine.js).
 *
 * It also serves the web app for phones, with a same-origin proxy to Decaid
 * at /decaid/* when DECAID_URL is set.
 */

const MEDIA = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const AUDIO = new Set(["audio/wav", "audio/mpeg", "audio/ogg", "audio/flac", "audio/aac"]);
/** The app sends at most four bag photos, straight from the camera (a phone JPEG is a few MB, up to ~15 MB on the biggest sensors). */
export const MAX_PHOTOS = 4;
export const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
/** The whole identify request: the photos plus some headroom for the text fields. */
export const MAX_IDENTIFY_BYTES = MAX_PHOTOS * MAX_PHOTO_BYTES + 1024 * 1024;

/**
 * Which pages may call /api/*. A browser sends Origin on cross-origin calls and on
 * same-origin POSTs. Allowed without configuration:
 *   - the server's own origin (the phone app, served from here)
 *   - http on port 3000 from any host: where Decaid serves the Crema skin on the tablet
 *     (its address changes per network, so the host can't be fixed)
 *   - localhost, 127.0.0.1 and [::1] on any port (development and the repo's own checks)
 * CORS_ORIGINS adds exact origins (comma-separated); "*" allows every page.
 */
export function originAllowed(origin: string, host: string | undefined, extra: string[] = parseOrigins(process.env.CORS_ORIGINS)): boolean {
  if (extra.includes("*") || extra.includes(origin.replace(/\/+$/, ""))) return true;
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  if (host && u.host === host) return true;
  if (u.protocol !== "http:") return false;
  return u.port === "3000" || ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
}
export function parseOrigins(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
}

/** About two minutes of the 16 kHz mono WAV the app sends; the app stops at 30 s. */
const MAX_AUDIO = 4 * 1024 * 1024;

const PastShot = z.object({
  timestamp: z.string(),
  profileTitle: z.string().optional(),
  doseG: z.number().optional(),
  yieldG: z.number().optional(),
  timeS: z.number().optional(),
  grinderSetting: z.string().optional(),
  enjoyment: z.number().optional(),
  notes: z.string().optional(),
  endFlowMlS: z.number().optional(),
  peakPressureBar: z.number().optional(),
  dripsG: z.number().optional(),
});

/** Cut rather than refused, so a long note never costs the user their AI recommendation. */
const SetupNotes = z.string().transform((s) => s.trim().slice(0, SETUP_NOTES_LIMIT));

const ActiveGrinder = z.object({
  name: z.string(), start: z.number(), step: z.number(), finer: z.enum(["lower", "higher"]),
  notes: SetupNotes.optional(),
}).refine(validGrinder);

const Preferences = z.object({
  drink: z.enum(["milk", "straight", "both"]).optional(),
  hasScale: z.boolean().optional(),
  burrs: z.enum(["flat", "conical", "unknown"]).optional(),
  experience: z.enum(["new", "comfortable", "advanced"]).optional(),
  basketDoseG: z.number().min(5).max(30).optional(),
  setupNotes: SetupNotes.optional(),
  grinder: ActiveGrinder.optional(),
});

const RecommendBody = z.object({
  bean: BeanInfo,
  profileTitles: z.array(z.string()).optional(),
  history: z.array(PastShot).max(50).optional(),
  preferences: Preferences.optional(),
});

const DialInBody = z.object({
  bean: BeanInfo,
  recipe: Recipe,
  shot: PastShot,
  feedback: TasteFeedback,
  history: z.array(PastShot).max(50).optional(),
  setupNotes: SetupNotes.optional(),
  grinder: ActiveGrinder.optional(),
});

export function createApp(deps: {
  llm: ProviderChain; decaidUrl?: string | null; corsOrigins?: string;
  includeVoice?: boolean; live?: LiveRelay; external?: URL; voiceOrigin?: URL;
}) {
  const { llm } = deps;
  const decaidUrl = deps.decaidUrl?.replace(/\/+$/, "") || null;
  const app = new Hono();
  const { external } = deps;
  // On the private port, apply the Serve boundary before every route (including
  // static files, CORS preflights and the proxy). A bookmark or LAN link can
  // navigate to the home document. Same-origin GETs often omit Origin.
  if (external) app.use("*", async (c, next) => {
    const site = c.req.header("sec-fetch-site"), origin = c.req.header("origin");
    const read = c.req.method === "GET" || c.req.method === "HEAD";
    const navigation = read && ["/", "/voice"].includes(c.req.path) && c.req.header("sec-fetch-mode") === "navigate";
    if (c.req.header("host") !== external.host || ((origin !== undefined || !read) && origin !== external.origin) ||
        (site !== undefined && site !== "same-origin" && site !== "none" && !navigation)) {
      return c.json({ error: "Open Crema on the configured private HTTPS address." }, 403);
    }
    if (c.req.path.startsWith("/decaid/") && !c.req.path.startsWith("/decaid/api/v1/")) return c.notFound();
    await next();
  });
  app.use("*", async (c, next) => {
    await next();
    if (c.res.headers.get("content-type")?.startsWith("text/html") && !c.res.headers.has("content-security-policy")) {
      c.header("content-security-policy", "frame-ancestors 'self'; base-uri 'none'; object-src 'none'");
    }
  });
  // Voice has a stricter origin policy, including for preflight requests.
  if (deps.includeVoice !== false) app.route("/", createVoiceApp(decaidUrl, deps.live));

  // The tablet skin is served by Decaid from another origin, so cross-origin calls are
  // allowed, but only from the origins originAllowed() names. Other pages are refused
  // outright (not just left unreadable), so they can't spend AI calls either.
  const extraOrigins = parseOrigins(deps.corsOrigins ?? process.env.CORS_ORIGINS);
  app.use("/api/*", knownHost, async (c, next) => {
    const origin = c.req.header("origin");
    if (origin && !originAllowed(origin, c.req.header("host"), extraOrigins)) {
      return c.json({ error: "this page isn't allowed to use the Crema server (see CORS_ORIGINS)" }, 403);
    }
    await next();
  });
  app.use("/api/*", cors({ origin: (origin) => origin }));
  // The machine proxy is only for the app served from here; CORS_ORIGINS doesn't widen it.
  app.use("/decaid/*", knownHost, async (c, next) => {
    if (crossSite(c)) return c.json({ error: "this page isn't allowed to use the machine through the Crema server (open the app from this server)" }, 403);
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof ZodError) return c.json({ error: "invalid request", issues: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, 400);
    console.error(err);
    return c.json({ error: "something went wrong on the Crema server" }, 500);
  });

  /** What this server offers. The app reads it to decide what to switch on. */
  app.get("/api/config", (c) => {
    return c.json({
      crema: true,
      ai: true,
      shotReviewVersion: SHOT_REVIEW_VERSION,
      providers: llm.providers.map((p) => ({ id: p.id, billing: p.billing, model: p.model, reasoningEffort: p.reasoningEffort })),
      // Which provider turns speech into text, or null when none can (no GEMINI_API_KEY).
      voice: llm.transcribers[0]?.id ?? null,
      // Never send configured credentials, query strings or paths to a browser.
      decaidUrl: decaidUrl ? new URL(decaidUrl).origin : null,
      decaidWs: decaidUrl ? "/decaid/ws/v1/machine/snapshot" : null,
      assistant: deps.includeVoice !== false && !!process.env.GEMINI_API_KEY?.trim(),
      voiceOrigin: deps.voiceOrigin?.origin ?? null,
    });
  });

  /** A short voice note describing a coffee bag → text, for the "Describe it" box. */
  app.post("/api/transcribe", bodyLimit({ maxSize: MAX_AUDIO + 1024 * 1024, onError: (c) => c.json({ error: "recording too long" }, 413) }), async (c) => {
    if (!llm.transcribers.length) return c.json({ error: "Speaking needs a Gemini API key on the Crema server (GEMINI_API_KEY)." }, 501);
    const form = await c.req.parseBody();
    const f = form["audio"];
    if (!(f instanceof File)) return c.json({ error: "send the recording as the audio field" }, 400);
    const type = f.type.split(";")[0] as AudioInput["mediaType"];
    if (!AUDIO.has(type)) return c.json({ error: `unsupported audio type ${f.type || "(none)"}` }, 400);
    if (f.size > MAX_AUDIO) return c.json({ error: "recording too long" }, 413);
    const out = await llm.transcribe({
      audio: { data: Buffer.from(await f.arrayBuffer()), mediaType: type },
      context: "The speaker is describing a bag of specialty coffee they own: the roaster, the coffee's name, and maybe the origin, process, roast date, bag weight or tasting notes.",
    });
    return c.json(out);
  });

  /** Photo(s), search text, a spoken or typed description, or a URL → BeanInfo. */
  app.post("/api/identify", bodyLimit({ maxSize: MAX_IDENTIFY_BYTES, onError: (c) => c.json({ error: `those photos are too large to upload (limit ${MAX_IDENTIFY_BYTES / 1024 / 1024} MB in all)` }, 413) }), async (c) => {
    const form = await c.req.parseBody({ all: true });
    const files = ([] as unknown[]).concat(form["images"] ?? []).filter((f): f is File => f instanceof File);
    if (files.length > MAX_PHOTOS) return c.json({ error: `send at most ${MAX_PHOTOS} photos` }, 400);
    if (files.some((f) => f.size > MAX_PHOTO_BYTES)) return c.json({ error: `each photo must be under ${MAX_PHOTO_BYTES / 1024 / 1024} MB` }, 413);
    const images: ImageInput[] = [];
    for (const f of files) {
      if (!MEDIA.has(f.type)) return c.json({ error: `unsupported image type ${f.type}` }, 400);
      images.push({ data: Buffer.from(await f.arrayBuffer()), mediaType: f.type as ImageInput["mediaType"] });
    }
    const str = (k: string) => (typeof form[k] === "string" && form[k] ? (form[k] as string).trim() || undefined : undefined);
    const text = IdentifyText.parse({ query: str("query"), description: str("description"), url: str("url"), today: str("today") });
    const offline = str("offline") === "true";
    const { info, provider } = await identifyWithProvider(llm, { images, ...text, offline });
    // The roaster's own packshot: prefer what the page's metadata says over a URL the model may have guessed.
    const pages = [info.productUrl, ...info.sources.filter((u) => isRoasterSite(u, info.roaster.value))]
      .filter((u, i, all): u is string => !!u && all.indexOf(u) === i);
    const image = offline ? { status: "unchecked" as const } : await fetchProductPhoto(pages, info.imageUrl);
    info.imageUrl = image.status === "found" ? image.imageUrl : null;
    return c.json({ info, provider, image });
  });

  /** Coffee + installed profiles + past shots + setup → recipe (rules ranking, then AI choice). */
  app.post("/api/recommend", async (c) => {
    const body = RecommendBody.parse(await c.req.json());
    return c.json(await recommend(llm, body));
  });

  /** Taste feedback on a shot → the one change to make next. */
  app.post("/api/dialin", async (c) => {
    const body = DialInBody.parse(await c.req.json());
    return c.json(await dialInWithSource(llm, body));
  });

  /** Curves + optional taste → an evidence-bound shot review, only on request. */
  app.post("/api/review", async (c) => {
    const length = Number(c.req.header("content-length") ?? 0);
    if (length > 1_000_000) return c.json({ error: "review request too large" }, 413);
    const raw = await c.req.text();
    if (Buffer.byteLength(raw, "utf8") > 1_000_000) return c.json({ error: "review request too large" }, 413);
    let decoded: unknown;
    try { decoded = JSON.parse(raw); }
    catch { return c.json({ error: "invalid JSON request body" }, 400); }
    const { fullTrace, ...body } = ReviewBody.parse(decoded);
    // The currently installed profile snapshot is authoritative. The server
    // never substitutes a catalogue profile with the same title.
    return c.json(await reviewShot(llm, body, fullTrace));
  });

  /** Download a roaster product photo once and serve it from here (works when the tablet is offline). */
  app.post("/api/images/cache", async (c) => {
    const { url } = z.object({ url: z.string().url() }).parse(await c.req.json());
    const path = await cacheImage(url);
    if (!path) return c.json({ error: "couldn't download that image" }, 502);
    return c.json({ path });
  });
  app.post("/api/images/refetch", async (c) => {
    const { url } = z.object({ url: z.string().max(2000).url() }).parse(await c.req.json());
    return c.json(await fetchProductPhoto([url]));
  });
  app.get("/api/images/:name", async (c) => {
    const img = await readCachedImage(c.req.param("name"));
    if (!img) return c.json({ error: "not found" }, 404);
    return c.body(new Uint8Array(img.data), 200, { "content-type": img.type, "cache-control": "public, max-age=31536000, immutable" });
  });

  /** Same-origin proxy to Decaid's REST API, for the phone app served from here. */
  app.all("/decaid/*", async (c) => {
    if (!decaidUrl) return c.json({ error: "DECAID_URL isn't set on the Crema server" }, 503);
    const target = new URL(decaidUrl);
    target.pathname = c.req.path.slice("/decaid".length);
    if (!target.pathname.startsWith("/api/v1/")) return c.notFound();
    target.search = new URL(c.req.url).search;
    const headers: Record<string, string> = { "content-type": c.req.header("content-type") ?? "application/json" };
    // Decaid checks the caller's fetch metadata to reject cross-site requests.
    for (const [name, value] of c.req.raw.headers) {
      if (name.startsWith("sec-fetch-")) headers[name] = value;
    }
    const method = c.req.method;
    const body = ["GET", "HEAD"].includes(method) ? undefined : Buffer.from(await c.req.arrayBuffer());
    try {
      return await requestDecaid(target, {
        method, headers, body, signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(30_000)]),
      });
    } catch {
      return c.json({ error: "Couldn't reach the machine." }, 502);
    }
  });

  return app;
}
