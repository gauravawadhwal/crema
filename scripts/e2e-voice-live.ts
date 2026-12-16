// Run from e2e-voice.ts. All HTTPS routes and the browser WebSocket terminate
// inside this test. The real NAS relay is separately exercised on loopback.
import { strict as assert } from "node:assert";
import type { Browser, WebSocketRoute } from "playwright";
import { fixture, key } from "../test/voice-fixture.js";
import { createVoiceApp } from "../server/voice/app.js";
import { createLiveRelay } from "../server/voice/live-relay.js";

export async function checkLiveVoice(browser: Browser, shots?: string) {
  const f = await fixture();
  const host = "live.test.ts.net:8443", origin = "https://" + host;
  process.env.GEMINI_API_KEY = key;
  delete process.env.CREMA_VOICE_PAIRING;
  process.env.CREMA_VOICE_TTS = "gemini";
  const relay = createLiveRelay(f.decaidUrl, origin, key, () => { throw new Error("No upstream permitted"); });
  const app = createVoiceApp(f.decaidUrl, relay);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    timezoneId: "Australia/Sydney", colorScheme: "dark" });
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  const click = (id: string) => page.locator("#" + id).tap();
  const visible = (id: string) => page.locator("#" + id).waitFor();
  const state = (s: string) => page.waitForFunction(v => document.getElementById("live-status")?.textContent?.includes(v), s);
  const capture = async (name: string) => {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll("button")].every(b => !b.offsetWidth || b.offsetHeight >= 44)), name);
    if (shots) await page.screenshot({ path: shots + "/" + name + ".png" });
  };
  let socket: WebSocketRoute, observed!: () => void;
  const microphone = new Promise<void>(resolve => { observed = resolve; });
  const emit = (type: string, extra: object = {}) => socket.send(JSON.stringify({ type, ...extra }));
  try {
    await page.route("**/*", async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) { errors.push("Off-origin request"); return route.abort(); }
      const response = await app.request(url.pathname, {
        method: req.method(), headers: { ...await req.allHeaders(), host }, body: req.postDataBuffer(),
      });
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
    });
    await page.routeWebSocket("**/*", ws => {
      socket = ws;
      if (ws.url() !== "wss://" + host + "/api/voice/live") throw new Error("Unexpected socket");
      ws.onMessage(frame => {
        if (typeof frame !== "string") {
          if (frame.length !== 640) errors.push("Bad PCM size");
          if (frame.some(v => v)) observed();
        } else if (frame === "ping") emit("pong");
        else if (frame !== "keep") {
          if (typeof JSON.parse(frame).ticket !== "string") errors.push("No live ticket");
          emit("ready");
        }
      });
    });
    await page.addInitScript(() => {
      const w = window as any;
      w.tracks = [];
      // Chromium loads AudioWorklet modules outside Playwright's request interception.
      // Fetch the actual served module through the test router and execute it as a blob.
      const add = Worklet.prototype.addModule;
      Worklet.prototype.addModule = async function (url) {
        const script = await fetch(url);
        const local = URL.createObjectURL(await script.blob());
        try { return await add.call(this, local); } finally { URL.revokeObjectURL(local); }
      };
      navigator.mediaDevices.getUserMedia = async () => {
        if (w.denied) throw new DOMException("Denied", "NotAllowedError");
        const ac = new AudioContext(), osc = ac.createOscillator(), out = ac.createMediaStreamDestination();
        const gain = ac.createGain();
        gain.gain.value = .1;
        osc.connect(gain).connect(out);
        osc.start();
        w.tracks.push(out.stream.getAudioTracks()[0]);
        return out.stream;
      };
      const original = AudioBufferSourceNode.prototype.stop;
      w.stops = 0;
      AudioBufferSourceNode.prototype.stop = function () { w.stops++; original.call(this); };
    });
    const now = (hour: number) => page.clock.setFixedTime(new Date("2026-12-10T" + hour + ":00:00+11:00"));
    const released = () => page.evaluate(() => (window as any).tracks.every((t: MediaStreamTrack) => t.readyState === "ended"));
    await now(10);
    await page.goto(origin + "/voice");
    await visible("start-live");
    await visible("talk");
    await capture("live-start");
    await page.evaluate(() => { (window as any).denied = true; });
    await click("start-live");
    await state("Live unavailable");
    assert(await released());
    assert(await page.isHidden("#live-note"), "No note button after a denied microphone");
    await click("live-end");
    await visible("talk");
    await page.evaluate(() => { (window as any).denied = false; });
    await click("start-live");
    await state("Listening");
    const packet = await Promise.race([microphone.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 3000))]);
    assert(packet, "No synthetic microphone packets");
    emit("input", { text: "How did those compare?" });
    emit("checking");
    const cards = (await (await app.request("/api/voice/latest", { headers: { host } })).json() as any).shot;
    emit("records", { cards: [{ ...cards, id: "kenya1", timestamp: f.shots[1].timestamp, grind: "1.45", seconds: 23 }], coffees: [] });
    emit("output", { text: "The yield was the same…" });
    socket!.send(Buffer.alloc(96_000));
    await state("Speaking");
    assert.equal(await page.locator("#live-records article").count(), 2);
    await capture("live-speaking");
    emit("interrupted");
    emit("turn", { interrupted: true });
    await visible("live-cut");
    assert(await page.evaluate(() => (window as any).stops > 0));
    assert(await page.isHidden("#live-note"));
    emit("input", { text: "Sweet peach, no bitterness." });
    emit("output", { text: "How was the finish?" });
    socket!.send(Buffer.alloc(48_000));
    emit("turn", { finish: "Live limit reached." });
    emit("end", { reason: "Live limit reached." });
    await state("Speaking · mic off");
    assert(await released());
    await state("Live limit reached");
    assert.equal(await page.evaluate(() => (window as any).stops), 1, "Last answer should finish playing");
    await visible("live-note");
    await click("live-note");
    await visible("sheet");
    assert(await page.isHidden("#hush"), "No push-to-talk replay for a Live draft");
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    assert(await page.isHidden("#hush"));
    assert(await released());
    assert.equal(f.writes.length, 0);
    assert.equal(await page.inputValue("#note"), "Sweet peach, no bitterness.");
    assert.equal(await page.locator("#tags [aria-pressed=true]").count(), 0);
    await page.click("#tags button:text-is('Sweet')");
    await page.fill("#note", "Peach and honey.");
    await capture("live-note");
    await click("save");
    await visible("saved");
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.shots[0].annotations.extras.crema.tasteTags, ["Sweet"]);
    assert.equal(f.shots[0].annotations.espressoNotes, "Peach and honey.");
    await now(23);
    await click("start-live");
    await state("Listening");
    emit("output", { text: "Quiet test" });
    socket!.send(Buffer.alloc(4800));
    emit("turn");
    await visible("live-replay");
    assert(await page.isHidden("#live-stop"));
    await visible("live-note");
    assert.equal(await page.textContent("#live-note"), "Type a tasting note");
    emit("input", { text: "Trailing words", late: true });
    emit("output", { text: " continued", late: true });
    await page.waitForFunction(() => document.getElementById("live-output")?.textContent === "Quiet test continued");
    assert.equal(await page.textContent("#live-note"), "Use as tasting");
    assert.equal(await page.textContent("#live-input"), "Trailing words");
    assert(await page.isVisible("#live-replay"));
    await click("sound");
    assert(await page.isHidden("#live-replay"));
    await click("sound");
    await click("live-pause");
    await state("paused");
    assert(await released());
    await click("live-pause");
    await state("Listening");
    assert(await page.isHidden("#live-note"), "No note button before a completed turn");
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await state("Live ended");
    assert(await released());
    assert(await page.isHidden("#live-note"), "No note button after an unfinished call ends");
    await click("live-end");
    await visible("talk");
    assert.equal(f.calls.length, 0);
    assert.deepEqual(errors, []);
    console.log("Live phone OK: mic frames, barge-in, two records, final playback, tap-only save, quiet hours, mute, pause, resume, pagehide, fallback.");
  } finally {
    await page.close();
    f.close();
  }
}
