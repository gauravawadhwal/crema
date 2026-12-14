// Run with npx tsx scripts/e2e-voice.ts [screenshot-directory]. No keys or hardware.
import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { serve } from "@hono/node-server";
import { chromium } from "playwright";
import { createApp } from "../server/app.js";
import { ProviderChain } from "../server/llm/index.js";
import { answer, decaidUrl, fixture, key, token, transcript } from "../test/voice-fixture.js";

const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
process.env.GEMINI_API_KEY = key;
process.env.CREMA_VOICE_TOKEN = token;
const f = fixture();
globalThis.fetch = f.fetch as typeof fetch;
const app = createApp({ llm: new ProviderChain(["mock"]), decaidUrl });
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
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
    if (url.hostname === "phone.invalid") {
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
  await page.getByText("Play answer", { exact: true }).waitFor();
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
  await page.goto("http://phone.invalid/voice");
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
  assert.deepEqual(errors, []);
  console.log("Voice phone OK: pairing, tap-only debrief, WAV, confirm, citations, follow-up, mute, quiet hours, speech failures and retry, cancel, denied mic, HTTP typing.");
} finally {
  await browser.close();
  server.close();
}
