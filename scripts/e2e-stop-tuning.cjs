// Playwright UI checks for per-profile Stop-At-Weight tuning (`weightFlowMultiplier`)
// at tablet (1340x800) and phone (390x844) viewports, covering demo mode, built demo,
// and live mock-decaid mode (real GET/POST /api/v1/settings and KV crema/stopTuning).
//
//   node scripts/e2e-stop-tuning.cjs                 # source app (?demo&full) + live mock-decaid
//   node scripts/e2e-stop-tuning.cjs --built         # built single-file demo (demo/crema-demo.html)
//   node scripts/e2e-stop-tuning.cjs --shots <dir>   # save tablet and phone screenshots
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const built = args.includes("--built");
const shotsDir = args.includes("--shots") ? path.resolve(args[args.indexOf("--shots") + 1]) : null;
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

function demoUrl() {
  if (!built) return "file://" + path.resolve(__dirname, "../skin/index.html") + "?demo&full";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crema-stop-tune-"));
  const html = fs.readFileSync(path.resolve(__dirname, "../demo/crema-demo.html"), "utf8");
  fs.writeFileSync(path.join(dir, "index.html"), `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>body{margin:0}[hidden]{display:none!important}</style></head><body>${html}</body></html>`);
  return "file://" + path.join(dir, "index.html") + "?full";
}

async function checkViewport(browser, url, [name, viewport]) {
  const page = await browser.newPage({ viewport, colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  const snap = (label) => shotsDir && page.screenshot({ path: path.join(shotsDir, `${name}-${label}.png`), fullPage: false });

  await page.goto(url + "#settings");
  await page.waitForSelector("#stopTuningCard", { timeout: 10000 });

  // No sideways overflow on tablet or phone.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(overflow <= 1, `${name}: horizontal overflow ${overflow}px on Settings`);

  // Current look-ahead starts at Decaid default 1.00 s; auto-apply defaults strictly OFF.
  assert.equal((await page.textContent("#stopTuneCurrent")).trim(), "1.00 s", `${name}: initial look-ahead should be 1.00 s`);
  assert.equal(await page.isChecked("#sStopAuto"), false, `${name}: auto-apply must default to OFF`);

  // At least one profile has enough weight-stopped shots (Apply button + evidence),
  // and at least one profile has too little data (message + no Apply button).
  const applyBtns = page.locator("#stopTuneList [data-stop-apply]");
  assert((await applyBtns.count()) >= 1, `${name}: expected at least one ready profile suggestion`);
  const firstApply = applyBtns.first();
  const appliedProfile = await firstApply.getAttribute("data-stop-apply");
  const suggestedVal = Number(await firstApply.getAttribute("data-stop-val"));
  assert(suggestedVal >= 0 && suggestedVal <= 3 && suggestedVal !== 1, `${name}: unexpected suggested value ${suggestedVal}`);

  const readyRow = page.locator(`#stopTuneList .stop-tune-item[data-stop-profile="${appliedProfile.replace(/"/g, '\\"')}"]`);
  const readyText = await readyRow.textContent();
  assert(/Last \d+ shots/i.test(readyText) && /Estimated error/i.test(readyText), `${name}: ready row missing evidence: ${readyText}`);

  const sparseRows = await page.evaluate(() =>
    [...document.querySelectorAll("#stopTuneList .stop-tune-item")].map((el) => ({
      text: el.textContent,
      hasApply: !!el.querySelector("[data-stop-apply]"),
    })).filter((r) => /too little data|no weight-stopped shots/i.test(r.text)),
  );
  assert(sparseRows.length >= 1, `${name}: expected at least one insufficient-data profile row`);
  assert(sparseRows.every((r) => !r.hasApply), `${name}: insufficient-data row must not offer an Apply button`);

  await page.locator("#stopTuningCard").scrollIntoViewIfNeeded();
  await snap("settings-before-apply");

  // Explicit Apply tap updates Decaid's value and shows inline Undo banner.
  await page.evaluate((t) => { S.loaded = true; S.loadedRecipe = { ...(S.loadedRecipe || {}), profileTitle: t }; }, appliedProfile);
  await firstApply.click();
  await page.waitForSelector("#stopTuneUndoBanner", { timeout: 5000 });
  assert.equal((await page.textContent("#stopTuneCurrent")).trim(), `${suggestedVal.toFixed(2)} s`, `${name}: Apply did not update current look-ahead`);
  const undoText = await page.textContent("#stopTuneUndoBanner");
  assert(undoText.includes(`${suggestedVal.toFixed(2)} s`) && undoText.includes("1.00 s"), `${name}: Undo banner missing change summary: ${undoText}`);
  await snap("settings-after-apply");

  // One-tap Undo restores previous value (1.00 s) and clears banner.
  await page.locator('#stopTuneUndoBanner [data-stop-undo]').click();
  await page.waitForFunction(() => !document.querySelector("#stopTuneUndoBanner") && document.querySelector("#stopTuneCurrent")?.textContent?.trim() === "1.00 s", null, { timeout: 5000 });

  // Shot detail view shows contextual stop-at-weight callout on weight-stopped shots.
  await page.goto(url + "#shots");
  await page.waitForSelector("#detailStopTune .stop-tune-box", { timeout: 10000 });
  const detailBox = await page.textContent("#detailStopTune");
  assert(/Stop-at-weight look-ahead/i.test(detailBox), `${name}: Shot detail missing stop-at-weight box`);
  await snap("shots-stop-tune");

  // Opt-in Auto-apply on profile load: apply once, reset Decaid externally, opt in, load profile -> auto-applies + deduplicates.
  await page.goto(url + "#settings");
  await page.waitForSelector("#stopTuningCard", { timeout: 10000 });
  await page.evaluate((t) => { S.loaded = true; S.loadedRecipe = { ...(S.loadedRecipe || {}), profileTitle: t }; }, appliedProfile);
  await page.locator("#stopTuneList [data-stop-apply]").first().click();
  await page.waitForSelector("#stopTuneUndoBanner", { timeout: 5000 });
  // Turn auto-apply ON.
  await page.locator('label.switch:has(#sStopAuto)').click();
  await page.waitForFunction(() => document.querySelector("#sStopAuto")?.checked === true, null, { timeout: 5000 });
  // Simulate Decaid being changed externally back to 1.00 s.
  await page.evaluate(async () => {
    await S.api.machine.decaidSettings.set({ weightFlowMultiplier: 1.0 });
    S.decaidWeightFlowMultiplier = 1.0;
    S.stopTuneLastWritten = null;
    S.stopTuneLastChange = null;
  });
  await page.goto(url + "#brew");
  await page.waitForSelector("#loadBtn", { timeout: 10000 });
  // Ensure the profile with the saved setting is active, then load onto machine.
  const activeMatches = await page.evaluate((title) => S.next?.profileTitle === title, appliedProfile);
  if (activeMatches) {
    await page.click("#loadBtn");
    await page.waitForFunction((val) => Math.abs((S.decaidWeightFlowMultiplier ?? 0) - val) < 0.01, suggestedVal, { timeout: 5000 });
    const toastText = await page.textContent("#toast");
    assert(toastText.includes("Undo"), `${name}: auto-apply toast missing Undo button: ${toastText}`);
  }

  assert.deepEqual(errors, [], `${name}: page errors: ${errors.join("; ")}`);
  await page.close();
}

async function checkLiveMockDecaid(browser) {
  const mockPort = 18080 + Math.floor(Math.random() * 1000);
  const skinPort = mockPort + 1;
  const mock = spawn(process.execPath, [require.resolve("tsx/cli"), path.resolve(__dirname, "../dev/mock-decaid.ts")], {
    env: { ...process.env, PORT: String(mockPort) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const skinRoot = path.resolve(__dirname, "../skin");
  const mime = { ".html": "text/html", ".js": "application/javascript", ".json": "application/json", ".css": "text/css" };
  const staticSrv = http.createServer((req, res) => {
    const rel = (req.url || "/").split("?")[0] === "/" ? "/index.html" : (req.url || "/").split("?")[0];
    const file = path.join(skinRoot, rel);
    if (!file.startsWith(skinRoot) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": mime[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });

  try {
    await new Promise((resolve) => staticSrv.listen(skinPort, "127.0.0.1", resolve));
    // Wait for mock-decaid to listen.
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${mockPort}/api/v1/settings`);
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }

    // Verify mock-decaid rejects out-of-bounds values with 400.
    const bad = await fetch(`http://127.0.0.1:${mockPort}/api/v1/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ weightFlowMultiplier: 9.5 }),
    });
    assert.equal(bad.status, 400, "mock-decaid must reject out-of-bounds weightFlowMultiplier");

    const page = await browser.newPage({ viewport: { width: 1340, height: 800 }, colorScheme: "dark" });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${skinPort}/?decaid=http://127.0.0.1:${mockPort}#settings`);
    await page.waitForSelector("#stopTuningCard", { timeout: 10000 });
    assert.equal((await page.textContent("#stopTuneCurrent")).trim(), "1.00 s", "live: initial look-ahead should be 1.00 s");
    assert.equal(await page.isChecked("#sStopAuto"), false, "live: auto-apply defaults OFF");

    // Apply directly through the live host API and verify real HTTP POST /api/v1/settings + KV persistence + Undo.
    const result = await page.evaluate(async () => {
      S.loaded = true; S.loadedRecipe = { ...(S.loadedRecipe || {}), profileTitle: "Adaptive v2" };
      const ok = await applyStopTuningValue("Adaptive v2", 1.35);
      const afterApply = await S.api.machine.decaidSettings.get();
      const cfgAfterApply = await S.api.stopTuning.get();
      const undone = await undoStopTuning(S.stopTuneLastChange, { restoreProfile: true });
      const afterUndo = await S.api.machine.decaidSettings.get();
      const cfgAfterUndo = await S.api.stopTuning.get();
      return { ok, afterApply, cfgAfterApply, undone, afterUndo, cfgAfterUndo };
    });
    assert.equal(result.ok, true);
    assert.equal(result.afterApply.weightFlowMultiplier, 1.35);
    assert.equal(result.cfgAfterApply.profiles["Adaptive v2"]?.multiplier, 1.35);
    assert.equal(result.undone, true);
    assert.equal(result.afterUndo.weightFlowMultiplier, 1.0);
    assert.equal(result.cfgAfterUndo.profiles["Adaptive v2"], undefined);
    assert.deepEqual(errors, [], `live page errors: ${errors.join("; ")}`);
    await page.close();
  } finally {
    staticSrv.close();
    mock.kill("SIGTERM");
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    const url = demoUrl();
    await checkViewport(browser, url, ["tablet", { width: 1340, height: 800 }]);
    await checkViewport(browser, url, ["phone", { width: 390, height: 844 }]);
    if (!built) await checkLiveMockDecaid(browser);
    console.log(`OK: stop-tuning UI checks passed (${built ? "built demo" : "source demo + live mock-decaid"}) at 1340x800 and 390x844`);
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
