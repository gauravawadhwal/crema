// Local HTTPS and real Crema streams to mock-decaid. All Gemini traffic is
// intercepted and the only microphone is a generated audio track.
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { chromium } from "playwright";
import { createApp } from "../server/app.js";
import { ProviderChain } from "../server/llm/index.js";
import { attachStreams } from "../server/streams.js";
import { createLiveRelay } from "../server/voice/live-relay.js";
import { fixture, key, transcript } from "../test/voice-fixture.js";

const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const certs = mkdtempSync(join(tmpdir(), "crema-phone-"));
const tls = () => {
  const cert = join(certs, "cert.pem"), key = join(certs, "key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { key: readFileSync(key), cert: readFileSync(cert) };
};
const port = 25000 + Math.floor(Math.random() * 1000);
const decaidUrl = "http://127.0.0.1:" + port;
const localFetch = globalThis.fetch;
const sim = spawn(process.execPath, ["--import", "tsx", "dev/mock-decaid.ts"],
  { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
// Use Chromium's clocked silent output even on hosts without an audio device.
const browser = await chromium.launch({ args: ["--disable-audio-output"] });
const f = await fixture();
let app: ReturnType<typeof createApp>;
const server = serve({ hostname: "127.0.0.1", port: 0, createServer, serverOptions: tls(),
  fetch: request => app.fetch(request) });
try {
  await once(sim.stdout, "data", { signal: AbortSignal.timeout(15_000) });
  const seed = async (path: string, data: object) => {
    const res = await fetch(decaidUrl + path, { method: "POST", body: JSON.stringify(data) });
    assert(res.ok);
  };
  await seed("/dev/shots/seed", { shots: f.shots });
  await seed("/api/v1/beans", { id: "kenya", name: "Kipchoge Ridge Kenya", roaster: "Sunstone Roasters" });
  const { profile, context } = await (await localFetch(decaidUrl + "/api/v1/workflow")).json();
  await seed("/api/v1/store/crema/bean:kenya", { recipe: {
    profileTitle: profile.title, doseG: context.targetDoseWeight, yieldG: context.targetYield,
    tempC: profile.steps[0].temperature, targetTimeS: [25, 30],
  } });
  await seed("/api/v1/store/crema/settings", { aiEnabled: true, grinderId: "lagom-p80" });
  const address = server.address();
  assert(address && typeof address !== "string");
  const external = new URL("https://127.0.0.1:" + address.port);
  const live = createLiveRelay(decaidUrl, external.origin, key, () => { throw new Error("Unexpected upstream"); });
  process.env.GEMINI_API_KEY = key;
  process.env.CREMA_VOICE_TTS = "gemini";
  delete process.env.CREMA_VOICE_PAIRING;
  globalThis.fetch = f.fetch as typeof fetch;
  app = createApp({ llm: new ProviderChain(["mock"]), decaidUrl, external, live });
  app.use("/*", serveStatic({ root: "./skin" }));
  attachStreams(server, decaidUrl, external, live);

  const errors: string[] = [];
  for (const colorScheme of ["dark", "light"] as const) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme, isMobile: true, hasTouch: true,
      locale: "en-AU", timezoneId: "Australia/Sydney", ignoreHTTPSErrors: true });
    page.setDefaultTimeout(8000);
    page.on("pageerror", err => errors.push(err.message));
    await page.route("**/*", route => new URL(route.request().url()).origin === external.origin ? route.continue() : route.abort());

    await page.routeWebSocket("**/api/voice/live", socket => {
      socket.onMessage(data => {
        if (typeof data !== "string") return;
        if (data === "ping") socket.send(JSON.stringify({ type: "pong" }));
        else {
          assert.equal(typeof JSON.parse(data).ticket, "string");
          socket.send(JSON.stringify({ type: "ready" }));
        }
      });
    });
    await page.addInitScript(light => {
      (window as any).sockets = [];
      window.WebSocket = class extends WebSocket {
        constructor(url: string, protocols?: string | string[]) {
          super(url, protocols);
          (window as any).sockets.push(this);
          this.addEventListener("message", () => { (this as any).received = true; }, { once: true });
        }
      };
      localStorage.setItem("crema:look", JSON.stringify(light ? "crema" : "verde"));
      localStorage.setItem("crema:decaid", JSON.stringify("http://127.0.0.1:1"));
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext(), output = audio.createMediaStreamDestination();
        const osc = audio.createOscillator(), gain = audio.createGain();
        gain.gain.value = .1;
        osc.connect(gain).connect(output);
        osc.start();
        osc.stop(audio.currentTime + .8);
        (window as any).track = output.stream.getAudioTracks()[0];
        return output.stream;
      };
    }, colorScheme === "light");
    const snapshot = async (name: string) => {
      if (shots) await page.screenshot({ path: join(shots, name + ".png") });
    };
    await page.goto(external.href);
    const voice = page.frameLocator("#askFrame");
    await voice.locator("#start-live").waitFor();
    await page.waitForFunction("S.shelfLoaded && S.next && S.snap && S.water && S.scale.connected && S.ready");
    await page.locator("#toast").waitFor({ state: "hidden" });
    // The devices REST read can win the race with the last socket handshake.
    // Wait for the socket's first frame too, before checking upstream counts.
    await page.waitForFunction(() => (window as any).sockets.filter((ws: WebSocket) =>
      ws.readyState === WebSocket.OPEN && (ws as any).received).length === 6);
    const sockets: string[] = await page.evaluate(() => (window as any).sockets.map((ws: WebSocket) => ws.url));
    const open = await (await localFetch(decaidUrl + "/dev/sockets")).json();
    for (const path of ["machine/snapshot", "machine/shotState", "machine/waterLevels", "scale/snapshot", "devices", "plugins/time-to-ready.reaplugin/timeToReady"]) {
      assert(sockets.includes("wss://" + external.host + "/decaid/ws/v1/" + path), path);
      assert.equal(open["/ws/v1/" + path], 1, path);
    }
    assert(sockets.every(s => s.startsWith("wss://" + external.host + "/decaid/ws/v1/")));
    assert.equal(await voice.locator("#talk").innerText(), "Push to talk");
    assert.match(await voice.locator("#cards").innerText(), /Kipchoge Ridge Kenya/);
    assert.equal(await voice.locator("body").evaluate(el => getComputedStyle(el).backgroundColor),
      await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor));
    for (const [width, height] of [[320, 568], [360, 740], [375, 667], [390, 844], [430, 932]]) {
      await page.setViewportSize({ width, height });
      const tabs = page.locator(".rail a:visible");
      assert.equal(await tabs.count(), 6);
      const rail = (await page.locator(".rail").boundingBox())!;
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert(await voice.locator("body").evaluate(el => el.scrollWidth <= innerWidth));
      for (const target of [...await tabs.all(), page.locator("#addBag"), voice.locator("#talk"), voice.locator("#start-live"),
        voice.locator("#latest"), voice.locator("#words")]) {
        const b = (await target.boundingBox())!;
        assert(b.width >= 44 && b.height >= 44 && b.x >= 0 && b.x + b.width <= width + .5 &&
          b.y >= 0 && b.y + b.height <= height, JSON.stringify({ width, b, text: await target.innerText() }));
        if (b.y < rail.y) assert(b.y + b.height <= rail.y);
      }
      await snapshot("home-" + colorScheme + "-" + width);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#addBag").tap();
    await page.locator('#mode-photo[aria-selected="true"]').waitFor();
    assert.equal(await page.locator('#photoInput').getAttribute("type"), "file");
    await snapshot("photo-" + colorScheme);
    for (const view of ["shelf", "shots", "profiles", "settings", "brew", "ask"]) {
      await page.locator('[data-view="' + view + '"]').tap();
      await page.locator("#view-" + view).waitFor();
      if (view === "brew") {
        assert(await page.locator('[data-run="espresso"]').isEnabled());
        await snapshot("brew-" + colorScheme);
      }
    }
    await voice.locator("#start-live").tap();
    await voice.getByText(/Listening.*mic on/).waitFor();
    await snapshot("live-" + colorScheme);
    await page.locator('[data-view="shelf"]').tap();
    await page.locator("#view-shelf").waitFor();
    assert(await voice.locator("body").evaluate(() => (window as any).track.readyState === "ended"));
    await page.locator('[data-view="ask"]').tap();
    await voice.locator("#live-end").tap();
    await voice.locator("#latest").tap();
    await voice.locator("#talk").tap();
    await voice.locator("#meter").waitFor();
    await snapshot("listening-" + colorScheme);
    await voice.locator("#sheet").waitFor();
    assert.match(await voice.locator("#target").innerText(), /Kipchoge Ridge Kenya/);
    assert.equal(await voice.locator("#note").inputValue(), transcript);
    assert.equal(await voice.locator("#tags [aria-pressed=true]").count(), 2);
    assert(await voice.locator("body").evaluate(() => (window as any).track.readyState === "ended"));
    const readNote = async () => (await (await localFetch(decaidUrl + "/api/v1/shots/kenya2")).json()).annotations.espressoNotes;
    assert.equal(await readNote(), "");
    await snapshot("note-" + colorScheme);
    if (colorScheme === "dark") {
      await voice.locator("#discard").tap();
      assert.equal(await readNote(), "");
    } else {
      await voice.locator("#save").tap();
      await voice.locator("#saved").waitFor();
      assert.equal(await readNote(), transcript);
    }
    await page.setViewportSize({ width: 1340, height: 800 });
    await page.locator("#view-brew").waitFor();
    assert(await page.locator('[data-view="ask"]').isHidden());
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log("Phone home OK: private HTTPS, five WSS feeds, ten layouts, photo, navigation, Live mic release, push-to-talk WAV, review, cancel, confirmed tasting and tablet resize.");
} finally {
  sim.kill();
  f.close();
  await browser.close();
  server.close();
  rmSync(certs, { recursive: true, force: true });
}
