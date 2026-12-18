import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { z } from "zod";
import { createLiveRelay } from "./voice/live-relay.js";
import { createVoiceApp } from "./voice/app.js";
import { privateOrigin } from "./browser-access.js";
import { attachStreams } from "./streams.js";
import { createApp } from "./app.js";
import { ProviderChain } from "./llm/index.js";

const llm = ProviderChain.fromEnv();
const decaidUrl = process.env.DECAID_URL || null;
const voiceOnly = process.env.CREMA_VOICE_ONLY === "1";
const hostname = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 8787);
const parsed = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1).max(65535))
  .optional().safeParse(process.env.CREMA_VOICE_PORT);
if (!parsed.success) throw new Error("CREMA_VOICE_PORT must be a port from 1 to 65535");
const voicePort = parsed.data;
if (voicePort !== undefined && voiceOnly) throw new Error("CREMA_VOICE_PORT conflicts with CREMA_VOICE_ONLY=1");
if (voicePort === port) throw new Error("CREMA_VOICE_PORT must differ from PORT");

const external = voicePort === undefined ? undefined : privateOrigin(process.env.CREMA_VOICE_ORIGIN);
const app = voiceOnly ? createVoiceApp(decaidUrl)
  : createApp({ llm, decaidUrl, includeVoice: voicePort === undefined, voiceOrigin: external });

// The web app, for phones. The tablet gets the same app as a Decaid skin.
if (!voiceOnly) app.use("/*", serveStatic({ root: "./skin" }));

const main = serve({ fetch: app.fetch, port, hostname }, () => {
  console.log(`crema on http://localhost:${port}`);
  if (voiceOnly) return console.log("  Voice only (no Decaid proxy)");
  console.log(`  AI providers: ${llm.providers.map((p) => p.id).join(" → ")}`);
  console.log(`  decaid proxy: ${decaidUrl ? "on" : "off (set DECAID_URL to serve the phone app with machine control)"}`);
});
if (!voiceOnly && decaidUrl) attachStreams(main, decaidUrl);

if (voicePort !== undefined) {
  const live = external && decaidUrl && process.env.CREMA_VOICE_LIVE === "gemini"
    ? createLiveRelay(decaidUrl, external.origin, process.env.GEMINI_API_KEY ?? "")
    : undefined;
  const voice = external ? createApp({ llm, decaidUrl, external, live }) : createVoiceApp(decaidUrl);
  if (external) voice.use("/*", serveStatic({ root: "./skin" }));
  const server = serve({ fetch: voice.fetch, port: voicePort, hostname }, () => {
    console.log(external ? `Private Crema on port ${voicePort} (full app including machine proxy)`
      : `Ask Crema only on port ${voicePort} (no Decaid proxy)`);
  });
  if (external && decaidUrl) attachStreams(server, decaidUrl, external, live);
}
