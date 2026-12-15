import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Snapshot } from "./shots.js";

const style = "calm, conversational, unhurried";
const signingKey = randomBytes(32);
const Words = z.string().min(1).max(600).regex(/\S/).refine(s => !/[<>\[\]]/.test(s));
const Signed = z.strictObject({
  text: Words, purpose: z.enum(["answer", "latest"]), expires: z.int(), signature: z.string().regex(/^[a-f0-9]{64}$/),
});
type Purpose = z.infer<typeof Signed>["purpose"];

function sign(text: string, purpose: Purpose, expires: number) {
  return createHmac("sha256", signingKey).update(JSON.stringify([purpose, expires, text])).digest("hex");
}

export function approveSpeech(text: string, purpose: Purpose) {
  if (!Words.safeParse(text).success) return null;
  const expires = Date.now() + 30 * 60_000;
  return { text, purpose, expires, signature: sign(text, purpose, expires) };
}

export function verifiedSpeech(input: unknown) {
  const result = Signed.safeParse(input);
  if (!result.success) return null;
  const { text, purpose, expires, signature } = result.data;
  if (expires <= Date.now() || !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(text, purpose, expires)))) return null;
  return text;
}

export function latestWords(shot: Snapshot["shots"][number]) {
  const measured = shot.yieldG != null && shot.seconds != null
    ? `You pulled ${Number(shot.yieldG.toFixed(1))} grams in ${Number(shot.seconds.toFixed(1))} seconds.`
    : "Your shot is ready.";
  return (shot.review || measured) + " How did it taste?";
}

// Preserve dial precision (1.40), model names (P80) and the original displayed answer.
const digits = "zero one two three four five six seven eight nine".split(" ");
const units: Record<string, string> = { g: "grams", s: "seconds", "°C": "degrees Celsius", "g/s": "grams per second" };
function spokenWords(text: string) {
  return text.replace(/(?<![\w.])(\d+)(?:\.(\d+))?(?: *(g\/s|g|s|°C))?(?!\w|\.\d)/g,
    (match, whole, fraction, unit) => {
      if (!fraction && !unit) return match;
      const number = fraction
        ? (digits[whole] ?? whole) + " point " + Array.from(fraction as string, d => digits[Number(d)]).join(" ")
        : whole;
      return unit ? number + " " + units[unit] : number;
    });
}

// Both the recorder and unary Gemini speech use mono little-endian PCM16 WAV.
export function validWav(wav: Buffer, rate: number, seconds: number) {
  return wav.length > 44 && wav.length <= rate * 2 * seconds + 44 && wav.length % 2 === 0 &&
    wav.toString("latin1", 0, 4) === "RIFF" && wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString("latin1", 8, 16) === "WAVEfmt " && wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === rate &&
    wav.readUInt32LE(28) === rate * 2 && wav.readUInt16LE(32) === 2 && wav.readUInt16LE(34) === 16 &&
    wav.toString("latin1", 36, 40) === "data" && wav.readUInt32LE(40) === wav.length - 44;
}

const Interaction = z.object({
  steps: z.array(z.object({
    type: z.string(),
    content: z.array(z.object({ type: z.string(), data: z.string().optional() })).optional(),
  })),
});

async function readAudio(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Speech unavailable");
  }
  // Bound the whole decoded HTTP body, including base64 and JSON, even without Content-Length.
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 8_000_000) throw new Error("Speech response too large");
    chunks.push(chunk);
  }
  const { steps } = Interaction.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  const data = steps.filter(s => s.type === "model_output").flatMap(s => s.content ?? [])
    .findLast(part => part.type === "audio")?.data;
  if (!data) throw new Error("Missing speech");
  const wav = Buffer.from(data, "base64");
  if (!validWav(wav, 24_000, 120) || wav.toString("base64") !== data) throw new Error("Invalid speech");
  return wav;
}

export async function synthesize(text: string, key: string, voice: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST", redirect: "error", signal,
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      model: "gemini-3.8-flash-tts", store: false,
      input: [{ type: "user_input", content: [{
        type: "text", text: spokenWords(text), annotations: [{ type: "speech_metadata", style }],
      }] }],
      generation_config: { speech_config: [{ voice }] },
      response_format: { type: "audio" },
    }),
  });
  return readAudio(response);
}
