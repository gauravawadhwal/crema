// End-to-end UI check for scale states, reconnect (WS + REST fallback),
// background pause/cap banner, live weightFlow pour ETA, and mid-shot scale
// dropout at both tablet (1340x800) and phone (390x844) sizes. Needs Playwright.
//
//   node scripts/e2e-scale.cjs [--shots <dir>]
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const shotsDir = args.includes("--shots") ? path.resolve(args[args.indexOf("--shots") + 1]) : null;
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

const base = 19600 + Math.floor(Math.random() * 400);
const MOCK = base, SKIN = base + 1;
const procs = [];

function start(cmd, a, env, ready) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, a, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    procs.push(p);
    const t = setTimeout(() => reject(new Error(`${a.join(" ")} did not start`)), 30000);
    p.stdout.on("data", (d) => { if (String(d).includes(ready)) { clearTimeout(t); resolve(p); } });
    p.stderr.on("data", (d) => process.env.DEBUG && process.stderr.write(d));
  });
}
const stop = (p) => { try { process.kill(-p.pid, "SIGTERM"); } catch {} };

function skinServer() {
  const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
  const srv = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const file = path.join(root, "skin", p === "/" ? "index.html" : p);
    if (!file.startsWith(path.join(root, "skin")) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((r) => srv.listen(SKIN, () => r(srv)));
}

let failed = false;
const check = (ok, label, detail = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || !detail ? "" : ` (${detail})`}`); if (!ok) failed = true; };

const postMock = (p, body = {}) => fetch(`http://localhost:${MOCK}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const putMock = (p) => fetch(`http://localhost:${MOCK}${p}`, { method: "PUT" }).then((r) => r.json());
const getMock = (p) => fetch(`http://localhost:${MOCK}${p}`).then((r) => r.json());

(async () => {
  await start("npx", ["tsx", "dev/mock-decaid.ts"], { PORT: String(MOCK) }, "mock-decaid on");
  const skin = await skinServer();
  const browser = await chromium.launch();

  const errs = [];
  const openPage = async (viewport) => {
    const p = await browser.newPage({ viewport, colorScheme: "dark" });
    p.on("pageerror", (e) => errs.push(`${viewport.width}x${viewport.height}: ${e.message}`));
    await p.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}#brew`);
    await p.waitForFunction(() => typeof S !== "undefined" && S.api && !S.api.demo && S.snap && S.link.connected && S.scale.connected && S.scale.weight != null && S.scale.batteryLevel != null && S.presets, null, { timeout: 15000 });
    await p.waitForTimeout(250);
    return p;
  };
  const snap = (p, name) => shotsDir && p.screenshot({ path: `${shotsDir}/${name}.png` });

  try {
    // Seed a recipe so Espresso can start cleanly in live mode.
    const tab = await openPage({ width: 1340, height: 800 });

    // 1. Connected state (tablet)
    const connState = await tab.evaluate(() => ({
      chipTag: document.querySelector("#scaleChip")?.tagName,
      chipText: document.querySelector("#scaleChip")?.textContent.trim(),
      chipDotOk: !!document.querySelector("#scaleChip .dot.ok"),
      tileState: document.querySelector(".scale-tile")?.dataset.scaleState,
      tileMain: document.querySelector(".scale-tile .scale-main")?.textContent.trim(),
      tileSub: document.querySelector(".scale-tile .scale-sub")?.textContent.trim(),
      btnText: document.querySelector("#tareBtn")?.textContent.trim(),
      btnDisabled: document.querySelector("#tareBtn")?.disabled,
    }));
    check(
      connState.chipTag === "SPAN" && connState.chipDotOk && /0\.0 g/.test(connState.chipText) &&
      connState.tileState === "connected" && connState.tileMain === "0.0 g" && /86%/.test(connState.tileSub) &&
      connState.btnText === "Tare" && !connState.btnDisabled,
      "tablet connected scale shows green dot, weight, battery and enabled Tare",
      JSON.stringify(connState),
    );
    await snap(tab, "tablet-scale-connected");

    // 2. Disconnected state + target geometry check (tablet)
    await postMock("/dev/scale/config", { findable: true, scanDelayMs: 1500, connectDelayMs: 400, clearLog: true });
    await postMock("/dev/scale/disconnect", { findable: true, scanDelayMs: 1500, connectDelayMs: 400 });
    await tab.waitForFunction(() => document.querySelector(".scale-tile")?.dataset.scaleState === "disconnected", null, { timeout: 8000 });
    const discState = await tab.evaluate(() => {
      const chip = document.querySelector("#scaleChip");
      const btn = document.querySelector("#tareBtn");
      const cr = chip?.getBoundingClientRect();
      const br = btn?.getBoundingClientRect();
      return {
        chipTag: chip?.tagName,
        chipText: chip?.textContent.trim(),
        chipW: cr?.width ?? 0,
        chipH: cr?.height ?? 0,
        tileMain: document.querySelector(".scale-tile .scale-main")?.textContent.trim(),
        tileSub: document.querySelector(".scale-tile .scale-sub")?.textContent.trim(),
        btnText: btn?.textContent.trim(),
        btnDisabled: btn?.disabled,
        btnW: br?.width ?? 0,
        btnH: br?.height ?? 0,
        scrollH: document.documentElement.scrollHeight,
        innerH: window.innerHeight,
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        scaleWeight: S.scale.weight,
        scaleFlow: S.scale.weightFlow,
      };
    });
    check(
      discState.chipTag === "BUTTON" && /No scale · Reconnect/.test(discState.chipText) && discState.chipH >= 43.5 &&
      discState.tileMain === "No scale" && discState.btnText === "Reconnect" && !discState.btnDisabled && discState.btnH >= 43.5 &&
      discState.scaleWeight === null && discState.scaleFlow === null,
      "tablet disconnected scale shows Reconnect action in both Brew tile and status bar with cleared telemetry",
      JSON.stringify(discState),
    );
    check(discState.scrollH <= discState.innerH && discState.scrollW <= discState.innerW, "tablet Brew still fits without scrolling when scale is disconnected", JSON.stringify(discState));
    await snap(tab, "tablet-scale-disconnected");

    // 3. Click Reconnect -> Searching -> Connecting -> Connected via WS scan with connectPreferredScaleEarly
    await tab.click("#tareBtn");
    await tab.waitForFunction(() => document.querySelector(".scale-tile")?.dataset.scaleState === "searching", null, { timeout: 8000 });
    const searchState = await tab.evaluate(() => ({
      chipTag: document.querySelector("#scaleChip")?.tagName,
      chipText: document.querySelector("#scaleChip")?.textContent.trim(),
      tileMain: document.querySelector(".scale-tile .scale-main")?.textContent.trim(),
      btnDisabled: document.querySelector("#tareBtn")?.disabled,
      dotLive: !!document.querySelector(".scale-tile .dot.live"),
    }));
    check(
      searchState.chipTag === "SPAN" && /Searching for scale/.test(searchState.chipText) &&
      searchState.tileMain === "Searching…" && searchState.btnDisabled && searchState.dotLive,
      "searching state updates Brew tile and status chip and disables Reconnect while scanning",
      JSON.stringify(searchState),
    );
    await snap(tab, "tablet-scale-searching");

    await tab.waitForFunction(() => document.querySelector(".scale-tile")?.dataset.scaleState === "connected", null, { timeout: 10000 });
    const scanLog = (await getMock("/dev/scale/scans")).scans;
    check(
      scanLog.length >= 1 && scanLog.at(-1).via === "ws" && scanLog.at(-1).connect === true && scanLog.at(-1).connectPreferredScaleEarly === true,
      "Reconnect sends Decaid ws/v1/devices scan with connect=true and connectPreferredScaleEarly=true",
      JSON.stringify(scanLog),
    );

    // 3b. REST fallback when ws/v1/devices socket is not open
    await postMock("/dev/scale/config", { findable: true, scanDelayMs: 120, connectDelayMs: 60, clearLog: true });
    await postMock("/dev/scale/disconnect", { findable: true, scanDelayMs: 120, connectDelayMs: 60 });
    await tab.waitForFunction(() => !S.scale.connected, null, { timeout: 5000 });
    await tab.evaluate(async () => {
      const prevStreams = S.streams;
      prevStreams.close();
      await S.api.machine.reconnectScale();
    });
    const restLog = (await getMock("/dev/scale/scans")).scans;
    check(
      restLog.some((x) => x.via === "rest" && x.connect === true && x.connectPreferredScaleEarly === true),
      "Reconnect falls back to GET /api/v1/devices/scan?connect=true&connectPreferredScaleEarly=true when ws/v1/devices is closed",
      JSON.stringify(restLog),
    );
    await tab.reload();
    await tab.waitForFunction(() => typeof S !== "undefined" && S.api && !S.api.demo && S.snap && S.link.connected && S.scale.connected && S.scale.weight != null && S.presets, null, { timeout: 15000 });

    // 4. Pause during sleep & cap-reached banner
    await postMock("/dev/scale/config", { findable: false, scanDelayMs: 120, connectDelayMs: 50, clearLog: true });
    await putMock("/api/v1/machine/state/sleeping");
    await postMock("/dev/scale/disconnect", { findable: false });
    await tab.waitForFunction(() => S.snap?.state?.state === "sleeping" && !S.scale.connected, null, { timeout: 5000 });
    const sleepSub = await tab.evaluate(() => document.querySelector(".scale-tile .scale-sub")?.textContent.trim());
    check(sleepSub === "Paused while asleep", "scale tile honestly shows reconnect is paused while asleep", sleepSub);
    await tab.waitForTimeout(400);
    check((await getMock("/dev/scale/scans")).scans.length === 0, "no background scale scan fires while sleeping");

    // Wake machine & verify cap-reached banner + Reconnect button recovery
    await putMock("/api/v1/machine/state/idle");
    await tab.waitForFunction(() => S.snap?.state?.state === "idle", null, { timeout: 10000 });
    // Drive the cap state cleanly using the real syncScaleReconnect path at max attempts.
    await tab.evaluate(() => { S.scaleReconnect.attempts = E.SCALE_RECONNECT_MAX_ATTEMPTS; S.scaleReconnect.nextAt = null; syncScaleReconnect(); });
    await tab.waitForSelector("#scaleCapBanner", { timeout: 3000 });
    const capState = await tab.evaluate(() => ({
      banner: document.querySelector("#scaleCapBanner")?.textContent.trim(),
      chipText: document.querySelector("#scaleChip")?.textContent.trim(),
      chipWarn: document.querySelector("#scaleChip")?.classList.contains("warn"),
      tileSub: document.querySelector(".scale-tile .scale-sub")?.textContent.trim(),
    }));
    check(
      /Couldn't find your scale/.test(capState.banner) && /Automatic reconnect stopped/.test(capState.banner) &&
      capState.chipWarn && /Scale not found · Reconnect/.test(capState.chipText) && capState.tileSub === "Not found",
      "stopping at retry cap surfaces clear banner, warn chip and tile status",
      JSON.stringify(capState),
    );
    await snap(tab, "tablet-scale-cap");

    await postMock("/dev/scale/config", { findable: true, scanDelayMs: 250, connectDelayMs: 120 });
    await tab.click("#scaleCapBanner [data-scale-reconnect]");
    await tab.waitForFunction(() => S.scale.connected && !document.querySelector("#scaleCapBanner"), null, { timeout: 8000 });
    check(true, "tapping Reconnect in the cap banner clears the banner and reconnects the scale");

    // Close tablet before standalone phone reconnect check so tablet's background
    // reconnect loop cannot race with the phone's disconnect/reconnect assertions.
    await tab.close();

    // 5. Phone viewport (390x844): status bar shows disconnected/searching and Reconnect works
    const phone = await openPage({ width: 390, height: 844 });
    await postMock("/dev/scale/config", { findable: true, scanDelayMs: 600, connectDelayMs: 250, clearLog: true });
    await postMock("/dev/scale/disconnect", { findable: true, scanDelayMs: 600, connectDelayMs: 250 });
    await phone.waitForFunction(() => !S.scale.connected, null, { timeout: 8000 });
    const phoneCollapsed = await phone.textContent("#phoneStatusText");
    check(/No scale/.test(phoneCollapsed), "phone collapsed status bar surfaces disconnected scale", phoneCollapsed);
    await phone.click("#phoneStatusToggle");
    await phone.waitForSelector("#scaleChip[data-scale-reconnect]", { state: "visible", timeout: 8000 });
    const phoneChipBox = await phone.locator("#scaleChip").boundingBox();
    check(phoneChipBox && phoneChipBox.height >= 43.5, "phone status bar Reconnect chip meets 44 px touch target", JSON.stringify(phoneChipBox));
    await snap(phone, "phone-scale-disconnected");
    await phone.click("#scaleChip");
    await phone.waitForFunction(() => S.scale.connected && S.scale.weight != null, null, { timeout: 8000 });
    check(await phone.evaluate(() => S.scale.connected && !/No scale/.test(document.querySelector("#phoneStatusText").textContent)), "phone status bar Reconnect reconnects the scale and clears summary warning");

    // 6. Live pour weightFlow telemetry + live ETA + mid-shot scale dropout (tablet & phone)
    const tab2 = await openPage({ width: 1340, height: 800 });
    await postMock("/dev/scale/config", { findable: false, clearLog: true });
    await putMock("/api/v1/machine/state/espresso");
    await tab2.waitForFunction(() => S.snap?.state?.state === "espresso", null, { timeout: 8000 });
    // Wait for steady weight flow & live ETA to appear during the pour!
    const etaSeen = await tab2.waitForFunction(() => {
      const eta = document.querySelector("#pourEta")?.textContent.trim() || "";
      return S.scale.weightFlow != null && S.scale.weightFlow > 0.3 && /about \d+ s to go/.test(eta);
    }, null, { timeout: 25000 }).then(() => true, () => false);
    const pourLive = await tab2.evaluate(() => ({
      weight: S.scale.weight,
      weightFlow: S.scale.weightFlow,
      eta: document.querySelector("#pourEta")?.textContent.trim(),
      yieldText: document.querySelector("#pourYieldText")?.textContent.trim(),
    }));
    check(etaSeen, "live pour captures scale flow and displays live 'about N s to go' ETA", JSON.stringify(pourLive));
    await snap(tab2, "tablet-pour-eta");

    // Now drop the scale mid-shot and verify honest UI on both tablet and phone!
    await postMock("/dev/scale/config", { findable: false, clearLog: true });
    await postMock("/dev/scale/disconnect", { findable: false });
    await tab2.waitForFunction(() => !S.scale.connected && !document.querySelector("#pourScaleWarn").hidden, null, { timeout: 8000 });
    await phone.waitForFunction(() => !S.scale.connected && !document.querySelector("#pourScaleWarn").hidden, null, { timeout: 8000 });
    const dropCheck = async (p) => p.evaluate(() => ({
      weightText: document.querySelector("#pourWeight")?.textContent.trim(),
      yieldHidden: document.querySelector("#pourYield")?.hidden,
      warnHidden: document.querySelector("#pourScaleWarn")?.hidden,
      warnText: document.querySelector("#pourScaleWarn")?.textContent.trim(),
      noteText: document.querySelector(".pour-note")?.textContent.trim(),
      chipText: document.querySelector("#scaleChip")?.textContent.trim(),
      chipTag: document.querySelector("#scaleChip")?.tagName,
      phoneStatus: document.querySelector("#phoneStatusText")?.textContent.trim(),
      scaleWeight: S.scale.weight,
      scaleFlow: S.scale.weightFlow,
    }));
    const tabDrop = await dropCheck(tab2);
    const phoneDrop = await dropCheck(phone);
    check(
      tabDrop.weightText === "–" && tabDrop.yieldHidden && !tabDrop.warnHidden &&
      /stopped reporting during the shot/i.test(tabDrop.warnText) &&
      /stopped reporting during the shot/i.test(tabDrop.noteText) &&
      tabDrop.chipTag === "SPAN" && tabDrop.chipText === "Scale dropped" &&
      tabDrop.scaleWeight === null && tabDrop.scaleFlow === null,
      "tablet mid-shot scale dropout clears stale weight/flow and shows honest warning without Reconnect",
      JSON.stringify(tabDrop),
    );
    check(
      phoneDrop.weightText === "–" && phoneDrop.yieldHidden && !phoneDrop.warnHidden &&
      /stopped reporting during the shot/i.test(phoneDrop.warnText) &&
      /Scale dropped/.test(phoneDrop.phoneStatus),
      "phone mid-shot scale dropout shows honest inline warning and status",
      JSON.stringify(phoneDrop),
    );
    await snap(tab2, "tablet-pour-scale-dropped");
    await snap(phone, "phone-pour-scale-dropped");

    // Verify no background scan fired while the shot was running.
    await tab2.waitForTimeout(500);
    check((await getMock("/dev/scale/scans")).scans.length === 0, "no background scale scan fires during a running shot");

    // Stop the shot cleanly.
    await putMock("/api/v1/machine/state/idle");
    await tab2.waitForFunction(() => S.snap?.state?.state === "idle", null, { timeout: 8000 });
    check(await tab2.evaluate(() => document.querySelector("#pourScaleWarn").hidden || document.querySelector("#pourLeft").hidden), "stopping shot exits pour mode cleanly");

    await phone.close();
    await tab2.close();
  } finally {
    await browser.close();
    skin.close();
    procs.forEach(stop);
  }

  if (errs.length) {
    console.error("Page errors:\n  " + errs.join("\n  "));
    failed = true;
  }
  process.exit(failed ? 1 : 0);
})();
