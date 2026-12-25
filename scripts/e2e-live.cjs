// End-to-end check of live mode against the simulator: the app served the way
// Decaid serves a skin, talking to the simulated machine directly, with and
// without the optional Crema server. Needs Playwright.
//
//   node scripts/e2e-live.cjs
//
// It checks that:
//   1. with no Crema server, the app runs live: coffees are typed in by hand,
//      and the rules pick the profile and give dial-in advice
//   2. with a Crema server (mock AI), identify and the AI recipe work
//   3. when the server stops, recipes fall back to the rules and the status bar says so
//   4. with AI switched off in Settings, the server isn't used even when it's up
//   5. the phone app served by the Crema server reaches the machine through its
//      proxy and shares the tablet's coffees and settings
//   6. speaking into "Describe it": the microphone (a generated stand-in) is recorded, stopped after the pause, sent to the server as
//      16 kHz WAV, written down (mock transcriber) and looked up
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const base = 19000 + Math.floor(Math.random() * 500);
const MOCK = base, SKIN = base + 1, CREMA = base + 2;
const procs = [];

function start(cmd, args, env, ready) {
  return new Promise((resolve, reject) => {
    // Its own process group, so stopping it also stops the node process npx starts.
    const p = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    procs.push(p);
    const t = setTimeout(() => reject(new Error(`${args.join(" ")} did not start`)), 30000);
    p.stdout.on("data", (d) => { if (String(d).includes(ready)) { clearTimeout(t); resolve(p); } });
    p.stderr.on("data", (d) => process.env.DEBUG && process.stderr.write(d));
  });
}
const stop = (p) => { try { process.kill(-p.pid, "SIGTERM"); } catch {} };
// A stand-in microphone, generated in the page: 1.5 s of syllable-like tone bursts, then
// silence, so the app hears speech and then a pause. Everything after getUserMedia is the
// app's own code (recording, pause detection, downsampling, WAV, upload).
const FAKE_MIC = `navigator.mediaDevices.getUserMedia = async () => {
  const ac = new AudioContext(), rate = ac.sampleRate, n = Math.round(rate * 6), buf = ac.createBuffer(1, n, rate), x = buf.getChannelData(0);
  for (let i = 0; i < n; i++) { const t = i / rate, env = t < 1.5 ? Math.max(0, Math.sin(Math.PI * t * 4)) : 0, f = 140 + 40 * Math.sin(2 * Math.PI * 3 * t);
    x[i] = env * 0.3 * (Math.sin(2 * Math.PI * f * t) + 0.5 * Math.sin(4 * Math.PI * f * t)); }
  const src = ac.createBufferSource(), out = ac.createMediaStreamDestination(); src.buffer = buf; src.connect(out); src.start();
  return out.stream;
};`;
// Decaid serves skins as plain static files from their own origin.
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

(async () => {
  await start("npx", ["tsx", "dev/mock-decaid.ts"], { PORT: String(MOCK) }, "mock-decaid on");
  const skin = await skinServer();
  const crema = () => start("npx", ["tsx", "server/main.ts"], { PORT: String(CREMA), LLM_PROVIDERS: "mock", DECAID_URL: "" }, "crema on");

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1340, height: 800 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(e.message));
  const S = (fn) => page.evaluate(fn);
  const open = async (query) => {
    await page.goto(`http://localhost:${SKIN}/?full&${query}`);
    await page.waitForFunction(() => window.S?.api || (typeof S !== "undefined" && S.api), null, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1200);
  };
  const addByHand = async (roaster, name) => {
    await page.goto(`http://localhost:${SKIN}/?full#add`); await page.waitForTimeout(1200);
    await page.evaluate(() => setMode("manual"));
    await page.fill("#mRoaster", roaster); await page.fill("#mName", name);
    await page.selectOption("#mProcess", "Natural"); await page.selectOption("#mRoast", "light");
    await page.click("#identifyBtn");
    await page.click("#saveBean");
    await page.waitForFunction((n) => S.current?.info.name.value === n && S.current.recipe, name, { timeout: 15000 });
  };

  try {
    // ---- 1. machine only ----
    await open(`decaid=http://localhost:${MOCK}`);
    check(await S(() => S.api && !S.api.demo), "runs live against the machine with no Crema server");
    // The live and demo backends implement one interface (CLAUDE.md, "Two backends, one
    // interface"). Compare their members, two levels deep, so adding a capability to one
    // and forgetting the other fails here. `info` holds display values, not members.
    const DEMO_ONLY = ["machine.refill()"]; // the demo's "Refill (demo)" button; a real tank is refilled by hand
    const contract = await S(() => {
      const shape = (o, pre = "", depth = 0, out = []) => {
        for (const k of Object.keys(o)) {
          const v = o[k], path = pre ? `${pre}.${k}` : k;
          if (typeof v === "function") out.push(`${path}()`);
          else if (v && typeof v === "object" && !Array.isArray(v) && depth < 2 && k !== "info") shape(v, path, depth + 1, out);
          else out.push(path);
        }
        return out;
      };
      const live = new Set(shape(S.api)), demo = new Set(shape(makeDemoApi()));
      return { onlyLive: [...live].filter((x) => !demo.has(x)), onlyDemo: [...demo].filter((x) => !live.has(x)) };
    });
    const drift = [...contract.onlyLive.map((x) => `live only: ${x}`), ...contract.onlyDemo.filter((x) => !DEMO_ONLY.includes(x)).map((x) => `demo only: ${x}`)];
    check(!drift.length, "the live and demo backends have the same members", drift.join(", "));
    check(await page.isHidden("#demoBanner"), "no demo banner");
    check(await S(() => !S.api.ai.available && !S.api.ai.on), "AI reported unavailable");
    await page.goto(`http://localhost:${SKIN}/?full#add`); await page.waitForTimeout(800);
    check(await page.isHidden("#addModes") && await page.isVisible("#mRoaster") && await page.isVisible("#addNoAi"), "Add offers typing the details only");
    await addByHand("Test Roasters", "Hand Entry");
    check(await S(() => S.current.recipeSource === "rules"), "rules chose the recipe");

    // The machine's recipe vs the screen. Decaid has no workflow stream, so the app
    // re-reads the workflow: on boot, on focus, on link-up, every minute, before a start.
    const wfPut = (b) => fetch(`http://localhost:${MOCK}/api/v1/workflow`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    const wfGet = async () => (await fetch(`http://localhost:${MOCK}/api/v1/workflow`)).json();
    const recheck = async () => { await S(() => window.dispatchEvent(new Event("focus"))); await page.waitForTimeout(600); };
    await S(() => loadOntoMachine(true));
    // A real reload: goto to the same URL with another #hash wouldn't reload the page.
    await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.reload(); await page.waitForFunction(() => S.next && S.link.connected && S.shelfLoaded, null, { timeout: 15000 }); await page.waitForTimeout(800);
    check(await S(() => S.loaded) && /Loaded/.test(await page.textContent("#loadBtn")), "after a reload, a recipe already on the machine shows as loaded");
    const dose0 = await S(() => S.next.doseG);
    await wfPut({ context: { targetDoseWeight: dose0 + 1.5 } }); // another client changes the dose
    await recheck();
    const adopted = await S(() => ({ dose: S.next.doseG, loaded: S.loaded, toast: document.querySelector("#toast").textContent, label: document.querySelector(".pick-src")?.textContent }));
    check(adopted.dose === dose0 + 1.5 && adopted.loaded && /changed elsewhere/.test(adopted.toast) && /set on the machine/.test(adopted.label), "a change made elsewhere for this coffee's bag is taken, labelled and announced", JSON.stringify(adopted));
    await S(() => (document.querySelector('[data-value="dose"]').click(), document.querySelector('#valuePlus').click(), document.querySelector('#valueSet').click())); // an unsaved edit here...
    const mine = await S(() => S.next.doseG);
    await wfPut({ context: { targetDoseWeight: 15 } }); // ...and another change elsewhere
    await recheck();
    check(await S(() => S.next.doseG) === mine && !(await S(() => S.loaded)), "an unsaved edit on screen isn't overwritten by a change elsewhere");
    await S(() => loadOntoMachine(true));
    const otherProfile = await S(async () => (await fetch(`${S.api.info.decaidUrl}/api/v1/profiles?visibility=visible`).then((r) => r.json())).map((x) => x.profile).find((x) => x.title !== S.next.profileTitle));
    await wfPut({ profile: otherProfile }); // changed elsewhere, not yet noticed here
    await S(() => startOp("espresso"));
    await page.waitForFunction(() => S.snap?.state?.state === "espresso", null, { timeout: 10000 }).catch(() => {});
    const started = { machine: (await wfGet()).profile.title, screen: await S(() => S.next.profileTitle) };
    check(started.machine === started.screen, "starting espresso loads the screen's recipe if the machine has changed", JSON.stringify(started));
    await S(() => stopMachine()); await page.waitForFunction(() => S.snap?.state?.state !== "espresso" && !shotSaving(), null, { timeout: 10000 }).catch(() => {});
    // A recipe with no bag recorded (what Streamline and Decaid's defaults leave) isn't
    // this coffee's: a reload keeps the coffee's own recipe instead of taking it.
    const own = await S(() => ({ title: S.current.recipe.profileTitle, dose: S.current.recipe.doseG }));
    const untagged = await S(async () => (await fetch(`${S.api.info.decaidUrl}/api/v1/profiles?visibility=visible`).then((r) => r.json())).map((x) => x.profile).find((x) => x.title !== S.current.recipe.profileTitle));
    await wfPut({ profile: untagged, context: { beanBatchId: null, targetDoseWeight: 15.5 } });
    const afterPut = await wfGet();
    await page.reload(); await page.waitForFunction(() => S.next && S.link.connected && S.shelfLoaded, null, { timeout: 15000 }); await page.waitForTimeout(800);
    const kept = { ...(await S(() => ({ title: S.next.profileTitle, dose: S.next.doseG, loaded: S.loaded, label: document.querySelector(".pick-src")?.textContent }))), own, putMachine: { t: afterPut.profile.title, d: afterPut.context.targetDoseWeight, b: afterPut.context.beanBatchId }, nowMachine: await wfGet().then((w) => ({ t: w.profile.title, d: w.context.targetDoseWeight, b: w.context.beanBatchId })) };
    check(kept.title === own.title && kept.dose !== 15.5 && !kept.loaded && !/set on the machine/.test(kept.label), "after a reload, a recipe left by another skin doesn't replace the coffee's own", JSON.stringify(kept));
    await S(() => loadOntoMachine(true));
    await wfPut({ context: { beanBatchId: "someone-elses-batch" } });
    await recheck();
    const other = await S(() => ({ loaded: S.loaded, toast: document.querySelector("#toast").textContent }));
    check(!other.loaded && /another recipe/.test(other.toast), "another coffee's recipe on the machine marks this one as not loaded", JSON.stringify(other));
    await S(() => loadOntoMachine(true));
    // Leaving for Decaid's dashboard: only inside Decaid's WebView, and not mid-operation.
    await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForSelector("#sGhc", { timeout: 10000 });
    check(await page.locator("#exitDash").count() === 0, "no Decaid exit in an ordinary browser");

    // Settings show Decaid's values without writing defaults on entry. Numeric
    // edits must use the actual API units and never leave impossible values shown.
    {
      const writes = [];
      const capture = (r) => { if (r.method() === "POST" && /\/api\/v1\/(machine\/settings|machine\/waterLevels|presence\/settings|settings)$/.test(r.url())) writes.push({ url: r.url(), body: r.postDataJSON() }); };
      page.on("request", capture);
      await S(() => renderSettings());
      check(writes.length === 0, "opening Settings never applies machine defaults");
      check(await page.inputValue("#sFan") === "50" && await page.inputValue("#sSleepMin") === "30" && await page.inputValue("#sWaterWarn") === "7", "Settings reads fan, sleep and refill values from Decaid");
      await page.fill("#sSleepMin", "-5"); await page.locator("#sSleepMin").press("Tab");
      await page.waitForFunction(() => !document.querySelector("#sSleepMin").disabled);
      check(await page.inputValue("#sSleepMin") === "0" && writes.at(-1).body.sleepTimeoutMinutes === 0, "negative sleep minutes become Decaid's timer-off value, never a negative write");
      await page.fill("#sSleepMin", "999"); await page.locator("#sSleepMin").press("Tab");
      await page.waitForFunction(() => !document.querySelector("#sSleepMin").disabled);
      check(await page.inputValue("#sSleepMin") === "240", "sleep minutes respect Decaid's 240-minute maximum");
      await page.fill("#sSleepMin", "30"); await page.locator("#sSleepMin").press("Tab");
      await page.waitForFunction(() => !document.querySelector("#sSleepMin").disabled);
      await page.fill("#sFan", "99"); await page.locator("#sFan").press("Tab");
      await page.waitForFunction(() => !document.querySelector("#sFan").disabled);
      check(await page.inputValue("#sFan") === "50" && writes.at(-1).body.fan === 50, "fan threshold is limited to DE1's 50 °C maximum and read back");
      const beforeEmpty = writes.length;
      await page.fill("#sFan", ""); await page.locator("#sFan").press("Tab");
      await page.waitForFunction(() => !document.querySelector("#sFan").disabled);
      check(writes.length === beforeEmpty && await page.inputValue("#sFan") === "50", "blank fan value is rejected without changing the machine");
      await page.fill("#sWaterWarn", "10"); await page.locator("#sWaterWarn").press("Tab");
      await page.waitForFunction(() => S.water?.refillLevel === 10);
      check(writes.at(-1).body.refillLevel === 10 && !("warningThresholdPercentage" in writes.at(-1).body), "refill warning writes millimetres and updates the live stream");
      await page.fill("#sWaterWarn", "7"); await page.locator("#sWaterWarn").press("Tab");
      await page.waitForFunction(() => S.water?.refillLevel === 7);
      await page.waitForFunction(() => !document.querySelector("#sWaterWarn").disabled);
      const beforeToggle = writes.length;
      await page.check("#sGhc");
      await page.waitForFunction(() => S.ghc === true);
      check(writes.length === beforeToggle, "machine-buttons-only preference changes this device's UI, never the machine", JSON.stringify({ beforeToggle, writes }));
      await page.uncheck("#sGhc");
      await page.route(/\/api\/v1\/machine\/settings$/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{}' }));
      await S(() => renderSettings());
      check(await page.isDisabled("#sFan") && await page.inputValue("#sFan") === "", "missing machine values stay unavailable instead of becoming invented defaults");
      await page.unroute(/\/api\/v1\/machine\/settings$/);
      await S(() => renderSettings());
      page.off("request", capture);
    }

    // Decaid scale and tablet power settings (/api/v1/settings): read current values,
    // send only single-key validated writes on explicit user changes, and roll back on error.
    {
      const decaidWrites = [];
      const capDecaid = (r) => { if (r.method() === "POST" && /\/api\/v1\/settings$/.test(r.url())) decaidWrites.push(r.postDataJSON()); };
      page.on("request", capDecaid);
      await S(() => renderSettings());
      check(decaidWrites.length === 0, "opening Settings writes nothing to /api/v1/settings");
      const initPower = await S(() => ({
        stopWater: document.querySelector("#dStopWaterW")?.checked,
        blockNoScale: document.querySelector("#dBlockNoScale")?.checked,
        blockTare: document.querySelector("#dBlockTare")?.checked,
        scalePower: document.querySelector('#dScalePower button[aria-pressed="true"]')?.dataset.v,
        chargingMode: document.querySelector('#dChargingMode button[aria-pressed="true"]')?.dataset.v,
        nightMode: document.querySelector("#dNightMode")?.checked,
        nightSleep: document.querySelector("#dNightSleep")?.value,
        nightMorning: document.querySelector("#dNightMorning")?.value,
        keepAwake: document.querySelector("#dKeepAwake")?.checked,
        lowBatt: document.querySelector("#dLowBattDim")?.checked,
        battery: document.querySelector("#dChargingState")?.textContent,
      }));
      check(
        initPower.stopWater === true && initPower.blockNoScale === false && initPower.blockTare === false
        && initPower.scalePower === "disconnect" && initPower.chargingMode === "longevity"
        && initPower.nightMode === false && initPower.nightSleep === "22:00" && initPower.nightMorning === "07:00"
        && initPower.keepAwake === true && initPower.lowBatt === true && /52%/.test(initPower.battery || ""),
        "Settings reads Decaid scale and tablet power values accurately",
        JSON.stringify(initPower),
      );
      await page.locator("#dBlockNoScale").evaluate((el) => el.click());
      await page.waitForFunction(() => !document.querySelector("#dBlockNoScale").disabled && document.querySelector("#dBlockNoScale").checked === true);
      check(JSON.stringify(decaidWrites.at(-1)) === JSON.stringify({ blockOnNoScale: true }), "toggling Require a scale writes only blockOnNoScale");
      await page.click('#dScalePower [data-v="displayOff"]');
      await page.waitForFunction(() => document.querySelector('#dScalePower [data-v="displayOff"]').getAttribute("aria-pressed") === "true" && !document.querySelector('#dScalePower [data-v="displayOff"]').disabled);
      check(JSON.stringify(decaidWrites.at(-1)) === JSON.stringify({ scalePowerMode: "displayOff" }), "changing scale power mode writes only scalePowerMode");
      await page.click('#dChargingMode [data-v="balanced"]');
      await page.waitForFunction(() => document.querySelector('#dChargingMode [data-v="balanced"]').getAttribute("aria-pressed") === "true" && !document.querySelector('#dChargingMode [data-v="balanced"]').disabled);
      check(JSON.stringify(decaidWrites.at(-1)) === JSON.stringify({ chargingMode: "balanced" }), "changing smart charging writes only chargingMode");
      await page.fill("#dNightSleep", "23:15");
      await page.locator("#dNightSleep").dispatchEvent("change");
      await page.waitForFunction(() => !document.querySelector("#dNightSleep").disabled && document.querySelector("#dNightSleep").value === "23:15");
      check(JSON.stringify(decaidWrites.at(-1)) === JSON.stringify({ nightModeSleepTime: 1395 }), "changing night start time writes integer minutes since midnight");
      // Failure rollback on POST /api/v1/settings
      const failRoute = (r) => (r.request().method() === "POST" ? r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Settings write failed" }) }) : r.fallback());
      await page.route(/\/api\/v1\/settings$/, failRoute);
      await S(() => { document.querySelector("#toast").textContent = ""; });
      await page.locator("#dBlockTare").evaluate((el) => el.click());
      await page.waitForFunction(() => !document.querySelector("#dBlockTare").disabled && /Couldn't save/.test(document.querySelector("#toast").textContent));
      check(await page.isChecked("#dBlockTare") === false, "failed switch write to /api/v1/settings reverts and shows failure toast");
      await S(() => { document.querySelector("#toast").textContent = ""; });
      await page.click('#dScalePower [data-v="disabled"]');
      await page.waitForFunction(() => !document.querySelector('#dScalePower [data-v="disabled"]').disabled && /Couldn't save/.test(document.querySelector("#toast").textContent));
      check(await page.getAttribute('#dScalePower [data-v="displayOff"]', "aria-pressed") === "true", "failed segmented write to /api/v1/settings reverts");
      await page.unroute(/\/api\/v1\/settings$/, failRoute);
      // Missing keys stay unavailable instead of inventing defaults
      const emptyRoute = (r) => (r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: "{}" }) : r.fallback());
      await page.route(/\/api\/v1\/settings$/, emptyRoute);
      const writesBeforeEmpty = decaidWrites.length;
      await S(() => renderSettings());
      check(decaidWrites.length === writesBeforeEmpty && await page.locator("#dStopWaterW").count() === 0 && await page.isDisabled("#dNightSleep"), "missing /api/v1/settings fields stay unavailable with zero writes");
      await page.unroute(/\/api\/v1\/settings$/, emptyRoute);
      // Restore defaults in mock-decaid
      await fetch(`http://localhost:${MOCK}/api/v1/settings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ blockOnNoScale: false, scalePowerMode: "disconnect", chargingMode: "longevity", nightModeSleepTime: 1320 }) });
      await S(() => renderSettings());
      page.off("request", capDecaid);
    }

    // Skin update check on wake, top-bar 'Update ready - Reload' pill, and manual Settings check.
    {
      const stageUpdate = (b) => fetch(`http://localhost:${MOCK}/dev/skins/stage-update`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
      await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForSelector("#checkUpdateBtn", { timeout: 10000 });
      check(await page.isHidden("#updateChip"), "update pill starts hidden when up to date");
      await S(() => { document.querySelector("#toast").textContent = ""; });
      await page.click("#checkUpdateBtn");
      await page.waitForFunction(() => /up to date/i.test(document.querySelector("#toast").textContent), null, { timeout: 10000 });
      check(await page.isHidden("#updateChip"), "manual check when up to date keeps update pill hidden");

      // Stage a newer version and trigger a sleep -> wake transition; reset cooldown first.
      await stageUpdate({ version: "0.99.0" });
      await S(() => { lastSkinUpdateAt = 0; });
      await page.goto(`http://localhost:${SKIN}/?full#brew`);
      await fetch(`http://localhost:${MOCK}/api/v1/machine/state/sleeping`, { method: "PUT" });
      await page.waitForFunction(() => S.snap?.state?.state === "sleeping", null, { timeout: 5000 });
      await fetch(`http://localhost:${MOCK}/api/v1/machine/state/idle`, { method: "PUT" });
      await page.waitForSelector("#updateChip:not([hidden])", { timeout: 10000 });
      check((await page.textContent("#updateChip")).trim() === "Update ready - Reload", "waking from sleep quietly detects a newer skin and shows 'Update ready - Reload' pill");
      // Pill hides during an active shot and returns when the shot ends.
      await S(() => startOp("espresso"));
      await page.waitForFunction(() => S.snap?.state?.state === "espresso", null, { timeout: 10000 });
      check(await page.isHidden("#updateChip"), "update pill hides while a shot is pouring");
      await S(() => stopMachine());
      await page.waitForSelector("#updateChip:not([hidden])", { timeout: 10000 });
      // Settings reflects the ready update with a Reload button.
      await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForSelector("#reloadUpdateBtn", { timeout: 10000 });
      check(/0\.99\.0/.test(await page.textContent("#updateHint")), "Settings shows the newly installed skin version and Reload button");
      // Pressing Reload really loads the page again, from both places. Decaid's Android WebView
      // hands every load the page starts back to loadUrl(), reload() included, where the same
      // address with a #view only scrolls; so do that here: stop the load, then go to its address.
      {
        const isPage = (u) => u.port === String(SKIN) && u.pathname === "/";
        let handBack = true;
        const likeDecaid = async (route) => {
          if (!handBack || !route.request().isNavigationRequest()) return route.fallback();
          handBack = false;
          const to = route.request().url();
          await route.abort("aborted");
          await page.evaluate((u) => { location.href = u; }, to.split("#")[0] + new URL(page.url()).hash).catch(() => {});
        };
        const press = async (button) => {
          await S(() => { window.beforeReload = true; });
          handBack = true;
          await page.click(button);
          return page.waitForFunction(() => !window.beforeReload && typeof S !== "undefined" && S.shelfLoaded, null, { timeout: 15000 }).then(() => true, () => false);
        };
        await page.route(isPage, likeDecaid);
        check(await press("#reloadUpdateBtn"), "Reload in Settings loads the page again, as Decaid's WebView handles it");
        check(new URL(page.url()).hash === "#settings", "and comes back to Settings", page.url());
        await page.waitForSelector("#checkUpdateBtn", { timeout: 10000 });
        await S(() => { S.updateReady = { status: "update-ready", installedVersion: "0.99.0" }; renderUpdateChip(); });
        check(await press("#updateChip"), "the 'Update ready - Reload' pill loads the page again too");
        await page.unroute(isPage, likeDecaid);
        await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForSelector("#checkUpdateBtn", { timeout: 10000 });
      }
      // Restricted (403) error on manual check shows a clear plain-language explanation.
      await stageUpdate({ reset: true });
      await stageUpdate({ httpStatus: 403, error: "Origin not allowed" });
      await S(() => { S.updateReady = null; S.updateStatus = null; renderUpdateChip(); refreshUpdatesRow(); document.querySelector("#toast").textContent = ""; });
      await page.click("#checkUpdateBtn");
      await page.waitForFunction(() => /blocked the update check/i.test(document.querySelector("#toast").textContent), null, { timeout: 10000 });
      check(true, "403 from Decaid update check explains plainly in Settings");
      await stageUpdate({ reset: true });
      await S(() => { S.updateReady = null; S.updateStatus = null; renderUpdateChip(); });
    }

    // Changing a preference says "Recommendations updated", so every coffee's recipe must be
    // worked out again, not just the one on screen. Decaid's stored recipes are what comes back
    // on the next read, so they have to be cleared too. Rules only: no server here.
    {
      await addByHand("Second Roasters", "Second Entry");
      const doses = () => S(() => Object.fromEntries(S.shelf.map((b) => [b.info.name.value, b.recipe?.doseG ?? null])));
      const before = await doses();
      await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForSelector("#pDose", { timeout: 10000 });
      await page.fill("#pDose", "15"); await page.locator("#pDose").press("Tab");
      await page.waitForFunction(() => S.prefs?.basketDoseG === 15 && !S.recommending && /Saved/.test(document.querySelector("#toast").textContent), null, { timeout: 15000 });
      const toastText = await page.textContent("#toast");
      await page.reload(); await page.waitForFunction(() => S.shelfLoaded && S.current, null, { timeout: 15000 });
      const other = "Hand Entry"; // the coffee that wasn't on screen
      await page.evaluate((n) => selectBean(S.shelf.find((b) => b.info.name.value === n).key), other);
      await page.waitForFunction((n) => S.current?.info.name.value === n && S.current.recipe && !S.recommending, other, { timeout: 15000 });
      const after = await doses();
      check(before[other] !== 15 && after[other] === 15, `a coffee that wasn't on screen when a preference changed gets its recipe worked out again (${other}: ${before[other]} → ${after[other]})`, JSON.stringify({ before, after }));
      check(/Saved/.test(toastText) && !/Recommendations updated/.test(toastText), "and the toast doesn't claim every recommendation is already updated", toastText);
      await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForSelector("#pDose", { timeout: 10000 });
      await page.fill("#pDose", "18"); await page.locator("#pDose").press("Tab");
      await page.waitForFunction(() => S.prefs?.basketDoseG === 18 && !S.recommending, null, { timeout: 15000 });
    }

    // A write that fails must say so, and a switch or toggle must go back to what Decaid holds.
    // Writes (anything but a GET) to the matching address are dropped, as if Decaid had gone.
    {
      const toastNow = () => page.textContent("#toast");
      const sayCant = (what) => page.waitForFunction((w) => new RegExp(`Couldn't ${w}`).test(document.querySelector("#toast").textContent), what, { timeout: 5000 }).then(() => true, () => false);
      const drop = async (re) => { const h = (r) => (r.request().method() === "GET" ? r.fallback() : r.abort()); await page.route(re, h); return () => page.unroute(re, h); };
      const resetToast = () => S(() => { document.querySelector("#toast").textContent = ""; });
      await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForSelector("#sUsb", { timeout: 10000 });
      await page.waitForSelector('[id^="en-"]', { timeout: 10000 });
      // A switch.
      for (const [id, url, label] of [["sUsb", /\/machine\/settings$/, "USB charging"], ["sPresence", /\/presence\/settings$/, "sleep when idle"], ['[id^="en-"]', /\/presence\/schedules\//, "wake schedule"]]) {
        const sel = id.startsWith("[") ? id : `#${id}`;
        const was = await page.isChecked(sel);
        await resetToast();
        const undrop = await drop(url);
        await page.locator(sel).evaluate((el) => el.click());
        const said = await sayCant("");
        await page.waitForTimeout(100);
        check(said && /Couldn't/.test(await toastNow()), `a failed write for the ${label} switch says so`, await toastNow());
        check(await page.isChecked(sel) === was, `and the ${label} switch goes back to what Decaid holds`);
        await undrop();
      }
      // A day toggle on the wake schedule.
      {
        const day = '[data-day]:nth-of-type(2)';
        const was = await page.getAttribute(day, "aria-pressed");
        await resetToast();
        const undrop = await drop(/\/presence\/schedules\//);
        await page.click(day);
        await sayCant("");
        await page.waitForFunction((w) => document.querySelector('[data-day]:nth-of-type(2)').getAttribute("aria-pressed") === w, was, { timeout: 5000 }).catch(() => {});
        check(/Couldn't/.test(await toastNow()) && await page.getAttribute(day, "aria-pressed") === was, "a failed wake-day toggle says so and shows what Decaid holds", await toastNow());
        await undrop();
      }
      // Add and Remove a wake time.
      {
        const count = () => page.locator(".sched").count();
        const n = await count();
        await resetToast();
        let undrop = await drop(/\/presence\/schedules/);
        await page.click("#addWake");
        check(await sayCant("") && await count() === n, "a failed Add wake time says so and adds nothing");
        await resetToast();
        await page.click("[data-del]");
        check(await sayCant("") && await count() === n, "a failed Remove says so and removes nothing");
        await undrop();
      }
      // Backflush "Done today" writes to Decaid's store.
      {
        await resetToast();
        const undrop = await drop(/\/store\/crema\//);
        await page.click("#doneBackflush");
        check(await sayCant("") && !/Backflush recorded/.test(await toastNow()), "a failed Done for the backflush says so, not \"Backflush recorded\"", await toastNow());
        // A favourite goes to the store too.
        await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.waitForSelector("#addFav", { timeout: 10000 });
        await page.waitForFunction(() => S.next, null, { timeout: 10000 });
        await resetToast();
        const favouritesBefore = await S(() => JSON.stringify(S.favourites));
        await page.click('#addFav');
        check(await sayCant("") && !/Saved "/.test(await toastNow()) && await S(() => JSON.stringify(S.favourites)) === favouritesBefore, "a failed favourite save says so and keeps the stored favourites", await toastNow());
        await undrop();
      }
      // Freeze / Thaw on the shelf.
      {
        // The card's other actions sit behind its More button.
        const more = async (act) => { await page.click("[data-more]"); await page.click(`[data-act="${act}"]`); };
        await page.goto(`http://localhost:${SKIN}/?full#shelf`); await page.waitForSelector("[data-more]", { timeout: 10000 });
        await page.click("[data-more]");
        const label = await page.textContent('[data-act="freeze"]');
        await page.click("#sheetClose");
        await resetToast();
        const undrop = await drop(/\/bean-batches\//);
        await more("freeze");
        await page.click("[data-more]");
        check(await sayCant("") && await page.textContent('[data-act="freeze"]') === label, "a failed Freeze says so and the bag stays as it was", await toastNow());
        await page.click("#sheetClose");
        await resetToast();
        await more("finish"); await page.click("#confirmFinish");
        check(await sayCant("") && await S(() => S.shelf.length > 0), "a failed Mark finished says so and the bag stays on the shelf", await toastNow());
        await undrop();
        await S(() => closeSheet());
      }
      // Anything else that rejects with nobody listening still shows up.
      await resetToast();
      await S(() => { Promise.reject(new Error("boom")); });
      check(await sayCant("do that: boom"), "an unhandled failure shows \"Couldn't do that\" instead of nothing", await toastNow());
      // ---- feedback layer: stack, plain errors, pending taps, Undo ----
      {
        const items = () => S(() => [...document.querySelectorAll("#toast .toast-item")].map((x) => x._msg));
        await resetToast();
        await S(() => { for (const m of ["stack one", "stack two", "stack three", "stack four", "stack four"]) toast(m); });
        const stacked = await items();
        check(stacked.length === 3 && stacked[0] === "stack two" && stacked[2] === "stack four", "three toasts stack, newest last, and an identical one isn't repeated", JSON.stringify(stacked));
        check(await page.waitForFunction(() => document.querySelector("#toast").hidden && !document.querySelector("#toast").children.length, null, { timeout: 6000 }).then(() => true, () => false), "and they time out on their own");

        await resetToast();
        await S(() => { Promise.reject(new Error("PUT http://localhost:8080/api/v1/workflow failed with status 500 (claude-cli)")); });
        await page.waitForFunction(() => /Couldn't do that/.test(document.querySelector("#toast").textContent), null, { timeout: 5000 }).catch(() => {});
        const plain = await toastNow();
        check(/Decaid couldn't do that\. Try again\./.test(plain) && !/500|http|PUT|claude-cli|workflow/.test(plain), "an error with a status code, address and provider id reaches the screen as a plain sentence", plain);

        // A slow write tapped twice sends one request and shows it is working; Undo restores Decaid's data.
        await page.goto(`http://localhost:${SKIN}/?full#shelf`); await page.waitForSelector("[data-more]", { timeout: 10000 });
        const bag0 = await S(() => ({ key: S.shelf[0].key, id: S.shelf[0].id, batch: S.shelf[0].batch }));
        const batchOf = () => fetch(`http://localhost:${MOCK}/api/v1/bean-batches/${bag0.batch}`).then((r) => r.json());
        const originalBatch = await batchOf();
        const freezeDateBefore = "2026-01-15T08:00:00.000Z";
        await fetch(`http://localhost:${MOCK}/api/v1/bean-batches/${bag0.batch}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ frozen: true, freezeDate: freezeDateBefore }) });
        await S(async () => { await refreshShelf(); renderShelf(); });
        const frozenBefore = !!(await batchOf()).frozen;
        let puts = 0;
        const slowPut = async (route) => { if (route.request().method() === "PUT") { puts++; await new Promise((r) => setTimeout(r, 1200)); } await route.continue(); };
        await page.route(/\/bean-batches\//, slowPut);
        await page.click(`[data-more="${bag0.key}"]`);
        const freeze = page.locator('[data-act="freeze"]');
        await resetToast();
        await freeze.click(); await freeze.click({ force: true });
        await page.waitForTimeout(600);
        await S(() => patchHtml(document.querySelector("#sheet"), document.querySelector("#sheet").innerHTML));
        check(await freeze.getAttribute("aria-busy") === "true" && /pending/.test(await freeze.getAttribute("class")), "a slow Freeze shows a pending state after 300 ms");
        await page.waitForFunction(() => /Marked as frozen|Thawed/.test(document.querySelector("#toast").textContent), null, { timeout: 8000 });
        const done = page.locator(`[data-more="${bag0.key}"]`);
        check(puts === 1 && (await batchOf()).frozen === !frozenBefore, "tapped twice, it sent exactly one request", `${puts} requests`);
        check(await done.getAttribute("aria-busy") === null && !/pending/.test(await done.getAttribute("class")), "and the pending state clears afterwards");
        await page.unroute(/\/bean-batches\//, slowPut);
        await S(async () => {
          for (let i = 0; i < 4; i++) await selectBean(S.shelf[(i + 1) % S.shelf.length].key);
        });
        check(await page.locator("#toast .toast-act").count() === 1 && !/Now brewing/.test(await toastNow()), "cycling bags leaves the real Freeze Undo available");
        await page.click("#toast .toast-act");
        await page.waitForTimeout(500);
        check((await batchOf()).freezeDate === freezeDateBefore && (await batchOf()).frozen === frozenBefore && await page.evaluate((k) => S.shelf.find((b) => b.key === k).frozen, bag0.key) === frozenBefore, "Undo on Freeze puts the bag back as Decaid held it");
        await fetch(`http://localhost:${MOCK}/api/v1/bean-batches/${bag0.batch}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ frozen: originalBatch.frozen, freezeDate: originalBatch.freezeDate ?? null }) });
        await S(async () => { await refreshShelf(); renderShelf(); });

        // Finished, then Undo.
        await resetToast();
        await page.click(`[data-more="${bag0.key}"]`); await page.click('[data-act="finish"]'); await page.click("#confirmFinish");
        await page.waitForFunction((k) => !S.shelf.some((b) => b.key === k), bag0.key, { timeout: 8000 });
        const gone = (await batchOf()).archived === true;
        await page.click("#toast .toast-act");
        await page.waitForFunction((k) => S.shelf.some((b) => b.key === k), bag0.key, { timeout: 8000 }).catch(() => {});
        const bean = await (await fetch(`http://localhost:${MOCK}/api/v1/beans/${bag0.id}`)).json();
        check(gone && (await batchOf()).archived === false && bean.archived === false && await page.evaluate((k) => S.shelf.some((b) => b.key === k), bag0.key), "Undo on Finished brings the bag back on the shelf and in Decaid");

        // Clearing a favourite, then Undo.
        await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.waitForSelector("#addFav", { timeout: 10000 });
        await page.waitForFunction(() => S.next, null, { timeout: 10000 });
        await page.click("#addFav");
        await page.waitForFunction(() => S.favourites.some(Boolean) && !FAV_UI.saving, null, { timeout: 8000 });
        const slot = await S(() => S.favourites.findIndex(Boolean));
        const stored = async () => (await (await fetch(`http://localhost:${MOCK}/api/v1/store/crema/favourites`)).json());
        const favName = (await stored())[slot].name;
        await resetToast();
        await page.evaluate((i) => editFav(i), slot);
        await page.click("#favClear");
        await page.waitForFunction((i) => !S.favourites[i], slot, { timeout: 8000 });
        const cleared = !(await stored())[slot];
        await page.click("#toast .toast-act");
        await page.waitForFunction((i) => !!S.favourites[i], slot, { timeout: 8000 }).catch(() => {});
        check(cleared && (await stored())[slot]?.name === favName, "Undo on clearing a favourite writes it back to its slot in Decaid's store");

        // Removing a reference shot, then Undo.
        await resetToast();
        await S(() => setReference(S.current, "ref-shot-x"));
        const refOf = () => S(async () => (await S.api.shelf()).find((b) => b.id === S.current.id).bestShotId);
        await S(() => setReference(S.current, null));
        const removed = await refOf() === null;
        await page.click("#toast .toast-act");
        await page.waitForTimeout(600);
        check(removed && await refOf() === "ref-shot-x", "Undo on removing a reference shot restores it in Crema's record");
      }
    }

    // Slow or stuck requests mustn't hold up the machine. Boot subscribes to the
    // machine streams before it loads the shelf (which can mean an AI recipe), and every
    // request has a time limit.
    {
      const slow = await browser.newPage({ viewport: { width: 1340, height: 800 } });
      slow.on("pageerror", (e) => errs.push(`slow: ${e.message}`));
      let held = true;
      await slow.route(/\/api\/v1\/beans/, async (route) => { const t = Date.now(); while (held && Date.now() - t < 6000) await new Promise((r) => setTimeout(r, 100)); route.continue().catch(() => {}); });
      const t0 = Date.now();
      await slow.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}#brew`);
      await slow.waitForFunction(() => S.snap && !document.querySelector("#stopBtn").disabled, null, { timeout: 5000 }).catch(() => {});
      const ready = (Date.now() - t0) / 1000;
      const loading = await slow.textContent("#nextShot");
      check(ready < 4 && /Loading your coffees/.test(loading), `readings and Stop arrive while the shelf is still loading (${ready.toFixed(1)} s; "${loading.trim()}")`);
      held = false; // Decaid answers now
      await slow.waitForFunction(() => S.shelfLoaded && S.current, null, { timeout: 15000 }).catch(() => {});
      check(await slow.evaluate(() => !!S.current && !S.shelfError), "the shelf fills in once Decaid answers");
      await slow.close();

      const stuck = await browser.newPage({ viewport: { width: 1340, height: 800 } });
      stuck.on("pageerror", (e) => errs.push(`stuck: ${e.message}`));
      let release = null;
      await stuck.route(/\/api\/v1\/beans/, (route) => { if (release === null) return; route.continue().catch(() => {}); }); // never answers
      // A fake clock that otherwise runs in real time, so the 15 s limit can be skipped to.
      await stuck.clock.install();
      await stuck.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}#brew`);
      await stuck.waitForFunction(() => /Loading your coffees/.test(document.querySelector("#nextShot").textContent), null, { timeout: 5000 }).catch(() => {});
      await stuck.clock.fastForward(16000);
      await stuck.waitForFunction(() => /Couldn't load your coffees/.test(document.querySelector("#nextShot").textContent), null, { timeout: 25000 }).catch(() => {});
      const failed = await stuck.evaluate(() => ({ err: S.shelfError, text: document.querySelector("#nextShot").textContent, stop: !document.querySelector("#stopBtn").disabled }));
      check(/no answer within 15 s/.test(failed.err || "") && /Couldn't load your coffees/.test(failed.text) && failed.stop, "a request that never answers gives up after 15 s and says so; Stop still works", JSON.stringify(failed));
      release = true; // Decaid answers again
      await stuck.click("#retryShelf");
      await stuck.waitForFunction(() => S.current && !S.shelfError, null, { timeout: 15000 }).catch(() => {});
      check(await stuck.evaluate(() => !!S.current), "Try again loads the shelf");
      await stuck.close();
    }
    const tablet = await browser.newPage({ viewport: { width: 1340, height: 800 } });
    tablet.on("pageerror", (e) => errs.push(`tablet: ${e.message}`));
    await tablet.addInitScript(() => { window.__exits = 0; window.decentApp = { exitToDashboard() { window.__exits++; } }; });
    await tablet.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}#settings`);
    await tablet.waitForSelector("#exitDash", { timeout: 15000 });
    await tablet.evaluate(() => S.api.machine.setState("steam"));
    await tablet.waitForFunction(() => S.snap?.state?.state === "steam", null, { timeout: 5000 });
    check(await tablet.isDisabled("#exitDash"), "Open Decaid is disabled while the machine steams");
    await tablet.evaluate(() => exitToDashboard());
    check(await tablet.evaluate(() => window.__exits) === 0 && /Stop the machine/.test(await tablet.textContent("#toast")), "and refuses to leave if called anyway");
    await tablet.evaluate(() => S.api.machine.setState("idle"));
    await tablet.waitForFunction(() => !document.querySelector("#exitDash").disabled, null, { timeout: 5000 });
    await tablet.click("#exitDash");
    check(await tablet.evaluate(() => window.__exits) === 1, "inside Decaid, Open Decaid calls decentApp.exitToDashboard() once the machine is idle");
    await tablet.close();
    // Machine link from Decaid's ws/v1/devices: Decaid stays up while the DE1 drops off.
    // Its machine sockets go quiet but stay open, so only the device list tells.
    const dev = (what, b) => fetch(`http://localhost:${MOCK}/dev/${what}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b ?? {}) });
    await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.waitForFunction(() => S.link.connected === true && S.snap, null, { timeout: 15000 });
    check(true, "the device list says the machine is connected");
    await S(() => { window.__sent = []; const set = S.api.machine.setState; S.api.machine.setState = (st) => { window.__sent.push(st); return set(st); }; });
    // A drop that recovers within about a second shows no banner (controls are disabled at once);
    // one that lasts shows it after 1.5 s.
    await dev("machine/disconnect");
    await page.waitForFunction(() => S.link.connected === false, null, { timeout: 5000 });
    check(await S(() => document.querySelector('[data-run="espresso"]').disabled), "a dropped machine disables start at once, before any banner");
    await page.waitForTimeout(900);
    check(!/isn't connected/.test(await page.textContent("#alerts")), "a 1 s drop shows no banner yet");
    await dev("machine/connect");
    await page.waitForFunction(() => S.link.connected === true, null, { timeout: 5000 });
    await page.waitForTimeout(1200);
    check(!/isn't connected/.test(await page.textContent("#alerts")), "and none appears after a drop that recovered");
    await dev("machine/disconnect");
    await page.waitForFunction(() => S.link.connected === false, null, { timeout: 5000 });
    await page.waitForFunction(() => /isn't connected/.test(document.querySelector("#alerts").textContent), null, { timeout: 4000 });
    check(true, "a drop that lasts shows the banner");
    const down = await S(() => ({
      banner: document.querySelector("#alerts").textContent,
      status: document.querySelector("#status").textContent,
      start: document.querySelector('[data-run="espresso"]').disabled,
      stop: document.querySelector("#stopBtn").disabled,
      pressure: [...document.querySelectorAll("#readouts .readout")].find((r) => /Pressure/.test(r.textContent))?.querySelector(".v").textContent,
    }));
    check(/machine isn't connected/.test(down.banner) && /Machine disconnected/.test(down.status), "a dropped machine is shown as disconnected", `${down.banner} / ${down.status}`);
    check(down.start && !down.stop, "start buttons are disabled, Stop isn't", JSON.stringify(down));
    check(/^–/.test(down.pressure || ""), `no stale readings (${down.pressure})`);
    await S(() => startOp("espresso"));
    check(await S(() => window.__sent.length === 0), "no start command is sent while it's disconnected");
    await dev("machine/connect");
    await page.waitForFunction(() => S.link.connected === true, null, { timeout: 5000 });
    await page.waitForTimeout(400);
    const up = await S(() => ({ toast: document.querySelector("#toast").textContent, start: document.querySelector('[data-run="espresso"]').disabled, banner: document.querySelector("#alerts").textContent }));
    check(/connected again/.test(up.toast) && !up.start && !/isn't connected/.test(up.banner), "it recovers when the machine is back", JSON.stringify(up));
    await dev("connection-error", { kind: "profileUploadFailed", severity: "warning", message: "Profile upload failed" });
    await page.waitForFunction(() => S.link.error?.kind === "profileUploadFailed", null, { timeout: 5000 });
    check(/hasn't reached the machine/.test(await page.textContent("#alerts")), "a recipe Decaid is still retrying is shown");
    await dev("connection-error", {});
    await page.waitForFunction(() => !S.link.error, null, { timeout: 5000 });
    check(!/hasn't reached/.test(await page.textContent("#alerts")), "and cleared when Decaid says so");

    // Sockets: one per stream, recovered when they go quiet, and no stale readings when
    // Decaid goes away.
    {
      const sockets = async (port = MOCK) => (await fetch(`http://localhost:${port}/dev/sockets`)).json();
      // Its own page with a fake clock (running in real time), so the 15 s quiet limit can
      // be skipped to. The main page steps away so its sockets aren't frozen or counted.
      await page.goto("about:blank");
      const quiet = await browser.newPage({ viewport: { width: 1340, height: 800 } });
      quiet.on("pageerror", (e) => errs.push(`quiet: ${e.message}`));
      await quiet.clock.install();
      await quiet.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}#brew`);
      await quiet.waitForFunction(() => S.snap && S.link.connected, null, { timeout: 15000 });
      await quiet.waitForTimeout(1000);
      const before = (await sockets())["/ws/v1/machine/snapshot"];
      // Older Decaid kept the machine socket open but quiet after a machine swap.
      await dev("machine/freeze-sockets");
      const frozenAt = await quiet.evaluate(() => S.snap.timestamp);
      await quiet.waitForTimeout(2000);
      check(await quiet.evaluate(() => S.snap.timestamp) === frozenAt, "a frozen machine socket stops sending (simulated)");
      await quiet.clock.fastForward(16000);
      const back = await quiet.waitForFunction((t) => S.snap?.timestamp !== t, frozenAt, { timeout: 35000 }).then(() => true, () => false);
      check(back, "a quiet machine socket is reopened and readings resume");
      await quiet.waitForTimeout(1000);
      const after = (await sockets())["/ws/v1/machine/snapshot"];
      check(after === before, `reopening doesn't leave extra sockets open (${before} before, ${after} after)`);
      await quiet.close();

      // Decaid goes away entirely, then comes back.
      const PORT2 = base + 7;
      let mock2 = await start("npx", ["tsx", "dev/mock-decaid.ts"], { PORT: String(PORT2) }, "mock-decaid on");
      const gone = await browser.newPage({ viewport: { width: 1340, height: 800 } });
      gone.on("pageerror", (e) => errs.push(`gone: ${e.message}`));
      await gone.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${PORT2}#brew`);
      await gone.waitForFunction(() => S.snap && S.link.connected, null, { timeout: 15000 });
      stop(mock2);
      await gone.waitForFunction(() => !S.snap, null, { timeout: 10000 }).catch(() => {});
      await gone.waitForFunction(() => /Can't reach the machine/.test(document.querySelector("#alerts").textContent), null, { timeout: 5000 });
      const lost = await gone.evaluate(() => ({ snap: !!S.snap, banner: document.querySelector("#alerts").textContent, status: document.querySelector("#status").textContent }));
      check(!lost.snap && /Can't reach the machine/.test(lost.banner) && /offline/i.test(lost.status), "when Decaid goes away, readings are dropped and the screen says so", JSON.stringify(lost));
      mock2 = await start("npx", ["tsx", "dev/mock-decaid.ts"], { PORT: String(PORT2) }, "mock-decaid on");
      const recovered = await gone.waitForFunction(() => S.snap && S.link.connected, null, { timeout: 30000 }).then(() => true, () => false);
      check(recovered && !/Can't reach/.test(await gone.textContent("#alerts")), "when Decaid is back, it reconnects by itself");
      await gone.waitForTimeout(1000);
      const counts = await sockets(PORT2);
      check(counts["/ws/v1/machine/snapshot"] === 1 && counts["/ws/v1/devices"] === 1, `one socket per stream after reconnecting (${JSON.stringify(counts)})`);
      await gone.close();
      stop(mock2);
    }

    // Shot history. Decaid gives at most 100 shots a page (and echoes the limit asked
    // for), so counts and the reference shot must page and fetch by id.
    {
      await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.reload();
      await page.waitForFunction(() => S.current && S.shelfLoaded && S.link.connected, null, { timeout: 15000 });
      const batchId = await S(() => S.current.batch);
      const before = await S(async () => (await S.api.shelf()).find((b) => b.id === S.current.id).shots);
      await dev("shots/seed", { count: 130, batchId, dose: 18 });
      const after = await S(async () => (await S.api.shelf()).find((b) => b.id === S.current.id));
      check(after.shots === before + 130, `all of a bag's shots are counted past 100 (${before} + 130 → ${after.shots})`);
      const total = (await (await fetch(`http://localhost:${MOCK}/api/v1/shots?limit=1`)).json()).total;
      const since = await S(async () => (await S.api.maintenance.get()).shotsSinceBackflush);
      check(since === total && total > 100, `shots since the last backflush are counted past 100 (${since} of ${total})`);

      // A reference shot older than any page that's loaded.
      const oldest = await S(async () => { const p = await S.api.shotPage(0, 1); const last = await S.api.shotPage(p.total - 1, 1); return last.items[0].id; });
      await page.evaluate((id) => S.api.pinBest(S.current.id, id), oldest);
      await page.reload(); await page.waitForFunction(() => S.current && S.shelfLoaded, null, { timeout: 15000 }); await page.waitForTimeout(800);
      const ref = await page.evaluate(async (id) => ({ best: S.current.bestShotId, want: id, ghost: S.ghost?.length ?? null, fetched: (await S.api.shot(id).catch((e) => ({ err: e.message })))?.points?.length }), oldest);
      check(ref.best === oldest && ref.ghost > 0, "a reference shot older than the loaded history still shows on the chart", JSON.stringify(ref));

      // The history page loads 20 at a time.
      await page.goto(`http://localhost:${SKIN}/?full#shots`); await page.waitForSelector("#moreShots", { timeout: 15000 }).catch(() => {});
      const first = await S(() => ({ n: S.shots.length, more: document.querySelector("#moreShots")?.textContent }));
      await page.click("#moreShots").catch(() => {}); await page.waitForFunction(() => S.shots.length > 20, null, { timeout: 15000 }).catch(() => {});
      check(first.n === 20 && /Show more/.test(first.more || "") && await S(() => S.shots.length) === 40, `history loads 20 at a time with Show more (${first.n}, "${first.more}")`);

      // Failures aren't zero: history and a bag's count say so instead.
      await page.route(/\/api\/v1\/shots\?/, (r) => r.abort());
      await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.goto(`http://localhost:${SKIN}/?full#shots`);
      await page.waitForSelector("#retryShots", { timeout: 15000 }).catch(() => {});
      check(/Couldn't load your shots/.test(await page.textContent("#shotList")), "a failed history load says so, not \"No shots yet\"");
      const unknown = await S(async () => { const b = (await S.api.shelf()).find((x) => x.id === S.current.id); return { remaining: b.remaining, shots: b.shots }; });
      check(unknown.remaining === null && unknown.shots === null, `if a bag's shots can't be read, how much is left is unknown, not full (${JSON.stringify(unknown)})`);
      await page.unroute(/\/api\/v1\/shots\?/);
      await page.click("#retryShots").catch(() => {});
      await page.waitForFunction(() => !document.querySelector("#retryShots") && document.querySelectorAll(".shot-row").length > 0, null, { timeout: 15000 }).catch(() => {});
      check(await S(() => document.querySelectorAll(".shot-row").length) === 20, "Try again loads the history");

      // After a shot, the rating goes to that shot, even if Decaid is slow to save it.
      await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.waitForTimeout(800);
      const prevLatest = (await (await fetch(`http://localhost:${MOCK}/api/v1/shots/latest`)).json()).id;
      let stale = 0;
      await page.route(/\/api\/v1\/shots\/latest/, async (r) => {
        // The simulator saves the shot 4 s after it ends: count the reads that come too early.
        const real = await (await fetch(`http://localhost:${MOCK}/api/v1/shots/latest`)).json();
        if (real.id === prevLatest) stale++;
        return r.fulfill({ json: real });
      });
      await S(() => startOp("espresso"));
      await page.waitForFunction(() => S.snap?.state?.state === "espresso", null, { timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(1500);
      await S(() => stopMachine());
      await page.waitForSelector("#afterShot:not([hidden])", { timeout: 20000 }).catch(() => {});
      await page.waitForFunction((p) => S.lastShotId && S.lastShotId !== p, prevLatest, { timeout: 10000 }).catch(() => {});
      const newest = (await (await fetch(`http://localhost:${MOCK}/api/v1/shots/latest`)).json()).id;
      check(stale > 2 && await S(() => S.lastShotId) === newest && newest !== prevLatest, `the after-shot panel waits for Decaid to save the shot and rates that one (${stale} stale reads)`);
      await page.unroute(/\/api\/v1\/shots\/latest/);
      // Never saved: the panel says the rating can't be attached yet.
      await page.route(/\/api\/v1\/shots\/latest/, (r) => r.fulfill({ json: { id: "never-the-new-one", timestamp: new Date(0).toISOString() } }));
      await S(() => startOp("espresso"));
      await page.waitForFunction(() => S.snap?.state?.state === "espresso", null, { timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(1500);
      await S(() => stopMachine());
      await page.waitForFunction(() => /hasn't saved this shot yet/.test(document.querySelector("#afterShot").textContent), null, { timeout: 20000 }).catch(() => {});
      check(/hasn't saved this shot yet/.test(await page.textContent("#afterShot")), "if Decaid hasn't saved the shot, the panel says the rating can't be attached yet");
      await page.unroute(/\/api\/v1\/shots\/latest/);
    }

    // A shot that ends while the machine socket is down. The tablet's link drops mid-pour, the
    // machine finishes the shot, and the link comes back. The app has to know the shot ended:
    // show the after-shot panel, send the recipe it was holding, and write nothing to the
    // workflow's profile while the shot may still be running.
    {
      await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.reload();
      await page.waitForFunction(() => S.next && S.link.connected && S.snap && S.shelfLoaded, null, { timeout: 15000 });
      await page.waitForTimeout(500);
      const profileWrites = [];
      const watch = (r) => { if (["PUT", "POST"].includes(r.method()) && /\/api\/v1\/workflow$/.test(r.url())) profileWrites.push(r.postDataJSON()); };
      const prevLatest = (await (await fetch(`http://localhost:${MOCK}/api/v1/shots/latest`)).json()).id;
      await S(() => loadOntoMachine(true));
      await S(() => startOp("espresso"));
      await page.waitForFunction(() => S.snap?.state?.state === "espresso", null, { timeout: 10000 });
      await page.waitForTimeout(2500);
      // An edit made mid-shot is held until the shot ends.
      await S(() => (document.querySelector('[data-value="dose"]').click(), document.querySelector('#valuePlus').click(), document.querySelector('#valueSet').click()));
      const newDose = await S(() => S.next.doseG);
      check(await S(() => loadOntoMachine(true)) === "held" && await S(() => S.heldLoad), "a recipe loaded during a shot is held");
      page.on("request", watch);
      await dev("sockets/drop", { refuse: true });
      await page.waitForFunction(() => !S.snap, null, { timeout: 10000 });
      check(await S(() => shotRunning()), "with the socket down mid-pour, the shot still counts as running");
      await S(() => loadOntoMachine(true));
      await fetch(`http://localhost:${MOCK}/api/v1/machine/state/idle`, { method: "PUT" }); // the shot ends while the app is away
      await page.waitForTimeout(1500);
      check(profileWrites.length === 0, "nothing is written to the workflow while the socket is down", JSON.stringify(profileWrites).slice(0, 200));
      await dev("sockets/drop", { refuse: false, drop: false });
      await page.waitForFunction(() => S.snap && S.snap.state.state !== "espresso", null, { timeout: 30000 });
      await page.waitForSelector("#afterShot:not([hidden])", { timeout: 20000 }).catch(() => {});
      check(await page.isVisible("#afterShot"), "after the reconnect, the after-shot panel appears");
      const newest = (await (await fetch(`http://localhost:${MOCK}/api/v1/shots/latest`)).json()).id;
      check(newest !== prevLatest && await S(() => S.lastShotId) === newest, "and it is for the shot that ended while the socket was down");
      await page.waitForFunction(() => !S.heldLoad && S.loaded, null, { timeout: 10000 }).catch(() => {});
      const wf = await (await fetch(`http://localhost:${MOCK}/api/v1/workflow`)).json();
      check(await S(() => !S.heldLoad) && wf.context?.targetDoseWeight === newDose, `the held recipe is sent once the shot is known to be over (dose ${wf.context?.targetDoseWeight}, wanted ${newDose})`);
      page.off("request", watch);
    }

    // Profiles: the library is what's installed in Decaid; Crema's guide only adds notes.
    {
      const profilesUrl = /\/api\/v1\/profiles\?visibility=visible/;
      const all = await (await fetch(`http://localhost:${MOCK}/api/v1/profiles?visibility=visible`)).json();
      const installed = all.filter((p) => p.profile.beverage_type !== "cleaning"); // cleaning profiles aren't for brewing
      check(installed.length === all.length - 1, "the simulator has one cleaning profile, which the library leaves out");
      await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.goto(`http://localhost:${SKIN}/?full#profiles`);
      await page.waitForFunction(() => /on this machine/.test(document.querySelector("#catCount")?.textContent || ""), null, { timeout: 15000 }).catch(() => {});
      const lib = await S(() => ({ count: document.querySelector("#catCount").textContent, unknown: [...document.querySelectorAll(".cat-card")].filter((c) => /Not in Crema's guide/.test(c.textContent)).length, size: S.library?.length }));
      check(lib.size === installed.length && new RegExp(`of ${installed.length} on this machine`).test(lib.count) && lib.unknown > 0, `the library lists every installed brewing profile, including ones Crema's guide doesn't know (${JSON.stringify(lib)})`);
      // One the guide doesn't know can be chosen and loaded.
      const pick = await S(() => S.library.find((p) => !p.guide));
      await page.click(`.cat-card[data-p="${pick.id}"]`); await page.click("#useProfile");
      await page.waitForFunction((t) => S.next?.profileTitle === t, pick.title, { timeout: 5000 }).catch(() => {});
      await S(() => loadOntoMachine(true));
      const loaded = await wfGet();
      check(await page.evaluate((id) => S.next.profileId === id, pick.id) && loaded.profile.title === pick.title, `an installed profile outside the guide can be chosen and loaded (${pick.title})`);
      // Two installed profiles with one title: the id decides which is loaded.
      const twin = installed.find((x) => x.profile.title === pick.title);
      await page.route(profilesUrl, (r) => r.fulfill({ json: [{ id: "profile:twin", profile: { ...twin.profile, notes: "the other one" } }, ...installed] }));
      await page.evaluate((id) => { S.next.profileId = id; S.loaded = false; }, twin.id);
      await S(() => loadOntoMachine(true));
      check((await wfGet()).profile.notes !== "the other one", "with two installed profiles of one title, the recipe's profile id picks the right one");
      await page.unroute(profilesUrl);
      // Nothing installed is in the guide: no recommendation, and nothing uninstalled offers Use.
      const outside = installed.filter((x) => !/^(Adaptive|Blooming|A-Flow|D-Flow|Gagn|Extractamundo|Turbo|Rao|Londonium|Damian|80's|Default|Gentle|Flow profile|Best practice|Easy blooming|Espresso Forge|Classic Italian|Trendy|I got your back|Cremina|Traditional lever|Baseline)/.test(x.profile.title));
      await page.route(profilesUrl, (r) => r.fulfill({ json: outside.length ? outside : [{ id: "profile:solo", profile: { title: "Nobody's Profile", author: "Test", beverage_type: "espresso", steps: [{ temperature: 90 }], target_weight: 38 } }] }));
      const none = await S(async () => { S.library = null; S.current.recipe = null; const out = await S.api.recommend(S.current.id, { rulesOnly: true }); S.current.recipe = out.recipe; S.current.recipeSource = out.source; setNextFromRecipe(S.current); renderNextShot(); return { recipe: out.recipe, source: out.source, brew: document.querySelector("#nextShot").textContent }; });
      check(none.recipe === null && none.source === "none" && /no recommendation/.test(none.brew), `with no installed match there's no recommendation, and Brew says so (${none.source})`);
      await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.goto(`http://localhost:${SKIN}/?full#profiles`);
      await page.waitForFunction(() => /no recommendation/.test(document.querySelector("#recommended")?.textContent || ""), null, { timeout: 15000 }).catch(() => {});
      const rec = await S(() => ({ text: document.querySelector("#recommended").textContent, use: document.querySelectorAll("#recommended [data-use]").length }));
      check(/no recommendation/.test(rec.text) && rec.use === 0 && /Not on this machine/.test(rec.text), "Profiles says there's no recommendation, and uninstalled candidates can't be used");
      await page.unroute(profilesUrl);
      await S(async () => { S.library = null; S.current.recipe = null; await selectBean(S.current.id, { quiet: true }); });
    }

    // Bags: each is one of Decaid's batches with its own roast date, frozen state and
    // weight; the coffee's recipe and reference shot are shared.
    {
      const batchOf = async (id) => (await fetch(`http://localhost:${MOCK}/api/v1/bean-batches/${id}`)).json();
      await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.reload();
      await page.waitForFunction(() => S.current?.recipe && S.shelfLoaded, null, { timeout: 15000 });
      const coffeeId = await S(() => S.current.id), bag1 = await S(() => S.current.key);
      await S(() => loadOntoMachine(true));
      const pinnedShot = (await (await fetch(`http://localhost:${MOCK}/api/v1/shots?limit=1`)).json()).items[0].id;
      await page.evaluate(async (id) => { await S.api.pinBest(S.current.id, id); }, pinnedShot);
      await page.setViewportSize({ width: 390, height: 844 });
      // Keep a second device open before the addition: a reload mustn't be needed.
      const tablet = await browser.newPage({ viewport: { width: 1340, height: 800 } });
      await tablet.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}#shelf`);
      // The recipe panel is drawn once the reference shot has been read, a moment after the coffee is chosen.
      await tablet.waitForFunction(() => S.shelfLoaded && S.current?.recipe && document.querySelector('[data-value="dose"]'), null, { timeout: 15000 });
      await tablet.evaluate(() => { (document.querySelector('[data-value="dose"]').click(), document.querySelector('#valuePlus').click(), document.querySelector('#valueSet').click()); });
      const editedDose = await tablet.evaluate(() => S.next.doseG);
      // A decision made while Crema is still opening (here, held at the ×5 flush check) isn't
      // replaced by the machine's recipe when that is read a moment later.
      const whileOpening = async (what, act) => {
        const early = await browser.newPage({ viewport: { width: 1340, height: 800 } });
        let release, asked, read; const held = new Promise((r) => (release = r)), atCheck = new Promise((r) => (asked = r)), compared = new Promise((r) => (read = r));
        await early.route(/\/store\/crema\/flushX5$/, async (route) => { asked(); await held; await route.continue().catch(() => {}); });
        await early.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}#brew`);
        await Promise.race([atCheck, early.waitForTimeout(15000)]);
        const opened = await early.evaluate(() => JSON.stringify(S.next));
        await early.evaluate(act);
        const chosen = await early.evaluate(() => JSON.stringify(S.next));
        early.on("response", (r) => { if (/\/api\/v1\/workflow$/.test(r.url()) && r.request().method() === "GET") read(); });
        release();
        await Promise.race([compared, early.waitForTimeout(6000)]); await early.waitForTimeout(500);
        const after = await early.evaluate(() => ({ next: JSON.stringify(S.next), loaded: S.loaded }));
        check(chosen !== opened && after.next === chosen && !after.loaded, `${what} while Crema is opening is kept`, JSON.stringify({ opened, chosen, ...after }));
        await early.close();
      };
      await whileOpening("a dose edited", () => { document.querySelector('[data-value="dose"]').click(); document.querySelector("#valuePlus").click(); document.querySelector("#valueSet").click(); });
      await whileOpening("a profile picked", async () => {
        const before = S.next;
        S.library ??= await S.api.library();
        showProfile(S.library.find((p) => p.guide && !p.manual && p.title !== S.next.profileTitle).id);
        document.querySelector("#useProfile").click();
        for (let i = 0; i < 50 && S.next === before; i++) await new Promise((r) => setTimeout(r, 100));
      });
      await whileOpening("a shot brewed again", async () => {
        const before = S.next;
        const shots = (await S.api.shots(10)).sort((a, b) => (b.batch === S.current.batch) - (a.batch === S.current.batch));
        for (const shot of shots) { await brewShotAgain({ ...shot, doseG: 16.5 }); if (S.next !== before) break; }
      });
      // Add a second bag from the shelf.
      await page.goto(`http://localhost:${SKIN}/?full#shelf`); await page.waitForSelector(`[data-more="${bag1}"]`, { timeout: 10000 });
      await page.click(`[data-more="${bag1}"]`); await page.click('[data-act="addbag"]'); await page.fill("#bagRoast", "2026-11-01"); await page.fill("#bagWeight", "500"); await page.click("#confirmBag");
      await page.waitForFunction((id) => S.shelf.filter((b) => b.id === id).length === 2, coffeeId, { timeout: 10000 }).catch(() => {});
      const two = await page.evaluate((id) => S.shelf.filter((b) => b.id === id).map((b) => ({ key: b.key, bag: `${b.bagNo}/${b.bags}`, roast: b.info.roastDate?.value, weight: b.weight, recipe: b.recipe?.profileTitle })), coffeeId);
      const bag2 = two.find((b) => b.key !== bag1)?.key;
      check(two.length === 2 && two.every((b) => b.recipe && b.recipe === two[0].recipe) && two.some((b) => b.roast === "2026-11-01" && b.weight === 500), `a second bag gets its own roast date and weight and shares the recipe (${JSON.stringify(two)})`);
      check(await page.evaluate(() => /Bag 2 of 2/.test(document.querySelector("#shelf").textContent)), "the shelf says which bag is which");
      await tablet.waitForFunction((key) => S.shelf.some((b) => b.key === key), bag2, { timeout: 12000 });
      check(await tablet.locator(`[data-brew="${bag2}"]`).count() === 1, "an already-open tablet receives a bag added on another device without reloading");
      check(await tablet.evaluate((dose) => S.next.doseG === dose && !S.loaded, editedDose), "inventory refresh preserves the tablet's unsaved recipe edits");
      await tablet.route("**/api/v1/beans?includeArchived=false", (route) => route.abort());
      await tablet.evaluate(() => syncShelf());
      check(await tablet.evaluate((key) => S.shelf.some((b) => b.key === key), bag2), "a failed background inventory read keeps the existing shelf");
      await tablet.unroute("**/api/v1/beans?includeArchived=false");
      // Exercise the button, rather than bypassing it with selectBean().
      await page.click(`[data-brew="${bag2}"]`);
      await page.waitForFunction((key) => location.hash === "#brew" && S.current?.key === key, bag2);
      check(await S(() => S.current.key) === bag2, "Brew this selects the second bag through the UI");
      await tablet.click(`[data-brew="${bag2}"]`);
      await tablet.waitForFunction((key) => location.hash === "#brew" && S.current?.key === key, bag2);
      check(await tablet.evaluate((key) => S.current.key === key, bag2), "Brew this selects the second bag on the tablet");
      // The 5 s poll is cheap: with nothing changed it reads the bean list, each coffee's
      // bags and the newest shot, never a coffee's record or a bag's shots.
      const idle = []; const countIdle = (r) => { if (r.url().startsWith(`http://localhost:${MOCK}/api/`) && /beans|bean-batches|shots|store/.test(r.url())) idle.push(`${r.method()} ${new URL(r.url()).pathname}${new URL(r.url()).search}`); };
      await tablet.evaluate(() => S.api.shelfSignal && syncShelf(true)); await tablet.waitForTimeout(1200);
      tablet.on("request", countIdle); await tablet.waitForTimeout(11000); tablet.off("request", countIdle);
      const beanCount = await tablet.evaluate(() => new Set(S.shelf.map((b) => b.id)).size);
      const heavy = idle.filter((u) => /store|beanBatchId/.test(u));
      check(idle.length > 0 && idle.length <= 3 * (beanCount + 2) && !idle.some((u) => /\/store\//.test(u)) && !heavy.length, `an idle shelf poll reads only the bean and bag lists and the newest shot (${idle.length} requests in 11 s for ${beanCount} coffees)`, idle.join(", "));
      // A change made on another device still arrives without a full read being forced.
      await fetch(`http://localhost:${MOCK}/api/v1/bean-batches/${bag2}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ frozen: true }) });
      await tablet.waitForFunction((key) => S.shelf.find((b) => b.key === key)?.frozen === true, bag2, { timeout: 12000 }).catch(() => {});
      check(await tablet.evaluate((key) => S.shelf.find((b) => b.key === key)?.frozen === true, bag2), "a bag frozen on another device shows on an idle tablet within a poll");
      await fetch(`http://localhost:${MOCK}/api/v1/bean-batches/${bag2}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ frozen: false }) });
      await page.waitForFunction((key) => S.shelf.find((b) => b.key === key)?.frozen === false, bag2, { timeout: 12000 }).catch(() => {});
      // The phone's way of adding a coffee: the bean and bag appear first, the recipe is
      // written to Crema's record some seconds later (after the AI answers). The idle
      // tablet must show the recipe within a poll or two, not a minute, and must not ask
      // for a recipe of its own when the coffee is picked meanwhile.
      const dec = (p, m, b) => fetch(`http://localhost:${MOCK}/api/v1${p}`, { method: m, headers: { "content-type": "application/json" }, body: b ? JSON.stringify(b) : undefined }).then((r) => r.json());
      const phoneBean = await dec("/beans", "POST", { roaster: "Phone Roasters", name: "Added from the phone" });
      const phoneBag = await dec(`/beans/${phoneBean.id}/batches`, "POST", { weight: 250 });
      await tablet.waitForFunction((k) => S.shelf.some((b) => b.key === k), phoneBag.id, { timeout: 12000 });
      await tablet.evaluate(() => { window.__rec = 0; const r = S.api.recommend; S.api.recommend = (...a) => { window.__rec++; return r.apply(S.api, a); }; });
      await tablet.waitForTimeout(3000);
      check(await tablet.evaluate((k) => !S.shelf.find((b) => b.key === k).recipe, phoneBag.id), "the coffee added elsewhere has no recipe yet");
      const recipe = await tablet.evaluate(() => JSON.parse(JSON.stringify(S.shelf.find((b) => b.recipe).recipe)));
      await dec(`/store/crema/${encodeURIComponent("bean:" + phoneBean.id)}`, "POST", { recipe, recipeSource: "saved", batchId: phoneBag.id, finished: false, addedAt: new Date().toISOString() });
      const t0 = Date.now();
      await tablet.waitForFunction((k) => S.shelf.find((b) => b.key === k)?.recipe, phoneBag.id, { timeout: 12000 }).catch(() => {});
      check(await tablet.evaluate((k) => !!S.shelf.find((b) => b.key === k)?.recipe, phoneBag.id), `a recipe written to Crema's record after the coffee appeared shows on the idle tablet (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      check(await tablet.evaluate(() => window.__rec) === 0, "the tablet did not ask for a recipe of its own");
      // Picked while the recipe is still pending elsewhere: it waits for it instead of asking the AI.
      const pend = await dec("/beans", "POST", { roaster: "Phone Roasters", name: "Still being worked out" });
      const pendBag = await dec(`/beans/${pend.id}/batches`, "POST", { weight: 250 });
      await tablet.waitForFunction((k) => S.shelf.some((b) => b.key === k), pendBag.id, { timeout: 12000 });
      const picking = tablet.evaluate((k) => selectBean(k, { quiet: true }), pendBag.id);
      await tablet.waitForTimeout(1500);
      await dec(`/store/crema/${encodeURIComponent("bean:" + pend.id)}`, "POST", { recipe, recipeSource: "saved", batchId: pendBag.id, finished: false, addedAt: new Date().toISOString() });
      await picking;
      check(await tablet.evaluate((k) => S.current.key === k && !!S.current.recipe, pendBag.id) && await tablet.evaluate(() => window.__rec) === 0, "picking a coffee whose recipe is pending elsewhere waits for it instead of asking for another");
      // Switching to another coffee during the wait must not lead to a second recipe request.
      const away = await dec("/beans", "POST", { roaster: "Phone Roasters", name: "Switched away" });
      const awayBag = await dec(`/beans/${away.id}/batches`, "POST", { weight: 250 });
      await tablet.waitForFunction((k) => S.shelf.some((b) => b.key === k), awayBag.id, { timeout: 12000 });
      const waiting = tablet.evaluate((k) => selectBean(k, { quiet: true }), awayBag.id);
      await tablet.waitForTimeout(1500);
      await tablet.evaluate((k) => selectBean(k, { quiet: true }), bag2);
      await dec(`/store/crema/${encodeURIComponent("bean:" + away.id)}`, "POST", { recipe: { ...recipe, doseG: 17.5 }, recipeSource: "saved", batchId: awayBag.id, finished: false, addedAt: new Date().toISOString() });
      await waiting;
      await tablet.evaluate((k) => selectBean(k, { quiet: true }), awayBag.id);
      check(await tablet.evaluate((k) => S.current.key === k && S.current.recipe?.doseG === 17.5, awayBag.id) && await tablet.evaluate(() => window.__rec) === 0, "a coffee left while waiting for another device's recipe shows that recipe when picked again, with no recommend");
      for (const b of [phoneBean, pend, away]) await dec(`/beans/${b.id}`, "PUT", { archived: true });
      await tablet.evaluate((k) => selectBean(k, { quiet: true }), bag2);
      await tablet.waitForFunction(() => S.newRows.size === 0 && !S.shelf.some((b) => /Phone Roasters/.test(b.info.roaster?.value ?? "")), null, { timeout: 15000 }).catch(() => {});
      await page.waitForFunction(() => !S.shelf.some((b) => /Phone Roasters/.test(b.info.roaster?.value ?? "")), null, { timeout: 15000 }).catch(() => {});
      await tablet.close();
      await page.setViewportSize({ width: 1340, height: 800 });
      await page.goto(`http://localhost:${SKIN}/?full#shelf`);
      // Freeze one.
      await page.click(`[data-more="${bag2}"]`); await page.click('[data-act="freeze"]'); await page.waitForTimeout(400);
      check((await batchOf(bag2)).frozen === true && (await batchOf(bag1)).frozen !== true, "freezing one bag leaves the other alone");
      // Brew from each: the workflow records the bag.
      await page.evaluate((k) => selectBean(k, { quiet: true }), bag2); await S(() => { S.loaded = false; return loadOntoMachine(true); });
      const w2 = (await wfGet()).context.beanBatchId;
      await page.evaluate((k) => selectBean(k, { quiet: true }), bag1); await S(() => { S.loaded = false; return loadOntoMachine(true); });
      const w1 = (await wfGet()).context.beanBatchId;
      check(w2 === bag2 && w1 === bag1, "loading from each bag records that bag in the workflow");
      // What's left is per bag, counted from its shots, written back to Decaid.
      await dev("shots/seed", { count: 3, batchId: bag2, dose: 18 });
      const left2 = await page.evaluate(async (k) => { const b = S.shelf.find((x) => x.key === k); return S.api.syncRemaining(b.id, b.batch); }, bag2);
      check(left2 === 500 - 54 && (await batchOf(bag2)).weightRemaining === 446, `a bag's remaining is its weight less its own shots, and Decaid gets it (${left2})`);
      // Changed elsewhere (Decaid or another skin): taken as a correction, not overwritten.
      await fetch(`http://localhost:${MOCK}/api/v1/bean-batches/${bag2}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ weightRemaining: 400 }) });
      await dev("shots/seed", { count: 1, batchId: bag2, dose: 18 });
      const adopted = await page.evaluate(async (k) => (await S.api.shelf()).find((x) => x.key === k).remaining, bag2);
      check(adopted === 400 - 18 || adopted === 400, `a remaining weight changed elsewhere is kept (${adopted})`);
      // Reading the shelf never writes: the correction is stored by syncRemaining.
      const posts = []; const watchKv = (r) => { if (r.method() === "POST" && /\/store\//.test(r.url())) posts.push(r.url()); };
      page.on("request", watchKv); const readTwice = await page.evaluate(async (k) => [(await S.api.shelf()).find((x) => x.key === k).remaining, (await S.api.shelf()).find((x) => x.key === k).remaining], bag2); page.off("request", watchKv);
      check(!posts.length && readTwice[0] === readTwice[1] && readTwice[0] === adopted, `reading the shelf writes nothing and gives the same remaining each time (${posts.length} writes, ${readTwice})`);
      const stored = async () => (await (await fetch(`http://localhost:${MOCK}/api/v1/store/crema/${encodeURIComponent("bag:" + bag2)}`)).json()) ?? {};
      const beforeSync = (await stored()).written;
      const synced = await page.evaluate(async (k) => { const b = S.shelf.find((x) => x.key === k); return S.api.syncRemaining(b.id, b.batch); }, bag2);
      check(synced === adopted && (await stored()).written === adopted && beforeSync !== adopted, `syncRemaining stores the correction (remaining ${synced}, written ${(await stored()).written})`);
      // Set by hand.
      await page.evaluate(async () => { await refreshShelf(); }); await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.goto(`http://localhost:${SKIN}/?full#shelf`);
      await page.waitForSelector(`[data-more="${bag2}"]`, { timeout: 10000 }); await page.click(`[data-more="${bag2}"]`); await page.click('[data-act="left"]'); await page.fill("#leftG", "300"); await page.click("#confirmLeft"); await page.waitForTimeout(500);
      check((await batchOf(bag2)).weightRemaining === 300 && await page.evaluate(async (k) => (await S.api.shelf()).find((x) => x.key === k).remaining, bag2) === 300, "what's left can be set by hand, and Decaid gets it");
      // Buying another bag through Add keeps the recipe and the reference shot.
      const again = await page.evaluate(async () => { const info = JSON.parse(JSON.stringify(S.current.info)); info.roastDate = { value: "2026-11-05", source: "bag" }; info.weightGrams = 250; return S.api.saveBean(info, null, "photo"); });
      const kept = await page.evaluate(async (id) => (await S.api.shelf()).filter((b) => b.id === id).map((b) => ({ recipe: b.recipe?.profileTitle, best: b.bestShotId })), coffeeId);
      check(again.anotherBag && kept.length === 3 && kept.every((b) => b.recipe && b.best === pinnedShot), `buying another bag keeps the coffee's recipe and reference shot (${JSON.stringify(kept)})`);
      // Two devices changing the same shared record (F3). Decaid's store has no revisions, so
      // "the other device" is a direct write into it at the moment this page is between its
      // read and its write.
      {
        const kvUrl = (k) => `http://localhost:${MOCK}/api/v1/store/crema/${encodeURIComponent(k)}`;
        const kvRead = async (k) => (await (await fetch(kvUrl(k))).json()) ?? {};
        const kvWrite = (k, v) => fetch(kvUrl(k), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(v) });
        const rkey = "bean:" + coffeeId;
        // Settings: this page loaded its copy; the other device then changes a different field.
        const settingsBefore = await kvRead("settings");
        await page.evaluate(() => S.api.settings.get());
        await kvWrite("settings", { ...settingsBefore, grindStep: 0.75 });
        await page.evaluate(() => S.api.settings.set({ aiEnabled: false }));
        const sNow = await kvRead("settings");
        check(sNow.grindStep === 0.75 && sNow.aiEnabled === false, `a setting changed here keeps one changed on another device meanwhile (${JSON.stringify(sNow)})`);
        await kvWrite("settings", settingsBefore);
        await page.evaluate(() => S.api.settings.get());
        // Another bag of a known coffee: the other device pins a reference shot while this one is adding the bag.
        const record0 = await kvRead(rkey);
        let saveRoute = true;
        await page.route(new RegExp(`/api/v1/beans/${coffeeId}/batches$`), async (route) => {
          if (saveRoute && route.request().method() === "POST") { saveRoute = false; await kvWrite(rkey, { ...(await kvRead(rkey)), bestShotId: "pinned-elsewhere" }); }
          await route.continue();
        });
        const extraBag = await page.evaluate(async () => { const info = JSON.parse(JSON.stringify(S.current.info)); info.roastDate = { value: "2026-11-06", source: "bag" }; info.weightGrams = 250; return S.api.saveBean(info, null, "photo"); });
        await page.unroute(new RegExp(`/api/v1/beans/${coffeeId}/batches$`));
        const r1 = await kvRead(rkey);
        check(r1.bestShotId === "pinned-elsewhere" && !!r1.recipe, `saving another bag keeps a reference shot pinned on another device meanwhile (${r1.bestShotId})`);
        // Recommending (the AI can take seconds): the other device pins a shot and edits the notes meanwhile.
        const shotsRoute = new RegExp(`/api/v1/shots\\?beanBatchId=`);
        let recRoute = true;
        await page.route(shotsRoute, async (route) => {
          if (recRoute) { recRoute = false; const cur = await kvRead(rkey); await kvWrite(rkey, { ...cur, bestShotId: "pinned-2", info: { ...cur.info, tastingNotes: { value: ["edited elsewhere"], source: "you" } } }); }
          await route.continue();
        });
        await page.evaluate((id) => S.api.recommend(id, { rulesOnly: true }), coffeeId);
        await page.unroute(shotsRoute);
        const r2 = await kvRead(rkey);
        check(r2.bestShotId === "pinned-2" && r2.info?.tastingNotes?.value?.[0] === "edited elsewhere" && !!r2.recipe, `recommending writes only the recipe: a pin and an edit made elsewhere meanwhile survive (${r2.bestShotId}, ${JSON.stringify(r2.info?.tastingNotes?.value)})`);
        await kvWrite(rkey, { ...r2, bestShotId: record0.bestShotId ?? null, info: record0.info, batchId: record0.batchId });
        await fetch(`http://localhost:${MOCK}/api/v1/bean-batches/${extraBag.batch}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ archived: true }) });
        await page.evaluate(async () => { await refreshShelf(); });
      }
      // Another device sees the same bags.
      const other =await browser.newPage({ viewport: { width: 390, height: 844 } });
      await other.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}#shelf`);
      await other.waitForFunction(() => S.shelfLoaded, null, { timeout: 15000 });
      const seen = await other.evaluate((id) => S.shelf.filter((b) => b.id === id).map((b) => ({ key: b.key, frozen: b.frozen })), coffeeId);
      check(seen.length === 3 && seen.find((b) => b.key === bag2)?.frozen === true, "another device sees the same bags and their state");
      await other.close();
      // Finish one bag: the others stay, with the recipe.
      await page.evaluate(async () => { await refreshShelf(); renderShelf(); });
      await page.click(`[data-more="${bag2}"]`); await page.click('[data-act="finish"]'); await page.click("#confirmFinish"); await page.waitForTimeout(800);
      const afterFinish = await page.evaluate((id) => S.shelf.filter((b) => b.id === id).map((b) => b.key), coffeeId);
      const bean = await (await fetch(`http://localhost:${MOCK}/api/v1/beans/${coffeeId}`)).json();
      check(afterFinish.length === 2 && !afterFinish.includes(bag2) && (await batchOf(bag2)).archived === true && !bean.archived, "finishing one bag leaves the coffee's other bags on the shelf");
      // Finish the rest: the coffee moves off the shelf.
      for (const k of afterFinish) { await page.evaluate(async (key) => { const b = S.shelf.find((x) => x.key === key); await S.api.setBeanState(b.id, { finished: true }, b.batch); await refreshShelf(); }, k); }
      const gone = await page.evaluate((id) => S.shelf.some((b) => b.id === id), coffeeId);
      check(!gone && (await (await fetch(`http://localhost:${MOCK}/api/v1/beans/${coffeeId}`)).json()).archived === true, "finishing its last bag moves the coffee off the shelf");
      // Bring it back for the steps that follow.
      await page.evaluate(async (id) => { const r = await S.api.addBag(id, { weight: 250 }); await refreshShelf(); await selectBean(r.key, { quiet: true }); }, coffeeId);
    }
    const kv = await (await fetch(`http://localhost:${MOCK}/api/v1/store/crema`)).json();
    check(kv.some((k) => k.startsWith("bean:")), "Crema's record is stored in Decaid's key-value store");
    const fb = await S(async () => { const [shot] = await S.api.shots(1); return shot ? S.api.feedback(shot.id, S.current.id, { sourBitter: -1, body: 0, enjoyment: 6, notes: null }) : { source: "no shot" }; });
    check(fb.source === "rules" || fb.source === "no shot", `dial-in advice from the rules (${fb.source})`);
    // Steam, hot water and flush write their preset first, through the workflow's
    // steamSettings / hotWaterData / rinseData, which Decaid (and the simulator) pass on
    // to the machine. The machine's own shot settings are checked to see it arrive.
    const workflowNow = async () => (await fetch(`http://localhost:${MOCK}/api/v1/workflow`)).json();
    const wfPuts = [];
    page.on("request", (r) => { if (r.method() === "PUT" && r.url().endsWith("/api/v1/workflow")) wfPuts.push(JSON.parse(r.postData() || "{}")); });
    const shotSettings = () => new Promise((resolve) => {
      const ws = new (require("ws"))(`ws://localhost:${MOCK}/ws/v1/machine/shotSettings`);
      ws.on("message", (m) => { ws.close(); resolve(JSON.parse(m)); });
    });
    for (const [kind, preset, field, group, wfField] of [["steam", "steam:1", "targetSteamDuration", "steamSettings", "duration"], ["hotWater", "water:2", "targetHotWaterVolume", "hotWaterData", "volume"], ["flush", "flush:2", null, "rinseData", "duration"]]) {
      await page.goto(`http://localhost:${SKIN}/?full#brew`); await page.waitForTimeout(1000);
      await page.click(`[data-presets="${preset.split(":")[0]}"]`); await page.click(`[data-preset="${preset}"]`); await page.waitForTimeout(400);
      await page.click(`[data-run="${kind}"]`);
      const ran = await page.waitForFunction((k) => S.snap?.state?.state === k, kind, { timeout: 5000 }).then(() => true, () => false);
      const want = await page.evaluate((pr) => { const [k, i] = pr.split(":"); const x = S.presets[k][i]; return x.seconds ?? x.ml; }, preset);
      const ss = await shotSettings(), wf = await workflowNow();
      check(ran && wf[group][wfField] === want && (!field || ss[field] === want), `${kind} starts with its preset (workflow ${group}.${wfField} ${wf[group][wfField]}${field ? `, machine ${field} ${ss[field]}` : ""}, wanted ${want})`);
      await S(() => stopMachine()); await page.waitForTimeout(800);
    }
    check(wfPuts.length >= 3 && wfPuts.every((b) => !("profile" in b) && !("context" in b)), `preset writes carry only steam, hot water or flush, never the profile (${wfPuts.map((b) => Object.keys(b).join("+")).join(", ")})`);
    await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForTimeout(1200);
    check((await page.textContent("#settings")).includes("Not connected"), "Settings shows no Crema server");
    const steamT = await page.inputValue("#sSteamT").catch(() => "");
    check(steamT !== "", `Settings shows the steam temperature (${steamT || "missing"})`);
    if (steamT) {
      const before = await shotSettings(), wfBefore = await workflowNow();
      await page.click('[data-mini="sSteamT:5"]'); await page.waitForTimeout(800);
      const after = await shotSettings(), wfAfter = await workflowNow();
      check(wfAfter.steamSettings.targetTemperature === wfBefore.steamSettings.targetTemperature + 5 && after.targetSteamTemp === before.targetSteamTemp + 5, "changing steam temperature reaches the workflow and the machine");
      check(wfAfter.steamSettings.duration === wfBefore.steamSettings.duration && JSON.stringify(wfAfter.hotWaterData) === JSON.stringify(wfBefore.hotWaterData) && after.targetHotWaterVolume === before.targetHotWaterVolume, "and keeps the other settings");
      // Decaid takes any number; Crema keeps steam inside the DE1's 135–160 °C.
      await page.fill("#sSteamT", "200"); await page.dispatchEvent("#sSteamT", "change"); await page.waitForTimeout(800);
      check((await workflowNow()).steamSettings.targetTemperature === 160, `an out-of-range steam temperature is held at 160 °C (${(await workflowNow()).steamSettings.targetTemperature})`);
      await page.fill("#sFlushF", "6.25"); await page.dispatchEvent("#sFlushF", "change"); await page.waitForTimeout(800);
      check((await workflowNow()).rinseData.flow === 6.3, `flows are rounded to 0.1 (${(await workflowNow()).rinseData.flow})`);
    }

    // ---- 2. with the Crema server ----
    const server = await crema();
    await open(`decaid=http://localhost:${MOCK}&server=http://localhost:${CREMA}`);
    check(await S(() => S.api.ai.on), "AI on with the server connected");
    await dev("shots/seed", { count: 1 });
    const reviewShotId = await S(async () => {
      const shot = (await S.api.shots(50)).find(s => s.id.startsWith("seed-"));
      await S.api.annotate(shot.id, { espressoNotes: "Cocoa finish", extras: { other: "keep me" } });
      return shot.id;
    });
    await S(() => { location.hash = "#shots"; });
    await page.locator(`[data-open="${reviewShotId}"]`).click();
    check(await page.inputValue("#shotNotes") === "Cocoa finish", "shot history displays the existing free-text note");
    const legacyNotes = await page.evaluate(async id => (await S.api.review(id)).coach.taste.notes, reviewShotId);
    check(legacyNotes === "Cocoa finish", "legacy free-text notes reach the AI review");
    const pills = page.locator("#shotDetail").getByRole("group", { name: "Tasting notes" });
    await pills.getByRole("button", { name: "Fruity" }).click();
    await pills.getByRole("button", { name: "Sweet" }).click();
    const savedReview = await S(async () => {
      const shot = (await S.api.shots(50)).find(s => s.id.startsWith("seed-"));
      const result = await S.api.review(shot.id);
      const reopened = await S.api.shot(shot.id);
      const raw = await fetch(S.api.info.decaidUrl + "/api/v1/shots/" + shot.id).then(r => r.json());
      return { source: result.source, version: result.version, evidence: reopened.review?.evidence?.version, coach: !!reopened.review?.coach,
        sameReview: JSON.stringify(result) === JSON.stringify(reopened.review), reviewNotes: result.coach?.taste?.notes,
        notes: reopened.notes, tags: reopened.tasteTags, other: raw.annotations.extras.other };
    });
    check(savedReview.source === "mock" && savedReview.version === 4 && savedReview.coach && savedReview.evidence === 1 && savedReview.sameReview,
      "AI review stores versioned evidence and reads it back through Decaid", JSON.stringify(savedReview));
    check(savedReview.reviewNotes === "Fruity, Sweet\nCocoa finish" && savedReview.notes === "Cocoa finish" &&
      JSON.stringify(savedReview.tags) === JSON.stringify(["Fruity", "Sweet"]) && savedReview.other === "keep me",
      "two saved pills and legacy text pass the review request schema while preserving unrelated annotations", JSON.stringify(savedReview));
    await page.goto(`http://localhost:${SKIN}/?full#add`); await page.waitForTimeout(800);
    await page.click("#mode-describe");
    await page.fill("#describeInput", "Example Roasters Kii AA");
    await page.click("#identifyBtn");
    await page.waitForSelector("#saveBean", { timeout: 15000 }).catch(async () => { throw new Error(`identify: ${await page.textContent("#reviewPanel")}`); });
    // A slow AI: Add sends you to Profiles before the recommendation arrives.
    await page.route(/\/api\/recommend/, async (route) => { await new Promise((r) => setTimeout(r, 2500)); route.continue().catch(() => {}); });
    await page.click("#saveBean");
    await page.waitForFunction(() => location.hash === "#profiles" && /Asking the AI/.test(document.querySelector("#recommended").textContent), null, { timeout: 8000 }).catch(() => {});
    check(/Asking the AI/.test(await page.textContent("#recommended")), "Profiles says it's asking the AI while the recommendation is on its way");
    await page.waitForFunction(() => /AI pick|Shown above/.test(document.querySelector("#recommended").textContent), null, { timeout: 15000 }).catch(() => {});
    check(/AI pick|Shown above/.test(await page.textContent("#recommended")) && await page.evaluate(() => location.hash) === "#profiles", "and shows the AI's pick when it arrives, without leaving the page");
    await page.unroute(/\/api\/recommend/);
    await page.waitForFunction(() => S.current?.info.name.value === "Kii AA" && S.current.recipe, null, { timeout: 15000 });
    const got = await S(() => ({ name: S.current.info.name.value, source: S.current.recipeSource }));
    check(got.name === "Kii AA" && got.source === "mock", `identified by the server and recipe chosen by the AI (${got.name}, ${got.source})`);
    check(await S(() => S.shelf.length >= 2), "both coffees on the shelf");
    // A product photo the server can't fetch (a dead link, a shop placeholder) isn't kept.
    const noPhoto = await S(async () => {
      const info = JSON.parse(JSON.stringify(S.current.info));
      info.name = { value: "Broken Photo", source: "bag" }; info.imageUrl = "https://127.0.0.1/placeholder.jpg";
      const { id } = await S.api.saveBean(info, null, "product");
      const b = (await S.api.shelf()).find((x) => x.id === id);
      const html = bagArt({ info: { name: { value: "Zed" } }, productImage: "http://localhost:9/nothing.png", art: "product" });
      const box = document.createElement("div"); box.innerHTML = html; document.body.appendChild(box);
      await new Promise((r) => setTimeout(r, 800));
      const tile = box.querySelector(".initial")?.textContent; box.remove();
      await S.api.setBeanState(id, { finished: true });
      return { productImage: b?.productImage ?? null, imageUrl: b?.info.imageUrl ?? null, tile };
    });
    check(!noPhoto.productImage && !noPhoto.imageUrl, `a photo the server couldn't fetch isn't saved with the coffee (${JSON.stringify(noPhoto)})`);
    check(noPhoto.tile === "Z", "a picture that fails to load falls back to the initial tile");
    // A cached manufacturer photo and the chosen bag photo can coexist.
    const bagPhoto = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const cacheStub = (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ path: "/api/images/packshot.png" }) });
    await page.route(/\/api\/images\/cache$/, cacheStub);
    const withPack = await page.evaluate(async (photo) => {
      const info = JSON.parse(JSON.stringify(S.current.info));
      info.name = { value: "Keep Both Photos", source: "bag" }; info.imageUrl = "https://roaster.example/packshot.jpg";
      const { id } = await S.api.saveBean(info, photo, "photo");
      const b = (await S.api.shelf()).find((x) => x.id === id);
      await S.api.setBeanState(id, { finished: true });
      return { productImage: b?.productImage ?? null, photo: b?.photo ?? null, art: b?.art ?? null };
    }, bagPhoto);
    await page.unroute(/\/api\/images\/cache$/, cacheStub);
    check(!!withPack.productImage && withPack.photo === bagPhoto && withPack.art === "photo", "saving a chosen bag photo retains the cached product photo");
    const photoOnly = await page.evaluate(async (photo) => {
      const info = JSON.parse(JSON.stringify(S.current.info));
      info.name = { value: "Photo Fallback", source: "bag" }; info.imageUrl = "https://127.0.0.1/placeholder.jpg";
      const { id } = await S.api.saveBean(info, photo, "product");
      const b = (await S.api.shelf()).find((x) => x.id === id);
      await S.api.setBeanState(id, { finished: true });
      return { productImage: b?.productImage ?? null, photo: b?.photo ?? null, art: b?.art ?? null };
    }, bagPhoto);
    check(!photoOnly.productImage && photoOnly.photo === bagPhoto && photoOnly.art === "photo", "a product photo that can't be fetched falls back to the bag photo");

    const previousBag = await S(() => S.current.key);
    const reviewInfo = await S(() => JSON.parse(JSON.stringify(S.current.info)));
    const shop = "https://roaster.example/coffee";
    reviewInfo.productUrl = shop;
    reviewInfo.name = { value: "Picker Coffee", source: "bag" };
    const initialImage = { status: "found", imageUrl: "https://roaster.example/first.png", path: "/api/images/first.png" };
    let reviewImage = { status: "failed" };
    const identifyRoute = /\/api\/identify$/;
    const refetchRoute = /\/api\/images\/refetch$/;
    const photoRoute = /\/api\/images\/(first|new)\.png$/;
    let refetchImage = { status: "missing" };
    const refetchUrls = [];
    const upload = Buffer.from(bagPhoto.split(",")[1], "base64");
    await page.route(identifyRoute, (route) => route.fulfill({ json: { info: { ...reviewInfo, imageUrl: reviewImage.imageUrl ?? null }, image: reviewImage } }));
    await page.route(refetchRoute, (route) => {
      refetchUrls.push(route.request().postDataJSON().url);
      return route.fulfill({ json: refetchImage });
    });
    await page.route(photoRoute, (route) => route.fulfill({ contentType: "image/png", body: upload }));
    await page.goto(`http://localhost:${SKIN}/?full#add`);
    await page.click("#mode-photo");
    await page.setInputFiles("#photoInput", { name: "bag.png", mimeType: "image/png", buffer: upload });
    const review = async (text) => {
      await page.click("#identifyBtn");
      await page.getByText(text, { exact: true }).waitFor();
    };
    await review("Couldn't load the roaster's photo. Your photo will be used.");
    reviewImage = { status: "missing" };
    await review("No product photo found on the roaster's page. Your photo will be used.");
    reviewImage = initialImage;
    await review("Roaster's photo found.");
    const preview = page.locator("#bagArtPreview img");
    check(await page.getByRole("radio", { name: "Roaster's photo" }).isChecked() && (await preview.getAttribute("src")).endsWith(initialImage.path), "the review defaults to the cached roaster photo");
    await page.locator(".art-pick label").filter({ hasText: "Your photo" }).click();
    const pickedPhoto = await preview.getAttribute("src");
    check(await page.getByRole("radio", { name: "Your photo" }).isChecked() && pickedPhoto.startsWith("data:image/jpeg"), "choosing your photo changes the preview");
    await page.click("#saveBean");
    await page.waitForFunction(() => location.hash === "#profiles" && S.current?.info.name.value === "Picker Coffee");
    const picked = await S(() => ({ id: S.current.id, key: S.current.key }));
    const storedImage = () => page.evaluate(async (id) => {
      const b = (await S.api.shelf()).find((row) => row.id === id);
      return { photo: b.photo, productImage: b.productImage, art: b.art, imageUrl: b.info.imageUrl };
    }, picked.id);
    check(JSON.stringify(await storedImage()) === JSON.stringify({ photo: pickedPhoto, productImage: initialImage.path, art: "photo", imageUrl: initialImage.imageUrl }), "the picker choice and both photos survive saving");
    await page.locator('[data-view="shelf"]').click();
    const card = page.locator(".bean-card").filter({ hasText: "Picker Coffee" });
    check(await card.locator(".bag img").getAttribute("src") === pickedPhoto, "the Shelf renders the photo chosen in review");
    await page.getByRole("button", { name: "More actions for Picker Coffee" }).click();
    const refetch = async (message) => {
      await page.getByRole("button", { name: "Refetch image" }).click();
      await page.waitForFunction((text) => document.querySelector("#refetchImageStatus")?.textContent === text, message);
    };
    await refetch("No product photo found on the roaster's page.");
    refetchImage = { status: "failed" };
    await refetch("Couldn't load the roaster's photo.");
    refetchImage = { status: "refused" };
    await refetch("The roaster's shop refused Crema's request for the photo.");
    check((await storedImage()).art === "photo" && (await storedImage()).productImage === initialImage.path, "unsuccessful refetches leave the chosen art and cached image in place");
    refetchImage = { status: "found", imageUrl: "https://roaster.example/new.png", path: "/api/images/new.png" };
    await refetch("Roaster's photo found.");
    await refetch("Roaster's photo found.");
    check(JSON.stringify(await storedImage()) === JSON.stringify({ photo: pickedPhoto, productImage: refetchImage.path, art: "product", imageUrl: refetchImage.imageUrl }), "successful refetches update the cached image and keep the owner's photo");
    check(refetchUrls.length === 5 && refetchUrls.every((url) => url === shop), "refetch uses the saved product URL on every attempt");
    check((await card.locator(".bag img").getAttribute("src")) === `http://localhost:${CREMA}${refetchImage.path}`, "the tablet renders the refetched image from the Crema server");
    await page.click("#sheetClose");
    await page.unroute(identifyRoute); await page.unroute(refetchRoute); await page.unroute(photoRoute);
    await page.evaluate(async ({ id, previous }) => {
      await S.api.setBeanState(id, { finished: true });
      await refreshShelf(); await selectBean(previous, { quiet: true });
    }, { id: picked.id, previous: previousBag });
    // Boot starts on the coffee the machine holds, not the one last viewed here.
    const onMachine = await S(() => S.current.id);
    await S(() => loadOntoMachine(true));
    const elsewhere = await S(() => S.shelf.find((b) => b.id !== S.current.id).id);
    await page.evaluate((id) => local.set("current", id), elsewhere);
    await open(`decaid=http://localhost:${MOCK}&server=http://localhost:${CREMA}`);
    check(await S(() => S.current.id) === onMachine && await S(() => S.loaded), "on boot, the coffee whose recipe is on the machine is selected and shown as loaded");

    // Setup notes: typed in Settings, kept in Decaid, sent only with AI recommendations and dial-in.
    {
      const notes = "Soft water.\nSmall basket.", sent = {};
      const listen = (r) => { const path = new URL(r.url()).pathname; if (r.method() === "POST" && /^\/api\/(recommend|dialin)$/.test(path)) sent[path] = JSON.parse(r.postData()); };
      const dialIn = () => S(async () => { const [shot] = await S.api.shots(1); return (await S.api.feedback(shot.id, S.current.id, { sourBitter: -1, body: 0, enjoyment: null, notes: null })).source; });
      const prefsKv = async () => (await (await fetch(`http://localhost:${MOCK}/api/v1/store/crema/preferences`)).json());
      const save = async (text) => {
        await page.fill("#pNotes", text); await page.locator("#pNotes").blur();
        await page.waitForFunction((t) => S.prefs.setupNotes === t.trim() && !S.recommending && /Saved/.test(document.querySelector("#toast").textContent), text, { timeout: 15000 });
        await S(() => { document.querySelector("#toast").textContent = ""; });
      };
      page.on("request", listen);
      await S(() => { location.hash = "#settings"; }); await page.waitForSelector("#pNotes");
      await save(`  ${notes}\n`);
      const kept = await prefsKv();
      check(kept.setupNotes === notes && kept.basketDoseG === 18, "setup notes are saved in Decaid beside the other preferences", JSON.stringify(kept));
      await S(() => S.api.recommend(S.current.id));
      check(await dialIn() === "mock" && sent["/api/recommend"]?.preferences.setupNotes === notes && sent["/api/dialin"]?.setupNotes === notes, "setup notes go with AI recommendations and dial-in", JSON.stringify([sent["/api/recommend"]?.preferences, sent["/api/dialin"]?.setupNotes]));
      const choose = async (id, expected) => {
        await page.click("#chooseGrinder");
        await page.selectOption("#grinderSelect", id);
        await page.waitForFunction(([id, expected]) => {
          const box = document.querySelector("#pGrinderNotes");
          return (grindSettings().id ?? "") === id && (id ? box?.value === expected && box.labels[0].textContent.includes(grindSettings().name) : !box);
        }, [id, expected]);
      };
      const saveGrinder = async (text) => {
        await S(() => { document.querySelector("#toast").textContent = ""; });
        await page.fill("#pGrinderNotes", text);
        await page.locator("#pGrinderNotes").blur();
        await page.waitForFunction((t) => (S.prefs.grinderNotes?.[grindSettings().id] ?? "") === t.trim() && !S.recommending && /Saved/.test(document.querySelector("#toast").textContent), text);
      };
      const first = "Espresso around 12 (estimate)", second = "Two steps finer for light roasts";
      await choose("niche-zero", "");
      await saveGrinder("  " + first);
      await choose("lagom-p80", "");
      await saveGrinder(second);
      for (const [id, active, other] of [["niche-zero", first, second], ["lagom-p80", second, first]]) {
        await choose(id, active);
        const { name, start, step, finer } = await S(() => grindSettings());
        await S(() => S.api.recommend(S.current.id));
        await dialIn();
        for (const body of [sent["/api/recommend"].preferences, sent["/api/dialin"]]) {
          const g = body.grinder;
          check(body.setupNotes === notes && g?.notes === active && g.name === name && g.start === start && g.step === step && g.finer === finer &&
            !("grinderNotes" in body) && !JSON.stringify(body).includes(other), "only the selected grinder's notes and scale accompany setup notes for " + id);
        }
      }
      const made = await S(async () => (S.current.recipe = (await S.api.shelf()).find((b) => b.key === S.current.key).recipe));
      const brewSays = async () => {
        await S(() => { location.hash = "#brew"; }); await page.waitForSelector("#view-brew:visible");
        const text = await S(() => { renderNextShot(); return document.querySelector("#nextShot details")?.textContent ?? ""; });
        await S(() => { location.hash = "#settings"; }); await page.waitForSelector("#pNotes");
        return text;
      };
      await choose("niche-zero", first);
      await dialIn();
      const elsewhere = await brewSays(), asked = sent["/api/dialin"].recipe;
      check(made.grinderId === "lagom-p80" && elsewhere && !elsewhere.includes(made.grindHint) && !elsewhere.includes(made.dialIn) && asked.grindHint === "" && asked.dialIn === "",
        "another grinder doesn't get the saved AI grind hint or dial-in text", elsewhere);
      await choose("lagom-p80", second);
      const back = await brewSays();
      check(back.includes(made.grindHint) && back.includes(made.dialIn), "they show again with the grinder they were made for", back);
      await saveGrinder("");
      const remaining = (await prefsKv()).grinderNotes;
      check(remaining["niche-zero"] === first && !("lagom-p80" in remaining), "clearing one grinder keeps the other's notes");
      await choose("", "");
      await S(() => S.api.recommend(S.current.id));
      await dialIn();
      check([sent["/api/recommend"].preferences, sent["/api/dialin"]].every((body) => body.setupNotes === notes && !body.grinder && !body.grinderNotes), "no grinder selected sends only general notes");
      // Another device rewrites them while this page still holds the old copy.
      await fetch(`http://localhost:${MOCK}/api/v1/store/crema/preferences`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...kept, setupNotes: "Written on the phone" }) });
      await S(() => { location.hash = "#brew"; }); await page.waitForSelector("#view-brew:visible");
      await S(() => { location.hash = "#settings"; });
      check(await page.waitForFunction(() => document.querySelector("#pNotes")?.value === "Written on the phone", null, { timeout: 5000 }).then(() => true, () => false), "Settings shows notes written on another device");
      const dropWrite = (r) => (r.request().method() === "GET" ? r.fallback() : r.abort());
      await page.route(/store\/crema\/preferences/, dropWrite);
      await page.fill("#pNotes", "Not saved yet"); await page.locator("#pNotes").blur();
      const said = await page.waitForFunction(() => /Couldn't save setup notes/.test(document.querySelector("#toast").textContent), null, { timeout: 5000 }).then(() => true, () => false);
      check(said && await page.inputValue("#pNotes") === "Not saved yet", "setup notes that can't be saved say so and keep what was typed");
      await page.unroute(/store\/crema\/preferences/, dropWrite);
      await save("");
      await dialIn();
      check(!("setupNotes" in sent["/api/dialin"]), "cleared setup notes are no longer sent");
      page.off("request", listen);
      await S(() => { location.hash = "#brew"; });
    }

    // ---- 6. speaking (Gemini path, mock transcriber) ----
    await page.goto(`http://localhost:${SKIN}/?full#add`); await page.waitForTimeout(800);
    // When to stop: fed 48 kHz chunks of tone and silence with made-up timestamps.
    const gate = await S(() => {
      const chunk = (amp) => Float32Array.from({ length: 2048 }, (_, i) => amp * Math.sin(i / 5));
      const run = (pattern) => {                         // pattern(t) → amplitude; returns [why, when]
        const g = voiceGate(0);
        for (let t = 0; t < 40000; t += 2048 / 48) { g.push(chunk(pattern(t)), t); const why = g.check(t); if (why) return [why, Math.round(t)]; }
        return [null, 40000];
      };
      return { talk: run((t) => (t > 300 && t < 2500 ? 0.2 : 0.002)), quiet: run(() => 0.002), long: run(() => 0.2), noisyRoom: run((t) => (t < 3000 ? 0.03 : 0.03 + (t < 4500 ? 0.2 : 0))) };
    });
    check(gate.talk[0] === "pause" && gate.talk[1] > 4000 && gate.talk[1] < 4300, `stops 1.6 s after the speaker pauses (${gate.talk})`);
    check(gate.quiet[0] === "silent" && gate.quiet[1] >= 8000 && gate.quiet[1] < 8100, `gives up after 8 s with no speech (${gate.quiet})`);
    check(gate.long[0] === "max" && gate.long[1] >= 30000 && gate.long[1] < 30100, `stops at 30 s (${gate.long})`);
    check(gate.noisyRoom[0] === "pause" && gate.noisyRoom[1] > 6000 && gate.noisyRoom[1] < 6300, `a steady background noise isn't speech (${gate.noisyRoom})`);

    // The microphone itself. Headless and sandboxed browsers often don't run audio at all (the
    // audio clock stands still), so the generated stand-in mic is used only where it does;
    // otherwise only the recording step is replaced, with a WAV the app encodes itself.
    const audioRuns = await S(async () => { const ac = new AudioContext(); await ac.resume(); const t = ac.currentTime; await new Promise((r) => setTimeout(r, 500)); const ok = ac.currentTime - t > 0.3; ac.close(); return ok; });
    if (audioRuns) { await page.addInitScript(FAKE_MIC); await page.reload(); await page.waitForTimeout(800); }
    else {
      console.log("     (this browser doesn't run audio: recording is replaced, the rest is real)");
      await S(() => { window.recordVoice = async () => { await new Promise((r) => setTimeout(r, 300)); return encodeWav(downsample([Float32Array.from({ length: 48000 * 2 }, (_, i) => 0.3 * Math.sin(i / 20))], 48000, 16000), 16000); }; });
    }
    await page.click("#mode-describe");
    check(await S(() => S.api.ai.voice), "the server offers voice notes");
    // Keep a copy of the upload (Playwright doesn't expose multipart blob bodies).
    await S(() => { const f = window.fetch; window.fetch = (u, o) => { if (String(u).endsWith("/api/transcribe")) window.__sentWav = o.body.get("audio"); return f(u, o); }; });
    await page.fill("#describeInput", "");
    await page.click("#speakBtn");
    check((await page.textContent("#speakBtn")).trim() === "Stop", "Speak turns to Stop while recording");
    await page.waitForSelector("#saveBean", { timeout: 20000 }).catch(async () => { throw new Error(`voice: ${await page.textContent("#speakHint")} / ${await page.inputValue("#describeInput")}`); });
    check((await page.inputValue("#describeInput")) === "Example Roasters Kii AA, roasted last Tuesday, 250 grams", "the transcript fills the box and the coffee is looked up without a tap");
    const wav = await S(async () => {
      const b = window.__sentWav; if (!b) return null;
      const v = new DataView(await b.arrayBuffer());
      return { type: b.type, riff: String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3)), rate: v.getUint32(24, true), channels: v.getUint16(22, true), bits: v.getUint16(34, true), seconds: +(v.getUint32(40, true) / 32000).toFixed(2) };
    });
    check(wav && wav.type === "audio/wav" && wav.riff === "RIFF" && wav.rate === 16000 && wav.channels === 1 && wav.bits === 16, `sent as 16 kHz mono 16-bit WAV (${JSON.stringify(wav)})`);
    check(wav && (audioRuns ? wav.seconds > 1.5 && wav.seconds < 6 : wav.seconds === 2), `the recording is the right length (${wav?.seconds} s)`);
    check((await page.textContent("#speakBtn")).trim() === "Speak", "Speak is ready again");
    await page.click("#discardBean");

    // Inside Decaid (window.decentApp) the microphone is never given to a skin, so Speak isn't
    // offered even though the server could transcribe: the hint points to the keyboard's microphone.
    {
      const inDecaid = await browser.newPage({ viewport: { width: 1340, height: 800 } });
      inDecaid.on("pageerror", (e) => errs.push(`inDecaid: ${e.message}`));
      await inDecaid.addInitScript(FAKE_MIC);
      await inDecaid.addInitScript(() => { window.decentApp = { exitToDashboard() {} }; });
      const u = new URL(`http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}&server=http://localhost:${CREMA}#add`);
      await inDecaid.goto(u.href);
      await inDecaid.waitForFunction(() => S.shelfLoaded && S.api.ai.voice, null, { timeout: 15000 });
      await inDecaid.click("#mode-describe");
      const d = await inDecaid.evaluate(() => ({ hidden: document.querySelector("#speakBtn").hidden, kind: voiceKind(), hint: document.querySelector("#speakHint").textContent }));
      check(d.hidden && d.kind === null && /microphone on your keyboard/.test(d.hint), "inside Decaid, Speak is hidden from the start and the hint points to the keyboard's microphone", JSON.stringify(d));
      await inDecaid.goto(`${u.origin}${u.pathname}${u.search}#settings`); await inDecaid.waitForSelector("#voiceHint", { timeout: 10000 });
      check(await inDecaid.locator("#sVoice").count() === 0 && /microphone on your keyboard/.test(await inDecaid.textContent("#voiceHint")), "and Settings says the same, with no voice choice to make");
      await inDecaid.close();
    }

    // Settings → "Speaking a description": this device instead of Gemini, kept per device.
    const voiceSetting = async (v) => {
      await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForSelector("#sVoice", { timeout: 10000 });
      await page.click(`#sVoice [data-v="${v}"]`);
      const hint = await page.textContent("#voiceHint");
      await page.goto(`http://localhost:${SKIN}/?full#add`); await page.waitForTimeout(800); await page.click("#mode-describe");
      return { hint, kind: await S(() => voiceKind()), stored: await S(() => localStorage.getItem(Object.keys(localStorage).find((k) => /voice$/.test(k)))) };
    };
    const onDevice = await voiceSetting("device");
    check(onDevice.kind !== "gemini" && /Nothing goes to Gemini/.test(onDevice.hint), `"This device" keeps voice off the server (${onDevice.kind}; ${onDevice.hint})`);
    check(/device/.test(onDevice.stored || ""), `the choice is saved on this device (${onDevice.stored})`);
    const backToGemini = await voiceSetting("gemini");
    check(backToGemini.kind === "gemini" && /goes to Gemini/.test(backToGemini.hint), `"Gemini" sends voice notes to the server again (${backToGemini.kind})`);

    // ---- 3. the server stops ----
    stop(server); await new Promise((r) => setTimeout(r, 800));
    const out = await S(() => S.api.recommend(S.current.id));
    check(out.source === "rules (AI unavailable)", `falls back to the rules (${out.source})`);
    await page.waitForTimeout(300);
    check((await page.textContent("#status")).includes("AI offline"), "status bar says AI is offline");
    check(await S(async () => (await S.api.machine.info()).model.includes("simulated")), "machine still works");
    await open(`decaid=http://localhost:${MOCK}`); // server saved but down: still live
    check(await S(() => S.api && !S.api.demo && !!S.api.info.serverError), "reload with the server down still runs live");

    // ---- 4. AI switched off ----
    await crema();
    await open(`decaid=http://localhost:${MOCK}`);
    check(await S(() => S.api.ai.on), "server back, AI on again");
    await page.goto(`http://localhost:${SKIN}/?full#settings`); await page.waitForTimeout(1200);
    await page.click("label.switch:has(#sAi)");
    await page.waitForTimeout(800);
    check(await S(async () => (await S.api.settings.get()).aiEnabled === false && !S.api.ai.on), "AI switched off in Settings");
    const off = await S(() => S.api.recommend(S.current.id));
    check(off.source === "rules", `rules used with AI off (${off.source})`);
    await page.goto(`http://localhost:${SKIN}/?full#add`); await page.waitForTimeout(800);
    check(await page.isHidden("#addModes") && (await page.textContent("#addNoAi")).includes("AI features are off"), "Add offers typing only, and says AI is off");
    check(!(await page.textContent("#status")).includes("AI offline"), "no AI warning when it's switched off");
    await open(`decaid=http://localhost:${MOCK}`);
    check(await S(() => !S.api.ai.on), "the switch is remembered (in Decaid)");
    await page.goto(`http://localhost:${SKIN}/?full#settings`);
    await page.click("#chooseGrinder");
    await page.selectOption("#grinderSelect", "lagom-p80");
    await page.waitForFunction(() => grindSettings().id === "lagom-p80");

    // ---- 5. the phone app, served by the Crema server through its Decaid proxy ----
    procs.filter((p) => p.spawnargs.includes("server/main.ts")).forEach(stop);
    await new Promise((r) => setTimeout(r, 800));
    await start("npx", ["tsx", "server/main.ts"], { PORT: String(CREMA), LLM_PROVIDERS: "mock", DECAID_URL: `http://localhost:${MOCK}` }, "crema on");
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
    phone.on("pageerror", (e) => errs.push(`phone: ${e.message}`));
    await phone.goto(`http://localhost:${CREMA}/?full`); await phone.waitForTimeout(2000);
    check(await phone.isVisible("#view-ask") && await phone.isVisible("#addBag"), "server phone opens Ask with the photo shortcut even without a voice provider");
    await phone.click('[data-view="brew"]');
    await phone.waitForSelector("#view-brew");
    const ph = await phone.evaluate(() => ({ live: !!S.api && !S.api.demo, decaid: S.api.info.decaidUrl, shelf: S.shelf.length, ai: S.api.ai.enabled }));
    check(ph.live && ph.decaid === `http://localhost:${MOCK}`, "phone app runs live through the server's proxy");
    check(ph.shelf >= 2 && ph.ai === false, "phone sees the tablet's coffees and settings (shared through Decaid)");
    await phone.waitForFunction(() => S.next && S.presets && S.snap);
    const viaServer = await phone.evaluate(() => S.api.machine.reconnectScale());
    const scans = await (await fetch(`http://localhost:${MOCK}/dev/scale/scans`)).json();
    check(viaServer?.via !== "ws" && scans.scans.at(-1)?.via === "rest", "a phone uses the guarded scan endpoint instead of sending to the read-only relay");
    await dev("sockets/drop", { refuse: true });
    await phone.waitForFunction(() => !S.snap);
    check(await phone.isDisabled('[data-run="espresso"]'), "proxy stream loss clears the snapshot and gates Espresso");
    await dev("sockets/drop", { refuse: false, drop: false });
    await phone.waitForFunction(() => S.snap && S.scale.connected && S.water);
    check(await phone.isEnabled('[data-run="espresso"]'), "proxy stream reconnect gets fresh readings and restores Espresso");
    check(await phone.evaluate(() => grindSettings().id === "lagom-p80" && S.next.grind === "1"), "phone sees the selected grinder and uses its start with AI off");
    await phone.click('[data-step="grind:1"]');
    check(await phone.inputValue("#grindInput") === "1.05", "phone steps by the selected grinder's increment");
    await phone.click('[data-run="espresso"]');
    await phone.waitForFunction(() => shotRunning());
    await phone.evaluate(() => scrollTo(0, document.body.scrollHeight));
    const phoneStop = await phone.evaluate(() => {
      const r = document.querySelector('#stopBtn').getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight - 60 && !document.querySelector('#stopBtn').disabled;
    });
    check(phoneStop, "phone proxy keeps Stop visible and enabled after scrolling during a shot");
    await phone.click('#stopBtn');
    await phone.waitForFunction(() => !shotRunning());
    // NAS-served phone UI: no Decaid skin update trigger, clear explanation in Settings,
    // and Decaid scale/power settings still work through the server proxy.
    {
      let phoneUpdateCalls = 0;
      phone.on("request", (r) => { if (/\/webui\/skins\/update/.test(r.url())) phoneUpdateCalls++; });
      check(await phone.evaluate(() => S.api.host.canCheckUpdate === false), "NAS-served phone UI disables Decaid skin update checks");
      await fetch(`http://localhost:${MOCK}/api/v1/machine/state/sleeping`, { method: "PUT" });
      await phone.waitForFunction(() => S.snap?.state?.state === "sleeping", null, { timeout: 5000 });
      await fetch(`http://localhost:${MOCK}/api/v1/machine/state/idle`, { method: "PUT" });
      await phone.waitForFunction(() => S.snap?.state?.state !== "sleeping", null, { timeout: 5000 });
      await phone.waitForTimeout(400);
      check(phoneUpdateCalls === 0 && await phone.isHidden("#updateChip"), "NAS-served phone UI does not call /webui/skins/update on wake");
      // The server image stamps its version into the page (docker/stamp-version.mjs); this one runs from source.
      const home = (u) => u.port === String(CREMA) && u.pathname === "/";
      await phone.route(home, async (route) => {
        const res = await route.fetch();
        await route.fulfill({ response: res, body: (await res.text()).replace("</head>", '<meta name="crema-version" content="9.8.7">\n</head>') });
      });
      await phone.goto("about:blank"); // from the same page, a new hash alone wouldn't load it again
      await phone.goto(`http://localhost:${CREMA}/?full#settings`);
      await phone.waitForSelector("#updatesRow", { timeout: 10000 });
      check(/This page is v9\.8\.7, served by/.test(await phone.textContent("#updatesRow")), "NAS-served phone UI shows the version its server stamped");
      await phone.unroute(home);
      check(await phone.locator("#checkUpdateBtn").count() === 0 && /served by your Crema server/i.test(await phone.textContent("#updatesRow")), "NAS-served phone UI explains why skin updates are on the tablet");
      const beforeStop = await phone.isChecked("#dStopWaterW");
      await phone.locator("#dStopWaterW").evaluate((el) => el.click());
      await phone.waitForFunction((want) => !document.querySelector("#dStopWaterW").disabled && document.querySelector("#dStopWaterW").checked === want, !beforeStop, { timeout: 5000 });
      check((await (await fetch(`http://localhost:${MOCK}/api/v1/settings`)).json()).stopHotWaterAtWeight === !beforeStop, "phone proxy writes Decaid scale settings cleanly");
      await phone.locator("#dStopWaterW").evaluate((el) => el.click());
      await phone.waitForFunction((want) => !document.querySelector("#dStopWaterW").disabled && document.querySelector("#dStopWaterW").checked === want, beforeStop, { timeout: 5000 });
    }
  } catch (e) {
    check(false, e.message.split("\n")[0]);
  }
  check(!errs.length, `no page errors${errs.length ? `: ${errs.join(" | ")}` : ""}`);
  await browser.close();
  skin.close();
  procs.forEach(stop);
  process.exit(failed ? 1 : 0);
})();
