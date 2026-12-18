import { afterEach, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import { serve } from "@hono/node-server";
import { fixture, key, token } from "./voice-fixture.js";

// Capture the listeners at the network boundary and exercise their real request handlers.
vi.mock("@hono/node-server", () => ({ serve: vi.fn(() => ({ on: vi.fn() })) }));
let close: () => void;
const host = "crema.test.ts.net:8443", origin = "https://" + host;
async function start(port?: string, only?: string, live = false, configured = origin) {
  vi.resetModules();
  vi.stubEnv("HOST", "127.0.0.1");
  vi.stubEnv("PORT", "9010");
  vi.stubEnv("CREMA_VOICE_PORT", port);
  vi.stubEnv("CREMA_VOICE_LIVE", live ? "gemini" : undefined);
  vi.stubEnv("CREMA_VOICE_ORIGIN", configured);
  vi.stubEnv("CREMA_VOICE_ONLY", only);
  vi.stubEnv("LLM_PROVIDERS", "mock");
  vi.stubEnv("GEMINI_API_KEY", key);
  vi.stubEnv("CREMA_VOICE_PAIRING", "on");
  vi.stubEnv("CREMA_VOICE_TOKEN", token);
  const fake = await fixture();
  vi.stubEnv("DECAID_URL", fake.decaidUrl);
  close = fake.close;
  vi.stubGlobal("fetch", (url: URL | string, init?: RequestInit) => fake.fetch(String(url), init));
  await import("../server/main.js");
  return vi.mocked(serve).mock.calls.map(([options]) => ({
    port: options.port, host: options.hostname,
    request: (path: string, init?: RequestInit) => (options.fetch as Hono["fetch"])(new Request("http://localhost" + path, {
      ...init, headers: { ...(options.port === 9011 ? { host, origin } : {}), ...init?.headers },
    })),
  }));
}
afterEach(() => { close(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it.each(["", "http://crema.lan", origin + "/voice"])("keeps an unconfigured split listener voice-only (%s)", async configured => {
  const listeners = await start("9011", undefined, false, configured);
  expect(listeners).toHaveLength(2);
  expect(listeners.every(l => l.host === "127.0.0.1")).toBe(true);
  const main = listeners.find(l => l.port === 9010)!;
  const voice = listeners.find(l => l.port === 9011)!;
  for (const path of ["/", "/api/config", "/app.js"]) {
    expect((await main.request(path)).status).toBe(200);
    expect((await voice.request(path)).status).toBe(404);
  }
  expect((await main.request("/decaid/api/v1/shots?limit=1")).status).toBe(200);
  expect((await voice.request("/decaid/api/v1/shots?limit=1")).status).toBe(404);
  for (const path of ["/decaid/api/v1/shots", "/api/transcribe", "/api/identify"]) {
    expect((await voice.request(path, { method: "POST" })).status).toBe(404);
  }
  for (const path of ["/voice", "/voice/audio.js", "/voice/phone.js"]) {
    expect((await main.request(path)).status).toBe(404);
    expect((await voice.request(path)).status).toBe(200);
  }
  for (const route of ["latest", "turn", "note", "speech"]) {
    const init = { method: route === "latest" ? "GET" : "POST" };
    expect((await main.request("/api/voice/" + route, init)).status).toBe(404);
    expect((await voice.request("/api/voice/" + route, init)).status).toBe(401);
  }
  const latest = await voice.request("/api/voice/latest", { headers: { authorization: "Bearer " + token } });
  expect(await latest.json()).toMatchObject({ shot: { id: "kenya2" } });
});

it("serves the whole app behind the exact private origin, independently of Live and voice pairing", async () => {
  vi.stubEnv("CORS_ORIGINS", "*");
  const [main, voice] = await start("9011");
  expect(await (await main.request("/api/config")).json()).toMatchObject({ assistant: false, voiceOrigin: origin });
  expect((await main.request("/api/voice/latest")).status).toBe(404);
  expect((await voice.request("/api/voice/latest")).status).toBe(401);
  expect((await voice.request("/voice/live.js")).status).toBe(404);
  for (const path of ["/", "/app.js", "/voice", "/api/config", "/decaid/api/v1/shots?limit=1", "/decaid/api/v1/beans"]) {
    expect((await voice.request(path)).status).toBe(200);
    for (const headers of [{ host: "other.ts.net:8443" }, { origin: "http://" + host }, { origin: "https://localhost" },
      { origin: "https://crema.test.ts.net" }, { "sec-fetch-site": "cross-site" }]) {
      expect((await voice.request(path, { headers })).status).toBe(403);
    }
  }
  for (const path of ["/api/identify", "/decaid/api/v1/machine/state/idle", "/api/voice/turn"]) {
    expect((await voice.request(path, { method: "POST", headers: { origin: "https://localhost" } })).status).toBe(403);
  }
  expect((await voice.request("/decaid/ws/v1/devices")).status).toBe(404);
  const form = new FormData();
  form.set("images", new File(["photo"], "bag.jpg", { type: "image/jpeg" }));
  form.set("offline", "true");
  expect((await voice.request("/api/identify", { method: "POST", body: form })).status).toBe(200);
});

it("attaches a Live upgrade only to the split voice port when opted in", async () => {
  const on = vi.fn();
  vi.mocked(serve).mockReturnValue({ on } as unknown as ReturnType<typeof serve>);
  const [main, voice] = await start("9011", undefined, true);
  expect(on).toHaveBeenCalledTimes(2); // One dispatcher per full listener.
  for (const asset of ["/voice/live.js", "/voice/live-audio.js"]) {
    expect((await main.request(asset)).status).toBe(404);
    expect((await voice.request(asset)).status).toBe(200);
  }
  const path = "/api/voice/live/ticket";
  expect((await main.request(path, { method: "POST" })).status).toBe(404);
  expect((await voice.request(path, { method: "POST" })).status).toBe(401);
});

it.each([undefined, "1"])("ignores the Live flag without split listeners (voice-only %s)", async only => {
  const on = vi.fn();
  vi.mocked(serve).mockReturnValue({ on } as unknown as ReturnType<typeof serve>);
  const [server] = await start(undefined, only, true);
  expect(on).toHaveBeenCalledTimes(only ? 0 : 1);
  expect((await server.request("/voice/live.js")).status).toBe(404);
});

it.each([undefined, "1"])("keeps the single listener with CREMA_VOICE_ONLY=%s", async only => {
  const listeners = await start(undefined, only);
  expect(listeners).toHaveLength(1);
  const [main] = listeners;
  expect(main.port).toBe(9010);
  expect((await main.request("/voice")).status).toBe(200);
  expect((await main.request("/api/config")).status).toBe(only ? 404 : 200);
  expect((await main.request("/")).status).toBe(only ? 404 : 200);
});

it.each(["9010", "", "0", "-1", "65536", "8788.5", "8788x"])("rejects voice port %s before binding", async port => {
  await expect(start(port)).rejects.toThrow(/CREMA_VOICE_PORT/);
  expect(serve).not.toHaveBeenCalled();
});

it("never adds a full server to a voice-only deployment", async () => {
  await expect(start("9011", "1")).rejects.toThrow(/CREMA_VOICE_ONLY/);
  expect(serve).not.toHaveBeenCalled();
});
