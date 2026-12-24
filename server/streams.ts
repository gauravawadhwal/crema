import type { ServerType } from "@hono/node-server";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { knownName } from "./browser-access.js";
import type { LiveRelay } from "./voice/live-relay.js";

const streams = new Set([
  "/decaid/ws/v1/machine/snapshot",
  "/decaid/ws/v1/machine/waterLevels",
  "/decaid/ws/v1/machine/shotState",
  "/decaid/ws/v1/scale/snapshot",
  "/decaid/ws/v1/devices",
  "/decaid/ws/v1/plugins/time-to-ready.reaplugin/timeToReady",
]);

function sameOrigin(req: IncomingMessage, external?: URL) {
  const { host, origin } = req.headers;
  const site = req.headers["sec-fetch-site"];
  if (req.headersDistinct.host?.length !== 1 || req.headersDistinct.origin?.length !== 1 ||
    !host || !origin || (site !== undefined && site !== "same-origin")) return false;
  // Serve terminates TLS. Only the configured external origin can use that listener.
  if (external) return host === external.host && origin === external.origin;
  if (!knownName(host) || origin !== "http://" + host) return false;
  try { return new URL(origin).origin === origin; } catch { return false; }
}

// Upgrades bypass Hono. Exactly one handler owns each socket, including refusals.
export function attachStreams(server: ServerType, decaidUrl: string, external?: URL, live?: LiveRelay) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    if (live && req.url === "/api/voice/live") return live.upgrade(req, socket, head);
    // Match the raw request target before URL parsing can normalize it.
    if (req.method !== "GET" || !req.url || !streams.has(req.url) || !sameOrigin(req, external)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const target = new URL(req.url.slice("/decaid".length), decaidUrl);
    target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
    wss.handleUpgrade(req, socket, head, phone => {
      // Fresh handshake. Never copy browser headers, negotiate client protocols
      // upstream, forward commands, or expose upstream errors and close reasons.
      const tablet = new WebSocket(target, {
        followRedirects: false, handshakeTimeout: 8000, perMessageDeflate: false, maxPayload: 1024 * 1024,
      });
      const end = () => {
        if (tablet.readyState < WebSocket.CLOSING) tablet.terminate();
        if (phone.readyState === WebSocket.OPEN) phone.close(1011);
      };
      phone.on("error", end).once("close", end);
      phone.once("message", () => phone.close(1008));
      tablet.on("error", end).once("close", end);
      tablet.on("message", (data, binary) => {
        // Disconnect slow readers so the existing retry loop gets fresh readings.
        if (binary || phone.readyState !== WebSocket.OPEN || phone.bufferedAmount > 256_000) return end();
        phone.send(data, { binary: false });
      });
    });
  });
}
