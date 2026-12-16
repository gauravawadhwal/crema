import type { ServerType } from "@hono/node-server";
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { z } from "zod";
import * as gemini from "./gemini-live.js";
import { liveContext } from "./live-context.js";
import { ShotId, shotStore } from "./shots.js";
import { Turn } from "./turn.js";

const Start = z.strictObject({ id: ShotId.nullable(), timeZone: Turn.shape.timeZone });
const Ticket = z.strictObject({ ticket: z.string().length(43) });
type Start = z.infer<typeof Start>;
type Reader = Pick<ReturnType<typeof shotStore>, "snapshot" | "liveSettings">;
const sessionLimit = 80_000, dayLimit = 800_000; // USD millionths, one process
const failed = "Live connection lost. Reconnect or use push to talk.";
const limited = "Live limit reached. Use push to talk or try later.";
const off = "Can’t verify AI is on. Check Crema Settings and Decaid.";

// A server-owned rolling budget. Reserve a complete call before opening it.
// Charge the reservation on a disconnect with outstanding unmetered audio.
export function liveBudget() {
  const calls: { at: number; cost: number }[] = [];
  function available(now: number) {
    while (calls.length && calls[0].at <= now - 86_400_000) calls.shift();
    return calls.reduce((sum, c) => sum + c.cost, 0) + sessionLimit <= dayLimit;
  }
  function reserve(now: number) {
    if (!available(now)) return;
    const call = { at: now, cost: sessionLimit };
    calls.push(call);
    let spent = 0;
    return {
      charge(cost: number) {
        spent += cost;
        call.cost = Math.max(spent, sessionLimit);
        return spent < sessionLimit;
      },
      settle(unmetered: boolean) {
        if (!unmetered) call.cost = spent;
      },
    };
  }
  return { available, reserve };
}

export function createLiveRelay(decaidUrl: string, origin: string, key: string, open = gemini.openGemini) {
  let url: URL;
  try { url = new URL(origin); } catch { return; }
  if (url.protocol !== "https:" || url.origin !== origin || url.hostname.includes("*") || !key.trim()) return;
  const store = shotStore(decaidUrl);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const tickets = new Map<string, { start: Start; expires: number }>();
  const starts: number[] = [];
  const budget = liveBudget();
  let active = false;
  const allowed = (host?: string, from?: string, site?: string) =>
    host === url.host && from === origin && (site === undefined || site === "same-origin");
  function available() {
    const now = Date.now();
    while (starts.length && starts[0] <= now - 60_000) starts.shift();
    for (const [k, t] of tickets) if (t.expires <= now) tickets.delete(k);
    return !active && starts.length < 3 && budget.available(now);
  }
  function accept(phone: WebSocket) {
    const timer = setTimeout(() => phone.terminate(), 3000);
    phone.on("error", () => phone.terminate());
    phone.once("close", () => clearTimeout(timer));
    phone.once("message", (raw, binary) => {
      clearTimeout(timer);
      try {
        const { ticket } = Ticket.parse(binary ? null : JSON.parse(raw.toString()));
        const t = tickets.get(ticket);
        tickets.delete(ticket);
        if (!t || t.expires <= Date.now() || active) return phone.close(1008);
        const bill = budget.reserve(Date.now());
        if (!bill) return phone.close(1008);
        active = true;
        tickets.clear();
        session(phone, t.start, store, () => open(key), bill, () => { active = false; });
      } catch { phone.close(1008); }
    });
  }
  return {
    origin, host: url.host, allowed,
    async ready(signal: AbortSignal) {
      if (!available()) return false;
      try {
        await store.liveSettings(AbortSignal.any([signal, AbortSignal.timeout(2000)]));
        return available();
      } catch { return false; }
    },
    async issue(body: unknown, signal: AbortSignal) {
      const input = Start.safeParse(body);
      if (!input.success) return;
      if (!available()) return null;
      starts.push(Date.now());
      await store.liveSettings(AbortSignal.any([signal, AbortSignal.timeout(2000)]));
      const ticket = randomBytes(32).toString("base64url");
      tickets.set(ticket, { start: input.data, expires: Date.now() + 15_000 });
      return { ticket };
    },
    attach(server: ServerType) {
      server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const h = req.headers;
        if (req.method !== "GET" || req.url !== "/api/voice/live" || wss.clients.size >= 4 ||
          !allowed(h.host, h.origin, h["sec-fetch-site"] as string | undefined) ||
          req.headersDistinct.host?.length !== 1 || req.headersDistinct.origin?.length !== 1) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        wss.handleUpgrade(req, socket, head, accept);
      });
    },
  };
}

export type LiveRelay = ReturnType<typeof createLiveRelay>;
type Bill = NonNullable<ReturnType<ReturnType<typeof liveBudget>["reserve"]>>;

function session(phone: WebSocket, start: Start, store: Reader, connect: () => WebSocket, bill: Bill, release: () => void) {
  const abort = new AbortController(), { signal } = abort;
  let provider: WebSocket | undefined, context: ReturnType<typeof liveContext>;
  let ready = false, heartbeat = Date.now(), deadline = heartbeat + 10_000, activity = heartbeat;
  let validated = 0, checking = false, warning = false, turns = 0, noise = 0;
  let metered = false, outstanding = false, missingSince = 0;
  let outputBytes = 0, textLength = 0, inputLength = 0, inputStarted = 0, interrupted = false;
  let lookup: string | undefined, usedTool = false;
  let allowance = 25, lastFrame = heartbeat;
  const calls = new Set<string>();

  function end(reason?: string, refresh = false) {
    if (signal.aborted) return;
    abort.abort();
    clearInterval(clock);
    bill.settle(outstanding || !!missingSince);
    release();
    if (provider?.readyState === WebSocket.OPEN) provider.close(1000);
    else if (provider?.readyState === WebSocket.CONNECTING) provider.terminate();
    if (phone.readyState === WebSocket.OPEN) {
      if (reason) phone.send(JSON.stringify({ type: "end", reason, refresh }));
      phone.close(1000);
    }
  }
  function send(event: object) {
    if (signal.aborted || phone.readyState !== WebSocket.OPEN) return;
    if (phone.bufferedAmount > 256_000) return end(failed);
    phone.send(Buffer.isBuffer(event) ? event : JSON.stringify(event));
  }
  function upstream(event: object) {
    if (signal.aborted) return;
    if (provider?.readyState !== WebSocket.OPEN || provider.bufferedAmount > 32_000) return end(failed);
    provider.send(JSON.stringify(event));
  }
  function touch() { activity = Date.now(); warning = false; }
  async function verify() {
    const now = Date.now();
    await store.liveSettings(AbortSignal.any([signal, AbortSignal.timeout(1500)]));
    validated = now;
  }
  const clock = setInterval(() => {
    const now = Date.now();
    if (now >= deadline) return end(ready ? limited : failed);
    if (!ready) return;
    if (now - heartbeat >= 6000 || (missingSince && now - missingSince > 1000)) return end(failed);
    if (now - validated >= 5000) return end(off);
    if (!checking && now - validated >= 3000) {
      checking = true;
      void verify().catch(() => end(off)).finally(() => { checking = false; });
    }
    if (inputStarted && now - inputStarted >= 30_000) return end("Try a shorter question or use push to talk.");
    if (now - activity >= 30_000) return end("Live ended after silence. Mic off.");
    if (!warning && now - activity >= 20_000) {
      warning = true;
      send({ type: "idle" });
    }
  }, 250);
  phone.once("close", () => end());
  phone.on("message", (data, binary) => {
    if (signal.aborted) return;
    const now = Date.now();
    if (!ready || now >= deadline || now - heartbeat >= 6000 || now - validated >= 5000) return end(failed);
    if (!binary) {
      const control = data.toString();
      if (control === "ping") { heartbeat = now; send({ type: "pong" }); }
      else if (control === "keep" && warning) touch();
      else end(failed);
      return;
    }
    // One 20 ms 16 kHz PCM16 mono packet. Permit short scheduling bursts only.
    allowance = Math.min(25, allowance + (now - lastFrame) / 20);
    lastFrame = now;
    if (!Buffer.isBuffer(data) || data.length !== 640 || allowance < 1) return end(failed);
    allowance--;
    if (missingSince) return;
    outstanding = true;
    upstream(gemini.microphone(data));
  });

  async function read(id: string, args: unknown) {
    const result = context.read(args);
    await verify();
    if (signal.aborted || lookup !== id) return;
    lookup = undefined;
    send({ type: "records", cards: result.cards, coffees: result.coffees });
    upstream(gemini.toolResult(id, result.data));
  }
  function receive(raw: string) {
    if (signal.aborted) return;
    const msg = gemini.parseGemini(raw);
    if (msg.ready) {
      if (ready || Date.now() - validated >= 5000) return end(failed);
      ready = true;
      heartbeat = Date.now();
      deadline = heartbeat + 120_000;
      touch();
      send({ type: "ready" });
    }
    if (!ready) return end(failed);
    if (msg.cost) {
      if (!bill.charge(msg.cost)) return end(limited);
      if (missingSince) { missingSince = 0; outstanding = false; }
      else metered = true;
    }
    if (msg.cancelled?.some(id => id === lookup)) lookup = undefined;
    if (msg.interrupted) {
      lookup = undefined;
      interrupted = true;
      send({ type: "interrupted" });
    }
    if (msg.lookup) {
      const { id, args } = msg.lookup;
      if (usedTool || calls.has(id) || interrupted) return end(failed);
      calls.add(id);
      lookup = id;
      usedTool = true;
      send({ type: "checking" });
      void read(id, args).catch(() => end(failed));
    }
    if (!interrupted) {
      if (msg.input) {
        inputStarted ||= Date.now();
        inputLength += msg.input.length;
        if (inputLength > 1200) return end(limited);
        touch();
        send({ type: "input", text: msg.input });
      }
      if (msg.output || msg.audio.length || msg.lookup) inputStarted = 0;
      if (msg.output) {
        textLength += msg.output.length;
        if (textLength > 4000) return end(limited);
        send({ type: "output", text: msg.output });
      }
      for (const audio of msg.audio) {
        outputBytes += audio.length;
        if (outputBytes > 15 * 48_000) return end(limited);
        send(audio);
      }
    }
    if (msg.complete) {
      if (missingSince || lookup) return end(failed);
      if (!metered) missingSince = Date.now();
      outstanding = !metered;
      metered = false;
      noise = inputLength ? 0 : noise + 1;
      // Let only a normal, fully metered fifth answer finish playing locally.
      const final = ++turns >= 5;
      send({ type: "turn", interrupted, finish: final && !interrupted && !outstanding && noise < 2 ? limited : undefined });
      if (noise >= 2) return end("Too noisy. Mic off. Try push to talk after grinding.");
      if (final) return end(limited);
      touch();
      outputBytes = textLength = inputLength = inputStarted = 0;
      usedTool = interrupted = false;
    }
  }
  async function startSession() {
    const snapshot = await store.snapshot(signal);
    if (signal.aborted) return;
    if ((snapshot.shots[0]?.id ?? null) !== start.id) return end("Latest changed. Go back to refresh the shot.", true);
    context = liveContext(snapshot, start.timeZone);
    await verify();
    if (signal.aborted) return;
    const socket = provider = connect();
    socket.once("open", () => upstream(gemini.setup(context.initial)));
    socket.on("message", raw => {
      try { receive(raw.toString()); } catch { end(failed); }
    });
    socket.once("error", () => end(failed));
    socket.once("close", () => end(failed));
  }
  void startSession().catch(() => end(failed));
}
