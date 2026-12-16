import { serve } from "@hono/node-server";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createVoiceApp } from "../server/voice/app.js";
import { createLiveRelay, liveBudget } from "../server/voice/live-relay.js";
import { costMicros, parseGemini } from "../server/voice/gemini-live.js";
import { fixture, key, token } from "./voice-fixture.js";

const host = "crema.test.ts.net:8443", origin = "https://" + host;
const headers = { host, origin, "sec-fetch-site": "same-origin", "x-crema-live": "1", "content-type": "application/json" };
const start = { id: "kenya2", timeZone: "Australia/Sydney" };
const ticketPath = "/api/voice/live/ticket";
let f: Awaited<ReturnType<typeof fixture>>;
let server: ReturnType<typeof serve>, provider: WebSocketServer, upstream: WebSocket;
let app: ReturnType<typeof createVoiceApp>, address: string;
const phones = new Set<WebSocket>();
const fromServer: any[] = [], fromPhone: any[] = [];
const send = (payload: unknown) => upstream.send(JSON.stringify(payload));
const usage = { promptTokenCount: 200, responseTokenCount: 15, totalTokenCount: 215 };
const call = (args: unknown, name = "read_context") => ({ toolCall: { functionCalls: [{ id: "lookup", name, args }] } });
const pcm = Buffer.alloc(960);
const modelTurn = { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm.toString("base64") } }] };
let relay: NonNullable<ReturnType<typeof createLiveRelay>>;

beforeEach(async () => {
  vi.stubEnv("GEMINI_API_KEY", key);
  vi.stubEnv("CREMA_VOICE_PAIRING", undefined);
  fromServer.length = fromPhone.length = 0;
  f = await fixture();
  provider = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(provider, "listening");
  provider.on("connection", socket => {
    upstream = socket;
    socket.on("message", raw => {
      const data = JSON.parse(raw.toString());
      fromPhone.push(data);
      if (data.setup) send({ setupComplete: {} });
    });
  });
  relay = createLiveRelay(f.decaidUrl, origin, key, () =>
    new WebSocket("ws://127.0.0.1:" + (provider.address() as AddressInfo).port))!;
  app = createVoiceApp(f.decaidUrl, relay);
  server = serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  relay.attach(server);
  await once(server, "listening");
  address = "ws://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/voice/live";
});
afterEach(() => {
  for (const phone of phones) phone.terminate();
  phones.clear();
  for (const ws of provider.clients) ws.terminate();
  provider.close();
  server.close();
  f.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function post(h: Record<string, string> = headers, body: unknown = start) {
  return app.request(ticketPath, { method: "POST", headers: h, body: JSON.stringify(body) });
}
async function ticket() {
  const response = await post();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return (await response.json() as { ticket: string }).ticket;
}
async function phone() {
  const ws = new WebSocket(address, { headers });
  phones.add(ws);
  ws.on("message", (raw, binary) => fromServer.push(binary ? raw : JSON.parse(raw.toString())));
  await once(ws, "open");
  return ws;
}
async function begin() {
  fromServer.length = 0;
  const t = await ticket();
  const ws = await phone();
  ws.send(JSON.stringify({ ticket: t }));
  await vi.waitFor(() => expect(fromServer.some(m => m.type === "ready")).toBe(true));
  return ws;
}

it("requires an opt-in split listener, canonical HTTPS origin, key and live AI setting", async () => {
  const disabled = createVoiceApp(f.decaidUrl);
  expect((await disabled.request(ticketPath, { method: "POST", headers })).status).toBe(404);
  expect((await disabled.request("/voice/live.js")).status).toBe(404);
  for (const bad of ["", "https://*.ts.net", "http://" + host, origin + "/voice", origin + "?x=1", "https://user@" + host]) {
    expect(createLiveRelay(f.decaidUrl, bad, key)).toBeUndefined();
  }
  expect(createLiveRelay(f.decaidUrl, origin, "")).toBeUndefined();
  const page = await app.request("/voice");
  expect(page.headers.get("content-security-policy")).toContain("connect-src 'self' wss://" + host + ";");
  expect((await page.text()).includes(key)).toBe(false);
  const latest = async () => (await app.request("/api/voice/latest", { headers })).json() as Promise<{ live: boolean }>;
  expect((await latest()).live).toBe(true);
  f.aiEnabled = false;
  expect((await latest()).live).toBe(false);
  expect((await post()).status).toBe(403);
  expect(provider.clients.size).toBe(0);
});

it("applies exact origin and Fetch Metadata on both protocols, even with pairing off", async () => {
  for (const bad of [{ origin: "null" }, { origin: "http://" + host }, { host: "other.ts.net:8443" },
    { origin: "https://crema.test.ts.net" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
    const h = { ...headers, ...bad };
    expect((await post(h)).status).toBe(403);
    const ws = new WebSocket(address, { headers: h });
    await expect(once(ws, "open")).rejects.toThrow("403");
  }
  const { origin: _, ...missing } = headers;
  expect((await post(missing)).status).toBe(403);
  await expect(once(new WebSocket(address, { headers: missing }), "open")).rejects.toThrow("403");
  await expect(once(new WebSocket(address + "?ticket=bad", { headers }), "open")).rejects.toThrow("403");
  expect((await post({ ...headers, "x-crema-live": "" })).status).toBe(403);
  expect((await post(headers, { ...start, tools: [] })).status).toBe(400);
  expect(f.requests).toHaveLength(0);
});

it("keeps optional pairing on ticket issuance and independently limits starts", async () => {
  vi.stubEnv("CREMA_VOICE_PAIRING", "on");
  vi.stubEnv("CREMA_VOICE_TOKEN", token);
  app = createVoiceApp(f.decaidUrl, relay);
  expect((await post()).status).toBe(401);
  const paired = { ...headers, authorization: "Bearer " + token };
  for (let i = 0; i < 3; i++) expect((await post(paired)).status).toBe(200);
  expect((await post(paired)).status).toBe(429);
});

it("rejects early audio, expired and replayed tickets, and conflicting sessions before Gemini", async () => {
  const bad = await phone();
  bad.send(Buffer.alloc(640));
  await once(bad, "close");
  const old = await ticket(), expired = await phone();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
  expired.send(JSON.stringify({ ticket: old }));
  await once(expired, "close");
  clock.mockRestore();
  expect(provider.clients.size).toBe(0);
  const t = await ticket(), first = await phone();
  first.send(JSON.stringify({ ticket: t }));
  await vi.waitFor(() => expect(fromServer.length).toBe(1));
  expect((await post()).status).toBe(429);
  first.close();
  await once(first, "close");
  const replay = await phone();
  replay.send(JSON.stringify({ ticket: t }));
  await once(replay, "close");
  expect(fromPhone.filter(m => m.setup)).toHaveLength(1);
});

it("pins records, forwards only PCM, validates lookups and keeps notes and machine writes out of Live", async () => {
  f.shots[0].annotations.espressoNotes = "A private note";
  const ws = await begin();
  const setup = fromPhone[0].setup;
  expect(setup.model).toBe("models/gemini-4-live");
  expect(setup.tools[0].functionDeclarations.map((d: any) => d.name)).toEqual(["read_context"]);
  const prompt = setup.systemInstruction.parts[0].text;
  expect(prompt).toContain("Kipchoge Ridge");
  expect(prompt).toContain("targetDoseG");
  expect(prompt).not.toMatch(/private note|kenya2|Cloudline|1\.45/);
  ws.send(Buffer.alloc(640));
  await vi.waitFor(() => expect(fromPhone.length).toBe(2));
  expect(fromPhone[1].realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
  send(call({ kind: "recent" }));
  await vi.waitFor(() => expect(fromPhone.length).toBe(3));
  const result = fromPhone[2].toolResponse.functionResponses[0];
  expect(result.response.records[1]).toMatchObject({ ref: "S2", grind: "1.45" });
  expect(JSON.stringify(result)).not.toMatch(/private note|kenya1/);
  send({ serverContent: { inputTranscription: { text: "Compare" }, outputTranscription: { text: "Both" }, modelTurn } });
  send({ serverContent: { interrupted: true } });
  send({ serverContent: { turnComplete: true }, usageMetadata: usage });
  await vi.waitFor(() => expect(fromServer.some(m => m.type === "turn" && m.interrupted)).toBe(true));
  expect(fromServer.some(m => m.type === "records" && m.cards.length === 2)).toBe(true);
  expect(fromServer.filter(m => m.type).map(m => m.type)).toEqual(["ready","checking","records","input","output","interrupted","turn"]);
  expect(fromServer.some(m => Buffer.isBuffer(m) && m.equals(pcm))).toBe(true);
  send({ toolCall: { functionCalls: [{ id: "beans", name: "read_context", args: { kind: "open_coffees" } }] } });
  await vi.waitFor(() => expect(fromPhone.length).toBe(4));
  expect(JSON.stringify(fromPhone[3])).toContain("Cloudline");
  send({ goAway: { timeLeft: "20s" } });
  await once(ws, "close");
  expect(f.writes).toHaveLength(0);
  expect(f.requests.every(r => r.startsWith("GET ") && !/machine|workflow/.test(r))).toBe(true);
});

it.each([call({ kind: "shot_detail", refs: ["S9"] }), call({ kind: "recent", url: "/machine" }),
  call({}, "save_note"), { error: { message: "private details" } }, { usageMetadata: { responseTokenCount: 9000 } },
])("closes on invalid tools, provider errors or excessive billing", async payload => {
  const ws = await begin();
  send(payload);
  await once(ws, "close");
  expect(fromPhone).toHaveLength(1);
  expect(JSON.stringify(fromServer).includes("private details")).toBe(false);
  expect(f.writes).toHaveLength(0);
});

it("aborts pending lookups on cancellation and drops the connection when AI is disabled", async () => {
  const ws = await begin();
  send(call({ kind: "recent" }));
  send({ toolCallCancellation: { ids: ["lookup"] } });
  send({ serverContent: { interrupted: true, turnComplete: true }, usageMetadata: usage });
  await vi.waitFor(() => expect(fromServer.some(m => m.type === "turn")).toBe(true));
  expect(fromPhone).toHaveLength(1);
  f.aiEnabled = false;
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 3400);
  await once(ws, "close");
  expect(fromServer.at(-1).reason).toContain("AI");
});

it("refuses to shift the conversation to another shot while connecting", async () => {
  const t = await ticket();
  f.shots.reverse();
  const ws = await phone();
  ws.send(JSON.stringify({ ticket: t }));
  await once(ws, "close");
  expect(fromServer.at(-1)).toMatchObject({ refresh: true, reason: expect.stringContaining("Latest changed") });
  expect(fromPhone).toHaveLength(0);
});

it("closes both sockets on unrecognised phone controls or an oversized packet", async () => {
  const ws = await begin();
  ws.send(JSON.stringify({ toolResponse: {} }));
  await once(ws, "close");
  await vi.waitFor(() => expect(provider.clients.size).toBe(0));
  const again = await begin();
  again.send(Buffer.alloc(1200));
  await once(again, "close");
  await vi.waitFor(() => expect(provider.clients.size).toBe(0));
});

it("enforces five turns and requires usage reporting", async () => {
  const ws = await begin();
  for (let i = 0; i < 5; i++) send({ serverContent: { inputTranscription: { text: "Test" }, turnComplete: true }, usageMetadata: usage });
  await once(ws, "close");
  const turns = fromServer.filter(m => m.type === "turn");
  expect(turns).toHaveLength(5);
  expect(turns.filter(m => m.finish)).toEqual([turns[4]]);
  const again = await begin();
  send({ serverContent: { turnComplete: true } });
  await once(again, "close");
  expect(fromServer.at(-1).reason).toContain("connection lost");
});

it("charges Gemini prices for repeated context, audio and text, reserving the unmetered balance", () => {
  expect(costMicros({
    promptTokenCount: 100, responseTokenCount: 100,
    promptTokensDetails: [{ modality: "TEXT", tokenCount: 40 }],
    responseTokensDetails: [{ modality: "AUDIO", tokenCount: 60 }, { modality: "TEXT", tokenCount: 40 }],
  })).toBe(1110);
  expect(parseGemini(JSON.stringify({ usageMetadata: { totalTokenCount: 100 } })).cost).toBe(1200);
  const budget = liveBudget();
  for (let i = 0; i < 10; i++) budget.reserve(0)!.settle(true);
  expect(budget.available(1000)).toBe(false);
  expect(budget.available(86_400_000)).toBe(true);
});

it.each([6500, 121_000])("stops on a missing heartbeat or the absolute time cap (%i ms)", async elapsed => {
  const ws = await begin();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + elapsed);
  await once(ws, "close");
  expect(fromServer.at(-1).reason).toContain(elapsed > 120_000 ? "limit" : "connection");
});

it("does not count automatic pings or empty audio as user activity", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const ws = await begin();
  const closed = once(ws, "close");
  for (let n = 1; n <= 10; n++) {
    clock.mockReturnValue(now + n * 3100);
    if (n === 10) break;
    ws.send("ping");
    ws.send(Buffer.alloc(640));
    await vi.waitFor(() => expect(fromServer.filter(m => m.type === "pong")).toHaveLength(n), { interval: 10 });
    // A settings refresh happens at each clock tick.
    await new Promise(resolve => setTimeout(resolve, 270));
  }
  await closed;
  expect(fromServer.some(m => m.type === "idle")).toBe(true);
  expect(fromServer.at(-1).reason).toContain("silence");
});

it("closes the provider connection on invalid audio format", async () => {
  const ws = await begin();
  send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/wav", data: "AA==" } }] } } });
  await once(ws, "close");
  expect(fromServer.some(Buffer.isBuffer)).toBe(false);
  await vi.waitFor(() => expect(provider.clients.size).toBe(0));
});

it("allows deliberate interruptions but stops after two turns without words", async () => {
  const ws = await begin();
  for (let i = 0; i < 2; i++) {
    send({ serverContent: { inputTranscription: { text: "Wait, what was the grind?" } } });
    send({ serverContent: { interrupted: true, turnComplete: true }, usageMetadata: usage });
  }
  await vi.waitFor(() => expect(fromServer.filter(m => m.type === "turn")).toHaveLength(2));
  expect(ws.readyState).toBe(WebSocket.OPEN);
  for (let i = 0; i < 2; i++) send({ serverContent: { turnComplete: true }, usageMetadata: usage });
  await once(ws, "close");
  expect(fromServer.at(-1).reason).toContain("noisy");
});
