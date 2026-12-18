import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../server/app.js";
import { ProviderChain } from "../server/llm/index.js";

const host = "crema.test.ts.net:8443", origin = "https://" + host;
let upstream: Server, front: ReturnType<typeof serve>;
let hits: string[];
beforeEach(async () => {
  hits = [];
  upstream = createServer((req, res) => { hits.push(req.url ?? ""); res.end("{}"); });
  await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r));
  const decaidUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const app = createApp({ llm: new ProviderChain(["mock"]), decaidUrl, external: new URL(origin) });
  front = serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  await new Promise(r => front.once("listening", r));
});
afterEach(() => { front.close(); upstream.close(); });

function get(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: (front.address() as AddressInfo).port, path, headers: { host, origin } },
      res => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("error", reject);
    req.end();
  });
}

it("only forwards paths that stay under /api/v1/ after normalization", async () => {
  for (const path of ["/decaid/api/v1/../x", "/decaid/api/v1/%2e%2e/x", "/decaid/api/v1/%2E%2E/ws/v1/devices",
    "/decaid/api/v1/./../ws/v1/devices", "/decaid/ws/v1/devices"]) {
    expect(await get(path), path).toBe(404);
  }
  expect(hits).toEqual([]);
  expect(await get("/decaid/api/v1/machine/state")).toBe(200);
  expect(hits).toEqual(["/api/v1/machine/state"]);
});
