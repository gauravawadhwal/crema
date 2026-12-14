import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createVoiceApp } from "./voice/app.js";
import { createApp } from "./app.js";
import { ProviderChain } from "./llm/index.js";

const llm = ProviderChain.fromEnv();
const decaidUrl = process.env.DECAID_URL || null;
const voiceOnly = process.env.CREMA_VOICE_ONLY === "1";
const app = voiceOnly ? createVoiceApp(decaidUrl) : createApp({ llm, decaidUrl });

// The web app, for phones. The tablet gets the same app as a Decaid skin.
if (!voiceOnly) app.use("/*", serveStatic({ root: "./skin" }));

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? "0.0.0.0" }, () => {
  console.log(`crema on http://localhost:${port}`);
  if (voiceOnly) return console.log("  Voice only (no Decaid proxy)");
  console.log(`  AI providers: ${llm.providers.map((p) => p.id).join(" → ")}`);
  console.log(`  decaid proxy: ${decaidUrl ?? "off (set DECAID_URL to serve the phone app with machine control)"}`);
});
