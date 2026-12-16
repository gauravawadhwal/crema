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
const unmeteredFrameCost = 20; // US$0.001 per streamed second
const speechRms = 650, speechFrames = 5; // PCM16 level heard for 100 ms in total
const failed = "Live connection lost. Reconnect or use push to talk.";
const limited = "Live limit reached. Use push to talk or try later.";
const off = "Can’t verify AI is on. Check Crema Settings and Decaid.";

// A server-owned rolling budget. Reserve a complete call before opening it.
// On close, charge reported usage plus the unmetered tail and release the rest.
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
      settle(tail: number) {
        call.cost = Math.max(spent, Math.min(sessionLimit, spent + tail));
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
        socket.on("error", () => socket.destroy());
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
  let metered = false, missingSince = 0, unmeteredFrames = 0, finishing = 0;
  let outputBytes = 0, textLength = 0, inputLength = 0, inputStarted = 0, interrupted = false;
  let completed = false, loudFrames = 0, bargeIn = "";
  let lookup: string | undefined, usedTool = false;
  let allowance = 25, lastFrame = heartbeat;
  const calls = new Set<string>();

  function end(reason?: string, refresh = false) {
    if (signal.aborted) return;
    abort.abort();
    clearInterval(clock);
    bill.settle(unmeteredFrames * unmeteredFrameCost);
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
  function finish() {
    send({ type: "turn", interrupted: false, finish: limited });
    end(limited);
  }
  function lost() {
    if (finishing) finish();
    else end(failed);
  }
  function hear(text: string) {
    completed = false;
    inputStarted ||= Date.now();
    inputLength += text.length;
    if (inputLength > 1200) return end(limited);
    touch();
    send({ type: "input", text });
  }
  async function verify() {
    const now = Date.now();
    await store.liveSettings(AbortSignal.any([signal, AbortSignal.timeout(1500)]));
    validated = now;
  }
  const clock = setInterval(() => {
    const now = Date.now();
    if (finishing) {
      if (now - finishing >= 1000) finish();
      return;
    }
    if (now >= deadline) return end(ready ? limited : failed);
    if (!validated) return;
    if (ready && (now - heartbeat >= 6000 || (missingSince && now - missingSince > 1000))) return end(failed);
    if (now - validated >= 5000) return end(off);
    if (!checking && now - validated >= 3000) {
      checking = true;
      void verify().catch(() => end(off)).finally(() => { checking = false; });
    }
    if (!ready) return;
    if (inputStarted && now - inputStarted >= 30_000) return end("Try a shorter question or use push to talk.");
    if (now - activity >= 30_000) return end("Live ended after silence. Mic off.");
    if (!warning && now - activity >= 20_000) {
      warning = true;
      send({ type: "idle" });
    }
  }, 250);
  phone.once("close", () => end());
  phone.on("message", (data, binary) => {
    if (signal.aborted || finishing) return;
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
    unmeteredFrames++;
    let power = 0;
    for (let i = 0; i < data.length; i += 2) power += data.readInt16LE(i) ** 2;
    if (Math.sqrt(power / (data.length / 2)) > speechRms) loudFrames++;
    upstream(gemini.microphone(data));
  });

  async function read(id: string, result: Extract<ReturnType<typeof context.read>, { data: object }>) {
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
      const funded = bill.charge(msg.cost);
      unmeteredFrames = 0;
      if (missingSince) missingSince = 0;
      else metered = true;
      if (!funded && !finishing) return end(limited);
    }
    if (finishing) {
      if (msg.input) send({ type: "input", text: msg.input, late: true });
      if (msg.output) send({ type: "output", text: msg.output, late: true });
      return;
    }
    if (msg.cancelled?.some(id => id === lookup)) lookup = undefined;
    if (msg.interrupted) {
      lookup = undefined;
      interrupted = true;
      completed = false;
      send({ type: "interrupted" });
    }
    for (const { id, args } of msg.lookups) {
      if (calls.has(id)) return end(failed);
      calls.add(id);
      const result = context.read(args);
      if ("error" in result) upstream(gemini.toolResult(id, result));
      else if (usedTool || interrupted) {
        upstream(gemini.toolResult(id, { error: "Only one lookup per question. Answer from the data you have." }));
      } else {
        lookup = id;
        usedTool = true;
        send({ type: "checking" });
        void read(id, result).catch(() => end(failed));
      }
    }
    if (msg.audio.length || msg.lookups.length) completed = false;
    if (msg.input) {
      if (interrupted) bargeIn += msg.input;
      else if (!msg.complete && completed && loudFrames < speechFrames) {
        noise = 0;
        touch();
        send({ type: "input", text: msg.input, late: true });
      } else hear(msg.input);
    }
    if (!interrupted) {
      if (msg.output || msg.audio.length || msg.lookups.length) inputStarted = 0;
      if (msg.output && completed) send({ type: "output", text: msg.output, late: true });
      else if (msg.output) {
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
      metered = false;
      noise = inputLength || bargeIn ? 0 : noise + 1;
      // Give a fifth answer's usage report and trailing captions one second to arrive.
      const final = ++turns >= 5;
      if (final && !interrupted && noise < 2) {
        finishing = Date.now();
        return;
      }
      send({ type: "turn", interrupted });
      if (noise >= 2) return end("Too noisy. Mic off. Try push to talk after grinding.");
      if (final) return end(limited);
      touch();
      outputBytes = textLength = inputLength = inputStarted = 0;
      completed = !interrupted;
      loudFrames = 0;
      usedTool = interrupted = false;
      if (bargeIn) hear(bargeIn);
      bargeIn = "";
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
      try { receive(raw.toString()); } catch { lost(); }
    });
    socket.once("error", lost);
    socket.once("close", lost);
  }
  void startSession().catch(() => end(failed));
}
