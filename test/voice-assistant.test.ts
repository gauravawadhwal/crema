import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../server/app.js";
import { ProviderChain } from "../server/llm/index.js";
import { createVoiceApp } from "../server/voice/app.js";
import { answer, fixture, key, pcm, token, transcript } from "./voice-fixture.js";

const headers = { host: "crema.lan:8443", origin: "https://crema.lan:8443", "sec-fetch-site": "same-origin" };
const authorization = "Bearer " + token;
const deps = { llm: new ProviderChain(["mock"]), decaidUrl: "" };
let app: ReturnType<typeof createApp>, f: Awaited<ReturnType<typeof fixture>>;

beforeEach(async () => {
  f = await fixture();
  deps.decaidUrl = f.decaidUrl;
  vi.stubEnv("CREMA_VOICE_TTS", undefined);
  vi.stubEnv("CREMA_TTS_VOICE", undefined);
  vi.stubEnv("GEMINI_API_KEY", key);
  vi.stubEnv("CREMA_VOICE_PAIRING", undefined);
  vi.stubEnv("CREMA_VOICE_TOKEN", token);
  vi.stubGlobal("fetch", f.fetch);
  app = createApp(deps);
});
afterEach(() => {
  f.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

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
  const data = pcm(16000);
  return new Blob([data], { type: "audio/wav" });
}

it("passes browser fetch metadata through to Decaid and keeps server calls metadata-free", async () => {
  const path = "/decaid/api/v1/shots/kenya2";
  for (const site of ["cross-site", "same-site", "", "same-origin", "none"]) {
    const metadata: Record<string, string> = { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
    if (site) metadata["sec-fetch-site"] = site;
    const res = await app.request(path, {
      method: "PUT", headers: { ...metadata, authorization: "private", cookie: "private" },
      body: JSON.stringify({ annotations: { espressoNotes: site } }),
    });
    expect(res.status).toBe(["same-origin", "none"].includes(site) ? 200 : 403);
    if (["cross-site", "same-site"].includes(site)) {
      expect(f.received).toEqual([]);
    } else {
      expect(f.received.at(-1)).toMatchObject(metadata);
      expect(f.received.at(-1)).not.toHaveProperty("authorization");
      expect(f.received.at(-1)).not.toHaveProperty("cookie");
    }
    await res.text();
  }
  const crossSite = await app.request(path, { headers: { "sec-fetch-site": "cross-site" } });
  expect(crossSite.status).toBe(403);
  await crossSite.text();
  expect(f.writes.map(w => w.annotations.espressoNotes)).toEqual(["same-origin", "none"]);
  f.received.length = 0;
  expect((await (await app.request(path)).json()).id).toBe("kenya2");
  expect((await latest()).shot.id).toBe("kenya2");
  expect(f.received.flatMap(h => Object.keys(h).filter(k => k.startsWith("sec-fetch-")))).toEqual([]);
});

it("keeps other websites off the machine proxy, including a no-preflight POST", async () => {
  const path = "/decaid/api/v1/shots/kenya2";
  const open = createApp({ ...deps, corsOrigins: "https://panel.example.org" });
  const post = (origin: string) => open.request(path, {
    method: "PUT", headers: { host: "192.168.1.20:8787", origin, "content-type": "text/plain" },
    body: JSON.stringify({ annotations: { espressoNotes: origin } }),
  });
  for (const origin of ["http://evil.example", "http://192.168.1.99:3000", "http://localhost:3000", "null"]) {
    expect((await post(origin)).status).toBe(403);
  }
  expect(f.requests).toEqual([]);
  for (const origin of ["http://192.168.1.20:8787", "https://panel.example.org"]) {
    const res = await post(origin);
    expect(res.status).toBe(200);
    await res.text();
  }
  expect(f.writes.map(w => w.annotations.espressoNotes)).toEqual(["http://192.168.1.20:8787", "https://panel.example.org"]);
});

it("refuses a rebound Host name and serves local and listed names", async () => {
  vi.stubEnv("CREMA_HOSTS", "crema.example.org");
  const paths = ["/api/config", "/api/voice/latest", "/decaid/api/v1/shots/kenya2"];
  const get = async (path: string, host: string) => {
    const res = await app.request(path, { headers: { host, origin: "http://" + host } });
    await res.text();
    return res.status;
  };
  for (const host of ["evil.example:8787", "nas.local.evil.example", "192.168.1.20.evil.example"]) {
    for (const path of paths) expect(await get(path, host)).toBe(403);
  }
  expect(f.requests).toEqual([]);
  for (const host of [
    "192.168.1.20:8787", "[fd00::20]:8787", "localhost:8787", "nas:8787", "nas.local", "nas.home",
    "nas.home.arpa", "nas.lan", "nas.tail1234.ts.net:8443", "crema.example.org",
  ]) {
    for (const path of paths) expect(await get(path, host)).toBe(200);
  }
});

it.each(["combined", "voice only"])("blocks other sites before any voice action on the %s listener", async mode => {
  const listener = mode === "combined" ? createApp({ ...deps, corsOrigins: "*" }) : createVoiceApp(f.decaidUrl);
  for (const bad of [
    { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "" },
    { origin: "null" }, { origin: "" }, { origin: "https://crema.lan" }, { origin: "https://other.test:8443" },
    { origin: "http://localhost:3000", "x-forwarded-host": "localhost:3000" },
  ]) {
    const denied = { ...headers, ...bad };
    const form = new FormData();
    form.set("turn", JSON.stringify({ question: "Compare the last two shots", timeZone: "Australia/Sydney" }));
    for (const [route, init] of [
      ["latest", {}], ["turn", { method: "POST", body: form }],
      ["note", { method: "POST", body: JSON.stringify(edit) }],
      ["speech", { method: "POST", body: "{}" }], ["turn", { method: "OPTIONS" }],
    ] as const) {
      const res = await listener.request("/api/voice/" + route, { ...init, headers: denied });
      expect(res.status).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  }
  expect(f.requests).toEqual([]);
  for (const allowed of [headers, { "sec-fetch-site": "none" }, { origin: "http://localhost" }, {}]) {
    expect((await listener.request("/api/voice/latest", { headers: allowed })).status).toBe(200);
  }
});

it("opens Ask Crema without a token even when a previous token is configured", async () => {
  expect((await app.request("/api/voice/latest")).status).toBe(200);
  vi.stubEnv("CREMA_VOICE_TOKEN", undefined);
  expect((await createApp(deps).request("/api/voice/latest")).status).toBe(200);
});

it("requires a token on every route only when pairing is enabled and keeps both secrets server-side", async () => {
  vi.stubEnv("CREMA_VOICE_PAIRING", "on");
  app = createApp(deps);
  for (const path of ["/voice", "/voice/phone.js", "/voice/audio.js", "/api/config"]) {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(key);
    expect(body).not.toContain(token);
  }
  for (const [route, method] of [["latest", "GET"], ["turn", "POST"], ["note", "POST"], ["speech", "POST"]]) {
    for (const wrong of ["", authorization + "x"]) {
      expect((await app.request("/api/voice/" + route, { method, headers: { authorization: wrong } })).status).toBe(401);
    }
  }
  expect((await app.request("/api/voice/latest", { headers: { authorization, "sec-fetch-site": "cross-site" } })).status).toBe(403);
  for (const invalid of ["", "too short"]) {
    vi.stubEnv("CREMA_VOICE_TOKEN", invalid);
    expect((await createApp(deps).request("/api/voice/latest", { headers })).status).toBe(503);
  }
  expect(f.requests).toEqual([]);
  expect((await app.request("/api/voice/latest", { headers: { ...headers, authorization } })).status).toBe(200);
});

it("serves the optional voice-only app without the proxy, unpaired transcription or skin", async () => {
  const isolated = createVoiceApp(f.decaidUrl);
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
  expect(f.requests.filter(r => r.includes(f.decaidUrl)).every(r => r.startsWith("GET ") && !r.includes("machine"))).toBe(true);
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
  expect(f.received.flatMap(h => Object.keys(h).filter(k => k.startsWith("sec-fetch-")))).toEqual([]);
  expect(f.requests.filter(r => r.startsWith("PUT"))).toEqual(["PUT " + f.decaidUrl + "/api/v1/shots/kenya2"]);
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

function enableSpeech() {
  vi.stubEnv("CREMA_VOICE_TTS", "gemini");
  app = createApp(deps);
}
const latest = async () => (await app.request("/api/voice/latest", { headers })).json();
const speech = (input: object, signal?: AbortSignal) =>
  app.request("/api/voice/speech", { method: "POST", headers, body: JSON.stringify(input), signal });

it("keeps browser speech by default and only posts signed words to Gemini on demand", async () => {
  expect(await latest()).toMatchObject({ cloudSpeech: false, speech: null });
  expect((await speech({ text: answer })).status).toBe(404);
  expect(f.calls).toHaveLength(0);
  enableSpeech();
  const policy = (await app.request("/voice")).headers.get("content-security-policy");
  expect(policy).toContain("media-src blob:");
  expect(policy).toContain("connect-src 'self'");
  const result = await (await turn({ question: "What changed?" })).json();
  expect(result.speech).toMatchObject({ text: answer, purpose: "answer" });
  expect(f.calls).toHaveLength(1);
  const res = await speech(result.speech);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("content-type")).toBe("audio/wav");
  expect(Buffer.from(await res.arrayBuffer()).equals(f.audio)).toBe(true);
  expect(f.calls).toHaveLength(2);
  const call = f.calls[1];
  expect(call.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
  expect(call.headers.get("x-goog-api-key")).toBe(key);
  expect(call.body).toEqual({
    model: "gemini-3.8-flash-tts", store: false,
    input: [{ type: "user_input", content: [{
      type: "text", text: "You used one point four zero on the P80. The same 40 grams took four seconds longer than Tuesday’s shot at one point four five.",
      annotations: [{ type: "speech_metadata", style: "calm, conversational, unhurried" }],
    }] }],
    generation_config: { speech_config: [{ voice: "Sulafat" }] }, response_format: { type: "audio" },
  });
});

it("signs only the Latest headline or measurement and tasting question, never the note", async () => {
  vi.stubEnv("CREMA_TTS_VOICE", "Achird");
  enableSpeech();
  const shot = f.shots[0].annotations;
  shot.espressoNotes = "private";
  const headline = shot.extras.crema.review.coach.headline;
  const first = await latest();
  expect(first.speech).toMatchObject({ purpose: "latest", text: headline.sentence + " How did it taste?" });
  headline.sentence = "";
  const measured = await latest();
  expect(measured.speech.text).toBe("You pulled 40 grams in 27 seconds. How did it taste?");
  expect(f.calls).toHaveLength(0);
  expect((await speech(measured.speech)).status).toBe(200);
  expect(f.calls[0].body.generation_config.speech_config).toEqual([{ voice: "Achird" }]);
  expect(f.calls[0].body.input[0].content[0].text).toBe(measured.speech.text);
});

it("rejects edits, expiry, tags, oversize bodies and AI off before spending", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  enableSpeech();
  const signed = (await latest()).speech;
  for (const patch of [{ text: "read me" }, { purpose: "answer" }, { expires: signed.expires + 1 },
    { signature: "a".repeat(64) }, { voice: "Achird" }, { text: "<laugh>" }]) {
    expect((await speech({ ...signed, ...patch })).status).toBe(400);
  }
  expect((await speech({ text: "x".repeat(4096) })).status).toBe(413);
  f.aiEnabled = false;
  expect((await speech(signed)).status).toBe(403);
  f.aiEnabled = true;
  vi.advanceTimersByTime(29 * 60_000);
  expect((await speech(signed)).status).toBe(200);
  f.calls.length = 0;
  vi.advanceTimersByTime(60_000);
  expect((await speech(signed)).status).toBe(400);
  expect(f.calls).toHaveLength(0);
  for (const text of [" ", "<short pause> Test", "[sigh] Test", "a".repeat(601)]) {
    f.answer = text;
    expect(await (await turn({ question: "Why?" })).json()).toMatchObject({ answer: text, speech: null });
  }
});

it("issues a fresh approval each time Latest is read, so a tap after a long wait still speaks", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  enableSpeech();
  const stale = (await latest()).speech;
  vi.advanceTimersByTime(45 * 60_000);
  expect((await speech(stale)).status).toBe(400);
  const fresh = (await latest()).speech;
  expect(fresh.expires).toBeGreaterThan(stale.expires);
  expect((await speech(fresh)).status).toBe(200);
});

it("accepts plain WAV and intact Gemini provenance, rejecting malformed chunks with masked reasons", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  enableSpeech();
  const signed = (await latest()).speech;
  const original = f.audio;
  // The captured format has 320640 bytes of samples followed by a 7708-byte C2PA payload.
  for (const audio of [pcm(), original]) {
    f.audio = audio;
    const reply = await speech(signed);
    expect(reply.status).toBe(200);
    expect(Buffer.from(await reply.arrayBuffer()).equals(audio)).toBe(true);
  }
  for (const [offset, value, reason] of [
    [4, 320_676, "RIFF header"], [40, 0, "PCM data"], [40, 320_639, "PCM data"],
    [40, 400_000, "PCM data"], [320_684, 0, "trailing chunk"], [320_688, 7710, "C2PA size"],
  ] as const) {
    f.audio = Buffer.from(original);
    f.audio.writeUInt32LE(value, offset);
    const failed = await speech(signed);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain(reason);
    expect(log).toHaveBeenLastCalledWith("Gemini speech rejected", reason);
  }
  expect(log).toHaveBeenCalledTimes(6);
  const upload = Buffer.from(original);
  upload.writeUInt32LE(16000, 24);
  upload.writeUInt32LE(32000, 28);
  expect((await turn({}, new Blob([upload], { type: "audio/wav" }))).status).toBe(400);
});

it("rejects noncanonical base64 without logging provider content", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  enableSpeech();
  const signed = (await latest()).speech;
  const data = pcm().toString("base64") + " ";
  vi.stubGlobal("fetch", async () => Response.json({
    steps: [{ type: "model_output", content: [{ type: "audio", data }] }],
  }));
  expect((await speech(signed)).status).toBe(502);
  expect(log.mock.calls).toEqual([["Gemini speech rejected", "base64"]]);
});

it("masks provider errors, malformed WAV and oversized streamed responses", async () => {
  enableSpeech();
  const signed = (await latest()).speech;
  const badLength = pcm();
  badLength.writeUInt32LE(2, 40);
  for (const audio of [pcm(16000), badLength, Buffer.from("RIFF"), Buffer.alloc(6_000_000)]) {
    f.audio = audio;
    expect((await speech(signed)).status).toBe(502);
  }
  f.fail = true;
  const failed = await speech(signed);
  expect(failed.status).toBe(502);
  expect(await failed.text()).not.toContain(key);
  expect(f.calls).toHaveLength(5);
});

it("limits speech separately and releases capacity after a rolling minute", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  enableSpeech();
  const signed = (await latest()).speech;
  for (let i = 0; i < 10; i++) expect((await speech(signed)).status).toBe(200);
  expect((await speech(signed)).status).toBe(429);
  expect((await latest()).shot.id).toBe("kenya2");
  expect((await turn({ question: "Dose?" })).status).toBe(200);
  vi.advanceTimersByTime(60_001);
  expect((await speech(signed)).status).toBe(200);
});

it.each(["disconnect", "timeout"])("aborts on %s and frees the single speech slot", async reason => {
  enableSpeech();
  const signed = (await latest()).speech;
  const client = new AbortController(), timeout = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  try {
    let pending: AbortSignal | undefined;
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      if (!url.endsWith("/interactions")) return f.fetch(url, init);
      pending = init.signal!;
      return new Promise((_, reject) => pending!.addEventListener("abort", () => reject(new Error("cancelled"))));
    });
    const running = speech(signed, client.signal);
    await vi.waitFor(() => expect(pending).toBeDefined());
    expect(timer).toHaveBeenCalledWith(30_000);
    expect((await speech(signed)).status).toBe(429);
    (reason === "timeout" ? timeout : client).abort();
    expect((await running).status).toBe(502);
    expect(pending!.aborted).toBe(true);
  } finally {
    timer.mockRestore();
    vi.stubGlobal("fetch", f.fetch);
  }
  expect((await speech(signed)).status).toBe(200);
});
