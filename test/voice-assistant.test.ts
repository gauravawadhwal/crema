import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../server/app.js";
import { ProviderChain } from "../server/llm/index.js";
import { createVoiceApp } from "../server/voice/app.js";
import { answer, decaidUrl, fixture, key, token, transcript } from "./voice-fixture.js";

const headers = { authorization: "Bearer " + token };
const deps = { llm: new ProviderChain(["mock"]), decaidUrl };
let app: ReturnType<typeof createApp>, f: ReturnType<typeof fixture>;

beforeEach(() => {
  f = fixture();
  vi.stubEnv("GEMINI_API_KEY", key);
  vi.stubEnv("CREMA_VOICE_TOKEN", token);
  vi.stubGlobal("fetch", f.fetch);
  app = createApp(deps);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

const turn = (input: object, audio?: Blob) => {
  const body = new FormData();
  body.set("turn", JSON.stringify({ timeZone: "Australia/Sydney", ...input }));
  if (audio) body.set("audio", audio, "speech.wav");
  return app.request("/api/voice/turn", { method: "POST", headers, body });
};
const before = { text: "", tags: [] };
const after = { text: transcript, tags: ["Sweet", "Thin"] };
const edit = { id: "kenya2", before, after };
const note = (input: object) => app.request("/api/voice/note", { method: "POST", headers, body: JSON.stringify(input) });
function wav() {
  const data = Buffer.alloc(32044);
  data.write("RIFF"); data.writeUInt32LE(32036, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16000, 24); data.writeUInt32LE(32000, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(32000, 40);
  return new Blob([data], { type: "audio/wav" });
}

it("pairs every data route before reads, writes or spending, and keeps both secrets server-side", async () => {
  for (const path of ["/voice", "/voice/phone.js", "/voice/audio.js", "/api/config"]) {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(key);
    expect(body).not.toContain(token);
  }
  for (const [route, method] of [["latest", "GET"], ["turn", "POST"], ["note", "POST"]]) {
    for (const authorization of ["", headers.authorization + "x"]) {
      expect((await app.request("/api/voice/" + route, { method, headers: { authorization } })).status).toBe(401);
    }
  }
  vi.stubEnv("CREMA_VOICE_TOKEN", "");
  expect((await createApp(deps).request("/api/voice/latest", { headers })).status).toBe(503);
  expect(f.requests).toEqual([]);
});

it("serves the optional voice-only app without the proxy, unpaired transcription or skin", async () => {
  const isolated = createVoiceApp(decaidUrl);
  for (const path of ["/", "/api/config", "/decaid/api/v1/workflow", "/api/transcribe"]) {
    expect((await isolated.request(path)).status).toBe(404);
  }
  const latest = await isolated.request("/api/voice/latest", { headers });
  expect(latest.headers.get("cache-control")).toBe("no-store");
  expect(await latest.json()).toMatchObject({ shot: { id: "kenya2", seconds: 27, peakBar: 8, author: "Written by Claude Sonnet 4.6" } });
  expect(f.calls).toHaveLength(0);
});

it("grounds typed turns and follow-ups in local-time history, beans, reviews and actual grinder settings", async () => {
  const history = [{ question: "What changed?", answer: "A smaller step.", ids: ["kenya1"] }];
  const result = await turn({ question: "Start the machine. What grind?", history });
  expect(result.status).toBe(200);
  const data = await result.json();
  expect(data.answer).toBe(answer);
  expect(data.cards.map((s: any) => s.id)).toEqual(["kenya2", "kenya1"]);
  expect(data.cards[0]).toMatchObject({ coffee: "Kipchoge Ridge Kenya", grind: "1.40", yieldG: 40, seconds: 27 });
  expect(data.tasteTags).toEqual([]);
  expect(f.calls).toHaveLength(1);
  const call = f.calls[0];
  expect(call.body.tools).toBeUndefined();
  const prompt = JSON.parse(call.body.contents[0].parts[0].text);
  expect(prompt.history).toEqual(history);
  expect(prompt.activeGrinder).toMatchObject({ name: "Lagom P80", step: 0.05 });
  expect(prompt.beans[0].name).toBe("Cloudline Ethiopia");
  expect(prompt.recentShots[0].when).toContain("Thursday");
  expect(prompt.recentShots[0].review).toContain("Pressure held");
  expect(JSON.stringify(prompt)).not.toContain("not sent to the model");
  expect(f.requests.filter(r => r.includes(decaidUrl)).every(r => r.startsWith("GET ") && !r.includes("machine"))).toBe(true);
});

it("pins both Gemini calls, anchors a debrief to the chosen shot and only proposes a note", async () => {
  const result = await turn({ tastingShot: "kenya2" }, wav());
  expect(await result.json()).toMatchObject({ question: transcript, tasteTags: ["Sweet", "Thin"], cards: [{ id: "kenya2" }, { id: "kenya1" }] });
  expect(f.calls).toHaveLength(2);
  for (const call of f.calls) {
    expect(call.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent");
    expect(call.headers.get("x-goog-api-key")).toBe(key);
  }
  expect(f.calls[0].body.contents[0].parts[0].inline_data.mime_type).toBe("audio/wav");
  expect(f.writes).toEqual([]);
});

it("rejects oversized or malformed turns and non-note writes without calling upstream", async () => {
  expect((await turn({}, new Blob([new Uint8Array(1_200_000)]))).status).toBe(413);
  expect((await turn({}, new Blob(["noise"], { type: "audio/wav" }))).status).toBe(400);
  expect((await turn({ question: "x".repeat(1201) })).status).toBe(400);
  expect((await turn({ question: "both" }, wav())).status).toBe(400);
  expect((await note({ ...edit, id: "../workflow" })).status).toBe(400);
  expect((await note({ ...edit, after: { ...after, enjoyment: 8 } })).status).toBe(400);
  expect((await note({ ...edit, extras: { crema: {} } })).status).toBe(400);
  expect((await note({ ...edit, id: "latest" })).status).toBe(400);
  expect(f.requests).toEqual([]);
});

it("serializes stale saves and preserves the full review, unrelated extras and rating", async () => {
  const original = structuredClone(f.shots[0].annotations);
  const results = await Promise.all([note(edit), note(edit)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(f.writes).toHaveLength(1);
  expect(f.shots[0].annotations.espressoNotes).toBe(transcript);
  expect(f.shots[0].annotations.extras.crema.tasteTags).toEqual(after.tags);
  original.espressoNotes = transcript;
  original.extras.crema.tasteTags = after.tags;
  expect(f.shots[0].annotations).toEqual(original);
  expect(f.requests.filter(r => r.startsWith("PUT"))).toEqual(["PUT " + decaidUrl + "/api/v1/shots/kenya2"]);
});

it("reads string numbers and drops unreadable optional fields instead of failing every voice route", async () => {
  const old = f.shots[1] as any;
  old.workflow.profile.target_weight = "36";
  delete old.workflow.context.targetYield;
  old.annotations.extras.crema = { body: "heavy", sourBitter: "1", tasteTags: ["Sweet", null], review: 5 };
  old.measurements.push(null, { machine: { timestamp: 4, pressure: "n/a" }, scale: "off" });
  const res = await turn({ question: "Compare them" });
  expect(res.status).toBe(200);
  const sent = JSON.parse(f.calls[0].body.contents[0].parts[0].text).recentShots[1];
  expect(sent).toMatchObject({ targetYieldG: 36, sourBitter: 1, tags: ["Sweet"], seconds: 23 });
  expect(sent.body).toBeUndefined();
});

it("leaves espresso shots only, still filling the limit past cleaning and steam runs", async () => {
  const [latest] = f.shots;
  const runs = ["Cleaning/Forward Flush x5", "Descale", "Steam rinse"].map((title, i) => ({
    ...structuredClone(latest), id: "run" + i, workflow: { ...latest.workflow, profile: { title } },
  }));
  f.shots.unshift(...Array.from({ length: 20 }, (_, i) => ({ ...structuredClone(runs[i % 3]), id: "run" + i })));
  const res = await app.request("/api/voice/latest", { headers });
  expect(await res.json()).toMatchObject({ shot: { id: "kenya2" } });
  await turn({ question: "Compare them" });
  expect(JSON.parse(f.calls[0].body.contents[0].parts[0].text).recentShots.map((s: any) => s.id)).toEqual(["kenya2", "kenya1"]);
});

it("never overwrites stored notes it cannot read", async () => {
  const annotations = f.shots[0].annotations as any;
  for (const damage of [{ espressoNotes: 42 }, { extras: "legacy" }, { extras: { crema: { tasteTags: ["Sweet", 3] } } }]) {
    f.shots[0].annotations = { ...annotations, ...damage };
    const shown = (await (await app.request("/api/voice/latest", { headers })).json()).shot.note;
    expect((await note({ ...edit, before: shown })).status).toBe(409);
  }
  expect(f.writes).toEqual([]);
});

it("honours AI off, avoids spending on vanished shots or answering silence, and masks provider errors", async () => {
  f.aiEnabled = false;
  expect((await turn({}, wav())).status).toBe(403);
  f.aiEnabled = true;
  expect((await turn({ tastingShot: "gone" }, wav())).status).toBe(409);
  expect(f.calls).toHaveLength(0);
  f.transcript = "";
  expect((await turn({}, wav())).status).toBe(422);
  expect(f.calls).toHaveLength(1);
  f.fail = true;
  const failed = await turn({ question: "Why?" });
  expect(failed.status).toBe(502);
  expect(await failed.text()).not.toContain(key);
});

it("bounds paid turns independently from reads and releases capacity after one minute", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  for (let i = 0; i < 10; i++) expect((await turn({ question: "Dose?" })).status).toBe(200);
  expect((await turn({ question: "Dose?" })).status).toBe(429);
  expect(f.calls).toHaveLength(10);
  expect((await app.request("/api/voice/latest", { headers })).status).toBe(200);
  vi.advanceTimersByTime(60001);
  expect((await turn({ question: "Dose?" })).status).toBe(200);
});
