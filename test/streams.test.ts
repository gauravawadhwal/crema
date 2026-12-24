import { once } from "node:events";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../server/app.js";
import { ProviderChain } from "../server/llm/index.js";
import { attachStreams } from "../server/streams.js";

const host = "crema.test.ts.net:8443", origin = "https://" + host;
const base = "/decaid/ws/v1/", devices = base + "devices";
let tablet: WebSocketServer;
const listeners: ReturnType<typeof serve>[] = [];
let upstream: WebSocket;
const requests: { url?: string; headers: IncomingHttpHeaders }[] = [];
const received: unknown[] = [];
beforeEach(async () => {
  requests.length = received.length = 0;
  tablet = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(tablet, "listening");
  tablet.on("connection", (ws, req) => {
    requests.push({ url: req.url, headers: req.headers });
    upstream = ws;
    ws.on("message", m => received.push(m));
    ws.send(JSON.stringify({ path: req.url }));
  });
});
afterEach(() => {
  for (const ws of tablet.clients) ws.terminate();
  tablet.close();
  for (const s of listeners.splice(0)) s.close();
});

async function listen(external?: URL) {
  const port = (tablet.address() as AddressInfo).port;
  const decaidUrl = `http://machine:fixture-secret@127.0.0.1:${port}/?secret=fixture-query`;
  const app = createApp({ llm: new ProviderChain(["mock"]), decaidUrl, external });
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  listeners.push(server);
  attachStreams(server, decaidUrl, external);
  await once(server, "listening");
  return { app, address: "ws://127.0.0.1:" + (server.address() as AddressInfo).port };
}

it("relays exactly the six text streams without fetch metadata, browser credentials or upstream secrets", async () => {
  const { app, address } = await listen(new URL(origin));
  const headers = { host, origin, cookie: "session=browser", authorization: "Bearer browser", "sec-fetch-site": "same-origin" };
  const config = await (await app.request("/api/config", { headers })).text();
  expect(config.includes("fixture-")).toBe(false);
  for (const path of ["devices", "machine/snapshot", "machine/shotState", "machine/waterLevels", "scale/snapshot", "plugins/time-to-ready.reaplugin/timeToReady"]) {
    const ws = new WebSocket(address + base + path, { headers });
    const [frame, binary] = await once(ws, "message");
    expect(binary).toBe(false);
    expect(JSON.parse(frame.toString())).toEqual({ path: "/ws/v1/" + path });
    const h = requests.at(-1)!.headers;
    expect(h.origin).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(h.authorization !== headers.authorization).toBe(true);
    expect(Object.keys(h).some(k => k.startsWith("sec-fetch-"))).toBe(false);
    const closed = once(upstream, "close");
    ws.close();
    await closed;
  }
});

it("refuses unlisted paths, queries, foreign, missing or mismatched origins before contacting Decaid", async () => {
  const { address } = await listen(new URL(origin));
  const refuse = (path: string, headers: Record<string, string>) =>
    expect(once(new WebSocket(address + path, { headers }), "open")).rejects.toThrow("403");
  for (const path of [devices + "?url=other", devices + "/", base + "%64evices", base + "machine/shotSettings",
    "/decaid/api/v1/machine/state", "/api/voice/live", "/ws/v1/devices"]) await refuse(path, { host, origin });
  for (const headers of [{ host }, { host, origin: "null" }, { host, origin: "http://" + host },
    { host, origin: "https://crema.test.ts.net" }, { host: "localhost", origin },
    { host: "localhost", origin: "https://localhost" }, { host, origin, "sec-fetch-site": "same-site" }]) {
    await refuse(devices, headers);
  }
  expect(requests).toHaveLength(0);
});

it("keeps LAN upgrades same-origin and read-only, and propagates a drop for a fresh connection", async () => {
  const { address } = await listen();
  for (const host of ["untrusted.example", "crema.lan:8787"]) {
    const headers = { host, origin: host.endsWith("8787") ? "http://crema.lan" : "http://" + host };
    await expect(once(new WebSocket(address + devices, { headers }), "open")).rejects.toThrow("403");
  }
  const connect = () => new WebSocket(address + devices, { origin: address.replace("ws:", "http:") });
  const first = connect();
  await once(first, "message");
  upstream.close(1008, "fixture-secret");
  const [code, reason] = await once(first, "close");
  expect(code).toBe(1011);
  expect(reason.length).toBe(0);
  const next = connect();
  await once(next, "message");
  const closed = once(upstream, "close");
  next.send(JSON.stringify({ command: "scan", connect: true }));
  expect((await once(next, "close"))[0]).toBe(1008);
  await closed;
  expect(requests).toHaveLength(2);
  expect(received).toEqual([]);
});
