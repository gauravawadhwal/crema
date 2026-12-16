// Run with npx tsx scripts/e2e-voice.ts [screenshot-directory]. No keys or hardware.
import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { serve } from "@hono/node-server";
import { chromium } from "playwright";
import { checkLiveVoice } from "./e2e-voice-live.js";
import { createApp } from "../server/app.js";
import { ProviderChain } from "../server/llm/index.js";
import { answer, fixture, key, token, transcript } from "../test/voice-fixture.js";

const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
process.env.GEMINI_API_KEY = key;
delete process.env.CREMA_VOICE_PAIRING;
process.env.CREMA_VOICE_TOKEN = token;
const f = await fixture();
const { decaidUrl } = f;
globalThis.fetch = f.fetch as typeof fetch;
delete process.env.CREMA_VOICE_TTS;
let app = createApp({ llm: new ProviderChain(["mock"]), decaidUrl });
const server = serve({ fetch: request => app.fetch(request), hostname: "127.0.0.1", port: 0 });
const browser = await chromium.launch();
try {
  const address = server.address();
  assert(address && typeof address !== "string");
  const page = await browser.newPage({
    viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true,
    colorScheme: "dark", timezoneId: "Australia/Sydney", locale: "en-AU",
  });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  // Keep all network requests on loopback, including the insecure-origin simulation.
  const base = "http://127.0.0.1:" + address.port;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === base) return route.continue();
    if (url.hostname === "phone.lan") {
      const request = route.request();
      const response = await app.request(url.pathname, {
        method: request.method(), headers: { ...request.headers(), host: url.host }, body: request.postDataBuffer(),
      });
      return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
    }
    errors.push(url.origin);
    return route.abort();
  });
  await page.addInitScript(() => {
    const w = window as any;
    w.spoken = [];
    // Simulate a gesture gate, plus engines that silently queue or reject speech.
    let unlocked = false;
    const synth = {
      speaking: false, pending: false, paused: false,
      resume() { synth.paused = false; },
      speak(u: SpeechSynthesisUtterance) {
        unlocked ||= ["click", "submit"].includes(window.event?.type ?? "");
        if (!u.text && w.failPrimer) throw new Error("Empty speech rejected");
        if (!unlocked || !u.text) return;
        if (w.mode === "silent") return;
        if (w.mode === "throw") throw new Error("Audio busy");
        if (w.mode === "error") return u.onerror?.({ error: "audio-busy" } as SpeechSynthesisErrorEvent);
        if (w.mode === "pending" || synth.paused || synth.pending) {
          w.stale = u;
          synth.pending = synth.speaking = true;
          return;
        }
        u.onstart?.(new Event("start") as SpeechSynthesisEvent);
        w.spoken.push(u.text);
        synth.speaking = true;
        if (!w.sustain) setTimeout(() => { synth.speaking = false; u.onend?.(new Event("end") as SpeechSynthesisEvent); }, 30);
      },
      cancel() { synth.pending = synth.speaking = false; },
    };
    w.synth = synth;
    Object.defineProperty(window, "speechSynthesis", { value: synth });
    if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => {
      if (w.denied) throw new DOMException("Denied", "NotAllowedError");
      const ac = new AudioContext(), out = ac.createMediaStreamDestination(), src = ac.createOscillator();
      src.connect(out); src.start(); src.stop(ac.currentTime + .8);
      w.track = out.stream.getAudioTracks()[0];
      return out.stream;
    };
  });
  const now = (hour: number) => page.clock.setFixedTime(new Date("2026-12-10T" + hour.toString().padStart(2, "0") + ":00:00+11:00"));
  const click = (id: string) => page.locator("#" + id).tap();
  const visible = (id: string) => page.locator("#" + id).waitFor();
  const spoken = () => page.evaluate(() => (window as any).spoken as string[]);
  const sustain = () => page.evaluate(() => { (window as any).sustain = true; });
  const speaking = () => page.evaluate(() => (window as any).synth.speaking as boolean);
  const silenced = () => page.waitForFunction(() => !(window as any).synth.speaking);
  const capture = async (name: string) => {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " overflows");
    if (shots) await page.screenshot({ path: shots + "/" + name + ".png" });
  };
  const pair = async () => {
    await page.fill("#token", token);
    await click("connect");
    await visible("debrief");
  };
  const ask = async (question: string) => {
    const done = page.waitForResponse(r => r.url().endsWith("/turn"));
    await page.fill("#words", question);
    await click("send");
    assert.equal((await done).status(), 200);
    await page.locator("#words:enabled").waitFor();
  };

  await now(9);
  await page.goto(base + "/voice");
  await visible("debrief");
  assert(await page.isHidden("#start-live"));
  assert(await page.isHidden("#pair") && await page.isHidden("#forget"));
  assert(await page.isVisible("#privacy"));
  await page.evaluate(() => sessionStorage.setItem("crema:voiceToken", "stale"));
  const reload = page.waitForRequest(r => r.url().endsWith("/api/voice/latest"));
  await page.reload();
  assert.equal((await reload).headers().authorization, undefined);
  await visible("debrief");
  assert(await page.isHidden("#pair"));
  await page.evaluate(() => sessionStorage.removeItem("crema:voiceToken"));
  f.requests.length = 0;
  process.env.CREMA_VOICE_PAIRING = "on";
  app = createApp({ llm: new ProviderChain(["mock"]), decaidUrl });
  await page.goto(base + "/voice");
  await capture("pair");
  await page.fill("#token", "wrong");
  await click("connect");
  await visible("pairError");
  assert.equal(f.requests.length, 0);
  const lastShot = f.shots.shift()!;
  await pair();
  assert.match(await page.innerText("#cards"), /1.45/);
  f.shots.unshift(lastShot);
  // Coming back to Safari after a pour should pick up the new shot silently.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("1.40", { exact: true }).waitFor();
  assert.deepEqual(await spoken(), []);
  await capture("debrief");
  await click("hear");
  assert.match((await spoken())[0], /Pressure held.*How did it taste/);
  await silenced();
  await page.evaluate(() => { (window as any).mode = "pending"; });
  await click("hear");
  await page.getByRole("button", { name: "Retry audio", exact: true }).waitFor();
  assert.match(await page.innerText("#playback"), /didn’t start.*Silent Mode.*volume/);
  await capture("retry");
  await page.evaluate(() => {
    const w = window as any;
    w.mode = "";
    w.synth.paused = true;
    w.sustain = true;
  });
  await click("hear");
  await page.evaluate(() => (window as any).stale.onerror?.({ error: "canceled" }));
  assert(await speaking());
  assert.equal(await page.innerText("#hear"), "Stop audio");
  assert.match(await page.innerText("#playback"), /Silent Mode/);
  await click("hear");
  await silenced();
  // A fresh page whose first tap is Push to talk still speaks the reply.
  await page.reload();
  await visible("debrief");
  await sustain();
  await click("talk");
  await visible("meter");
  await capture("listening");
  await visible("sheet");
  assert(await page.evaluate(() => (window as any).track.readyState === "ended"));
  assert.equal(await page.inputValue("#note"), transcript);
  assert.equal(f.writes.length, 0);
  assert.equal(f.calls.length, 2);
  assert.equal((await spoken()).length, 1);
  assert.equal(await page.locator("#tags [aria-pressed=true]").count(), 2);
  // Speech that outlasts the sheet opening can be stopped without losing the draft.
  assert(await speaking());
  await capture("confirm");
  await click("hush");
  await silenced();
  await page.locator("#hush").waitFor({ state: "hidden" });
  assert(await page.isVisible("#sheet"));
  assert.equal(await page.inputValue("#note"), transcript);
  await page.evaluate(() => { (window as any).sustain = false; });
  await page.getByRole("button", { name: "Fruity" }).tap();
  await click("save");
  await visible("saved");
  assert.equal(f.writes.length, 1);
  assert.equal(f.shots[0].annotations.espressoNotes, transcript);
  assert.deepEqual(f.shots[0].annotations.extras.crema.tasteTags, ["Sweet", "Thin", "Fruity"]);
  await capture("saved");
  // Polling the just-saved note must not re-render, which would cut off a readout.
  await click("latest");
  await page.evaluate(() => { (window as any).marked = document.querySelector("article"); });
  const polled = page.waitForResponse(r => r.url().endsWith("/latest"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await (await polled).finished();
  await page.waitForTimeout(100);
  assert(await page.evaluate(() => (window as any).marked.isConnected));
  await click("ask");
  await ask("What grind did I use on the Kenya compared with Tuesday?");
  assert.equal(await page.textContent("#reply"), answer);
  assert.equal(await page.locator("article").count(), 2);
  assert.match(await page.locator("article").first().innerText(), /1.40/);
  assert.equal((await spoken()).at(-1), answer);
  await page.getByRole("button", { name: "Play answer", exact: true }).waitFor();
  await page.waitForTimeout(250); // Let the touch highlight fade for the screenshot.
  await capture("answer");
  await click("play");
  const count = (await spoken()).length;
  await click("sound");
  await ask("Should I repeat it?");
  const prompt = JSON.parse(f.calls.at(-1)!.body.contents[0].parts[0].text);
  assert.equal(prompt.history.at(-1).answer, answer);
  assert.deepEqual(prompt.history.at(-1).ids, ["kenya2", "kenya1"]);
  assert.equal((await spoken()).length, count);
  await click("sound");
  await now(22);
  await ask("What dose?");
  assert.equal((await spoken()).length, count);
  await page.evaluate(() => { (window as any).mode = "error"; });
  await click("play");
  assert.match(await page.innerText("#playback"), /Audio is busy/);
  assert.equal(await page.innerText("#play"), "Retry audio");
  await page.evaluate(() => { (window as any).mode = ""; });
  await click("play");
  assert.equal((await spoken()).at(-1), answer);
  assert.equal((await spoken()).length, count + 1);
  await now(6);
  await ask("Why?");
  assert.equal((await spoken()).length, count + 1);
  await now(7);
  await page.evaluate(() => { (window as any).mode = "silent"; });
  await ask("What next?");
  await page.getByRole("button", { name: "Retry audio", exact: true }).waitFor();
  assert.match(await page.innerText("#playback"), /didn’t start/);
  await page.evaluate(() => { (window as any).mode = ""; });
  await click("play");
  assert.equal((await spoken()).length, count + 2);
  const calls = f.calls.length;
  await click("talk");
  await click("cancel");
  await page.locator("#words:enabled").waitFor();
  assert.equal(f.calls.length, calls);
  await page.evaluate(() => { (window as any).denied = true; });
  await click("talk");
  await visible("error");
  assert.match(await page.innerText("#error"), /Microphone/);
  await Promise.all([page.waitForEvent("load"), click("forget")]);
  await visible("pair");
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("http://phone.lan/voice");
  assert.equal(await page.evaluate(() => window.isSecureContext), false);
  await pair();
  assert.equal(await page.isVisible("#talk"), false);
  await capture("http");
  await click("sound");
  await click("hear");
  assert.match(await page.innerText("#playback"), /muted.*Unmute/);
  assert.deepEqual(await spoken(), []);
  await click("sound");
  await page.evaluate(() => { (window as any).failPrimer = true; });
  await sustain();
  await ask("Sweet, a bit thin.");
  await visible("sheet");
  assert.equal((await spoken()).length, 1);
  assert(await speaking());
  await click("discard");
  await silenced();
  await click("latest");
  await ask("Sweet, a bit thin.");
  await visible("sheet");
  assert(await speaking());
  await page.keyboard.press("Escape");
  await silenced();
  assert.equal(f.writes.length, 1);
  await click("latest");
  await page.evaluate(() => { (window as any).mode = "throw"; });
  await ask("Sweet.");
  await visible("sheet");
  await visible("sheetPlayback");
  assert.match(await page.innerText("#sheetPlayback"), /failed/);
  assert.equal(await page.innerText("#hush"), "Retry audio");
  await capture("sheet-retry");
  await page.fill("#note", transcript + "\nStill sweet.");
  await page.evaluate(() => { (window as any).mode = ""; });
  await click("hush");
  assert(await speaking());
  assert(await page.isVisible("#sheet"));
  assert.equal(await page.inputValue("#note"), transcript + "\nStill sweet.");
  await click("discard");
  await silenced();
  await page.evaluate(() => Object.defineProperty(window, "SpeechSynthesisUtterance", { value: undefined }));
  await click("play");
  assert.match(await page.innerText("#playback"), /unavailable/);
  await page.setViewportSize({ width: 320, height: 640 });
  await click("latest");
  await capture("compact");
  // Same phone page, with the server explicitly opted into Gemini speech.
  process.env.CREMA_VOICE_TTS = "gemini";
  app = createApp({ llm: new ProviderChain(["mock"]), decaidUrl });
  const generations = () => f.calls.filter(c => c.url.endsWith("/interactions")).length;
  await page.addInitScript(() => {
    const w = window as any;
    Object.defineProperty(navigator, "audioSession", { value: { type: "auto" }, configurable: true });
    const play = HTMLMediaElement.prototype.play;
    w.plays = [];
    HTMLMediaElement.prototype.play = function () {
      w.plays.push({ element: this, url: this.src, gesture: window.event?.type, session: w.navigator.audioSession.type });
      if (w.block && !window.event) return Promise.reject(new DOMException("Tap first", "NotAllowedError"));
      if (w.stall) return new Promise(() => {});
      if (w.decode) return Promise.reject(new DOMException("Decode failed", "NotSupportedError"));
      return play.call(this);
    };
    // Simulate a late response even after cancellation, to exercise invalidation independently of fetch.
    const request = window.fetch;
    window.fetch = async (url, options) => {
      const response = await request(url, options);
      if (String(url).endsWith("/speech") && w.hold) {
        w.signal = options?.signal;
        const body = await response.blob();
        await new Promise(resolve => { w.release = resolve; });
        return new Response(body);
      }
      return response;
    };
  });
  const playing = () => page.waitForFunction(() => !document.querySelector("audio")!.paused &&
    document.querySelector("#playback")!.textContent === "Playing Gemini audio");
  const stopped = () => page.waitForFunction(() => document.querySelector("audio")!.paused &&
    (navigator as any).audioSession.type === "auto" && document.querySelector("#play")!.textContent === "Play answer");
  await now(9);
  await page.goto(base + "/voice");
  await pair();
  assert.equal(await page.innerText("#hear"), "Hear with Gemini");
  assert.match(await page.innerText("#sharing"), /Google/);
  await page.locator("#sharing").scrollIntoViewIfNeeded();
  await capture("gemini-latest");
  const poll = page.waitForResponse(r => r.url().endsWith("/latest"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await (await poll).finished();
  assert.equal(generations(), 0);
  await click("hear");
  await playing();
  await stopped();
  assert.equal(generations(), 1);
  assert(await page.evaluate(() => {
    const plays = (window as any).plays;
    return plays.length === 2 && plays[0].gesture === "click" && plays[0].element === plays[1].element &&
      plays[1].session === "playback" && plays.every((p: any) => p.url.startsWith("blob:"));
  }));
  await click("hear");
  await playing();
  await click("sound");
  await stopped();
  await click("hear");
  assert.equal(generations(), 1);
  await click("sound");
  await page.setViewportSize({ width: 393, height: 852 });
  await page.reload();
  await visible("debrief");
  await page.evaluate(() => { (window as any).block = true; });
  await click("talk");
  await visible("sheet");
  await page.getByText(/Tap to play the audio/).last().waitFor();
  assert(await page.evaluate(() => (window as any).track.readyState === "ended"));
  assert.equal(await page.innerText("#hush"), "Play answer");
  assert.equal(generations(), 2);
  assert.deepEqual(await spoken(), []);
  await capture("gemini-retry");
  await page.fill("#note", transcript + " More fruit.");
  await click("hush");
  await playing();
  assert.equal(await page.innerText("#hush"), "Stop audio");
  await click("hush");
  await stopped();
  assert.equal(await page.inputValue("#note"), transcript + " More fruit.");
  await click("hush");
  await playing();
  await click("discard");
  await stopped();
  assert.equal(f.writes.length, 1);
  assert.equal(generations(), 2);
  await ask("What changed?");
  await page.getByText(/Tap to play the audio/).first().waitFor();
  assert.equal(await page.innerText("#play"), "Play answer");
  await click("play");
  await playing();
  assert.equal(generations(), 3);
  await page.evaluate(() => {
    const w = window as any;
    w.stalePlaying = document.querySelector("audio")!.onplaying;
    w.block = false;
    w.hold = true;
  });
  await ask("What about the yield?");
  await page.waitForFunction(() => (window as any).release);
  assert.equal(await page.innerText("#reply"), answer);
  assert.equal(await page.locator("article").count(), 2);
  await click("play"); // Stop pending synthesis.
  await page.evaluate(() => {
    const w = window as any;
    if (!w.signal.aborted) throw new Error("Speech request still active");
    w.hold = false;
    w.release();
    w.stalePlaying();
  });
  await stopped();
  assert.deepEqual(await spoken(), []);
  assert.equal(generations(), 4);
  await click("sound");
  await ask("Muted?");
  await click("play");
  assert.equal(generations(), 4);
  await click("sound");
  await now(22);
  await ask("Quiet?");
  assert.equal(generations(), 4);
  await page.evaluate(() => { (window as any).stall = true; });
  await click("play");
  await page.getByText(/Tap to play the audio/).first().waitFor();
  await page.evaluate(() => { (window as any).stall = false; });
  await click("play");
  await playing();
  await stopped();
  assert.equal(generations(), 5);
  await now(9);
  await page.evaluate(() => { (window as any).decode = true; });
  await ask("Decode failure?");
  await page.waitForFunction(() => (window as any).spoken.length === 1);
  await silenced();
  assert.deepEqual(await spoken(), [answer]);
  await page.evaluate(() => { (window as any).decode = false; });
  const good = f.audio;
  f.audio = Buffer.from("not audio");
  await ask("Bad WAV?");
  await page.waitForFunction(() => (window as any).spoken.length === 2);
  await silenced();
  assert.deepEqual(await spoken(), [answer, answer]);
  f.audio = good;
  // A request begun during the day must not start playing after quiet hours begin.
  await page.evaluate(() => { (window as any).hold = true; delete (window as any).release; });
  await ask("Late reply?");
  await page.waitForFunction(() => (window as any).release);
  await now(22);
  await page.evaluate(() => { (window as any).hold = false; (window as any).release(); });
  await stopped();
  assert.deepEqual(await spoken(), [answer, answer]);
  await click("play");
  await playing();
  assert.equal(generations(), 8);
  // A mid-clip failure must not restart the answer in the phone voice.
  await page.evaluate(() => {
    const audio = document.querySelector("audio")!;
    Object.defineProperty(audio, "error", { value: { code: 3 }, configurable: true });
    audio.dispatchEvent(new Event("error"));
    Reflect.deleteProperty(audio, "error");
  });
  await stopped();
  assert.deepEqual(await spoken(), [answer, answer]);
  await now(9);
  await page.evaluate(() => Object.defineProperty(window, "SpeechSynthesisUtterance", { value: undefined }));
  await ask("No phone voice?");
  await playing();
  assert(await page.isEnabled("#sound"));
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await stopped();
  assert.equal(generations(), 9);
  await page.route("**/api/voice/speech", route => route.fulfill({ status: 401, json: { error: "Pair again." } }));
  await click("latest");
  await click("hear");
  await visible("pair");
  assert.equal(generations(), 9);
  assert.deepEqual(errors, []);
  await checkLiveVoice(browser, shots);
  console.log("Voice phone OK: pairing, tap-only debrief, WAV, confirm, citations, follow-up, mute, quiet hours, speech failures and retry, cancel, denied mic, HTTP typing, Gemini WAV, gesture retry, cache, cancellation and phone fallback.");
} finally {
  await browser.close();
  server.close();
  f.close();
}
