// Fictional Decaid records and Gemini HTTP boundary, shared by Vitest and Playwright.
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { text } from "node:stream/consumers";
export const token = "test-only-pairing-token-for-voice";
export const key = "fictional-google-key";
export const transcript = "Sweet berry and dark chocolate, not sour. A little thin.";
export const answer = "You used 1.40 on the P80. The same 40 g took four seconds longer than Tuesday’s shot at 1.45.";

function shot(id: string, timestamp: string, grind: string, seconds: number) {
  return {
    id, timestamp,
    workflow: {
      profile: { title: "Lever Decline" },
      context: { coffeeName: "Kipchoge Ridge Kenya", coffeeRoaster: "Sunstone Roasters", grinderModel: "Lagom P80",
        grinderSetting: grind, targetDoseWeight: 18, targetYield: 40 },
    },
    measurements: Array.from({ length: seconds * 10 + 1 }, (_, i) => {
      const t = i / 10;
      return {
        machine: {
          timestamp: new Date(Date.parse(timestamp) + i * 100).toISOString(),
          pressure: t < 6 ? t * .5 : Math.min(3 + (t - 6) * 2.5, 8 - Math.max(0, t - 8) * .23),
          flow: t < 6 ? Math.min(6, t * 3, 12 - t * 1.6) : 2.4 - (t - 6) * .05,
        },
        scale: { weight: Math.max(0, (t - 6) / (seconds - 6)) * 40 },
      };
    }),
    annotations: {
      enjoyment: 8, actualYield: 40, espressoNotes: "",
      extras: { other: 7, crema: { body: 1, tasteTags: [] as string[], review: {
        version: 4, source: "claude-cli", sourceDetails: { model: "claude-sonnet-4-6" },
        coach: { headline: { sentence: "Pressure held through the middle and tapered smoothly into the finish." } },
        evidence: { private: "not sent to the model" },
      } } },
    },
  };
}

export function pcm(rate = 24000) {
  const data = Buffer.alloc(rate * 2 + 44);
  data.write("RIFF"); data.writeUInt32LE(rate * 2 + 36, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(rate * 2, 40);
  return data;
}

// Synthetic silence and placeholder metadata with the chunk sizes from a live Gemini response.
export function geminiWav() {
  const wav = Buffer.alloc(328_400);
  Buffer.from("52494646c802050057415645666d74201000000001000100c05d000080bb0000020010006461746180e40400", "hex").copy(wav);
  wav.write("C2PA", 320_684);
  wav.writeUInt32LE(7708, 320_688);
  return wav;
}

export async function fixture() {
  const shots = [shot("kenya2", "2026-12-09T21:42:00Z", "1.40", 27), shot("kenya1", "2026-12-07T21:10:00Z", "1.45", 23)];
  const requests: string[] = [];
  const calls: { url: string; body: any; headers: Headers }[] = [];
  const writes: any[] = [];
  const received: IncomingHttpHeaders[] = [];
  const server = createServer(async (req, res) => {
    received.push(req.headers);
    requests.push(req.method + " " + decaidUrl + req.url);
    // Decaid 0.9.5 treats even a lone Sec-Fetch-Mode as browser metadata.
    if (Object.keys(req.headers).some(name => name.startsWith("sec-fetch-")) &&
        !["same-origin", "none"].includes(req.headers["sec-fetch-site"] as string)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const reply = decaid(new URL(req.url!, decaidUrl), req.method!, await text(req));
      res.writeHead(reply.status, { "content-type": "application/json" }).end(await reply.text());
    } catch {
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing Decaid address");
  const decaidUrl = "http://127.0.0.1:" + addr.port;
  const state = {
    decaidUrl, received, close: () => server.close(),
    shots, requests, calls, writes, answer, audio: geminiWav(), aiEnabled: true, transcript, fail: false,
    fetch: async (url: string, init: RequestInit = {}) => {
      requests.push((init.method ?? "GET") + " " + url);
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        const body = JSON.parse(String(init.body));
        calls.push({ url, body, headers: new Headers(init.headers) });
        if (state.fail) return new Response(key, { status: 503 });
        if (url.endsWith("/interactions")) {
          return Response.json({ steps: [{ type: "model_output", content: [{ type: "audio", mime_type: "audio/wav", data: state.audio.toString("base64") }] }] });
        }
        const part = body.contents[0].parts[0];
        const reply = part.inline_data ? { text: state.transcript } : JSON.parse(part.text).tastingShot ?
          { answer: "Keep the grind steady and try a slightly shorter yield for more body.", shotIds: ["kenya1"], tasteTags: ["Sweet", "Thin"] } :
          { answer: state.answer, shotIds: ["../../machine", "kenya2", "kenya1", "kenya2"], tasteTags: ["Sour"] };
        return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] });
      }
      throw new Error("Unexpected request");
    },
  };
  return state;

  function decaid(url: URL, method: string, body: string) {
    const path = url.pathname;
    if (path === "/api/v1/store/crema/settings") return Response.json({ aiEnabled: state.aiEnabled, grinderId: "lagom-p80" });
    if (path === "/api/v1/beans") return Response.json([{ name: "Cloudline Ethiopia", roaster: "Copper Kettle" }]);
    if (path === "/api/v1/shots") {
      const query = url.searchParams, offset = Number(query.get("offset"));
      const page = shots.slice(offset, offset + Math.min(Number(query.get("limit")), 20));
      return Response.json({ items: page.map(({ measurements, ...s }) => s), total: shots.length });
    }
    const s = shots.find(s => path === "/api/v1/shots/" + s.id);
    if (!s) throw new Error("Unexpected path");
    if (method === "PUT") {
      const patch = JSON.parse(body);
      writes.push(patch);
      Object.assign(s.annotations, patch.annotations);
    }
    return Response.json(s);
  }
}
