import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { z } from "zod";
import { createLiveRelay } from "./voice/live-relay.js";
import { createVoiceApp } from "./voice/app.js";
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

const app = voiceOnly ? createVoiceApp(decaidUrl) : createApp({ llm, decaidUrl, includeVoice: voicePort === undefined });

// The web app, for phones. The tablet gets the same app as a Decaid skin.
if (!voiceOnly) app.use("/*", serveStatic({ root: "./skin" }));

serve({ fetch: app.fetch, port, hostname }, () => {
  console.log(`crema on http://localhost:${port}`);
  if (voiceOnly) return console.log("  Voice only (no Decaid proxy)");
  console.log(`  AI providers: ${llm.providers.map((p) => p.id).join(" → ")}`);
  console.log(`  decaid proxy: ${decaidUrl ?? "off (set DECAID_URL to serve the phone app with machine control)"}`);
});

if (voicePort !== undefined) {
  const live = decaidUrl && process.env.CREMA_VOICE_LIVE === "gemini"
    ? createLiveRelay(decaidUrl, process.env.CREMA_VOICE_ORIGIN ?? "", process.env.GEMINI_API_KEY ?? "")
    : undefined;
  const voice = createVoiceApp(decaidUrl, live);
  const server = serve({ fetch: voice.fetch, port: voicePort, hostname }, () => {
    console.log(`Ask Crema only on http://localhost:${voicePort}/voice (no Decaid proxy)`);
  });
  live?.attach(server);
}
