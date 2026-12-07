// UI checks for completed-chart scrub (History + After-Shot), Brew this again,
// and the inline bean-dosing meter at tablet (1340x800, 1005x552) and phone (390x844).
// Runs in source demo, built single-file demo (--built), and live mock-decaid mode.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const built = process.argv.includes("--built");
const root = path.resolve(__dirname, "..");

function demoUrl() {
  if (!built) return "file://" + path.join(root, "skin/index.html") + "?demo&full";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crema-niceties-"));
  const html = fs.readFileSync(path.join(root, "demo/crema-demo.html"), "utf8");
  fs.writeFileSync(
    path.join(dir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>body{margin:0}[hidden]{display:none!important}</style></head><body>${html}</body></html>`,
  );
  return "file://" + path.join(dir, "index.html") + "?full";
}

async function checkDevice(browser, url, [label, vp]) {
  const page = await browser.newPage({ viewport: vp, colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  // 1. History chart touch-to-scrub & Brew this again
  await page.goto(url + "#shots");
  await page.waitForSelector("#detailChart");
  await page.waitForSelector("#brewAgainBtn");
  await page.waitForTimeout(300);

  // Switch active grinder to Lagom P80 (step 0.05) to test step snapping on Brew this again.
  await page.evaluate(async () => {
    const s = await S.api.settings.set({ grinderId: "lagom-p80" });
    applyAppSettings(s);
    // Pick a shot whose coffee differs from the current bag and has a non-step grind.
    const other = S.shots.find((x) => x.batch !== S.current?.batch) || S.shots[1] || S.shots[0];
    other.grinderSetting = "1.37";
    S.selShot = other.id;
    renderShotList();
  });
  await page.waitForTimeout(250);

  // Scrub on History #detailChart: tap, drag, check interpolated readouts & bounds, dismiss.
  await page.locator("#detailChart").scrollIntoViewIfNeeded();
  const detailBox = await page.locator("#detailChart").boundingBox();
  assert(detailBox && detailBox.width > 100, `${label}: #detailChart must be laid out`);
  assert(
    await page.locator("#detailChart").evaluate((c) => c.classList.contains("scrubbable")),
    `${label}: #detailChart must be scrubbable`,
  );
  await page.mouse.click(detailBox.x + detailBox.width * 0.35, detailBox.y + detailBox.height * 0.5);
  const detailTip = page.locator("#shotDetail .chart-scrub");
  await detailTip.waitFor({ state: "visible" });
  const t1 = Number(await detailTip.getAttribute("data-scrub-t"));
  const tipText1 = await detailTip.textContent();
  assert(Number.isFinite(t1) && t1 > 0, `${label}: scrub time should be positive, got ${t1}`);
  assert(/bar/.test(tipText1) && /ml\/s/.test(tipText1) && /g/.test(tipText1) && /°C/.test(tipText1), `${label}: scrub readout missing telemetry: ${tipText1}`);
  assert(/\//.test(tipText1), `${label}: scrub readout should show targets: ${tipText1}`);

  // Drag horizontally to later time and verify readout updates and stays inside .chart-box.
  await page.mouse.move(detailBox.x + detailBox.width * 0.35, detailBox.y + detailBox.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(detailBox.x + detailBox.width * 0.72, detailBox.y + detailBox.height * 0.5, { steps: 6 });
  await page.mouse.up();
  const t2 = Number(await detailTip.getAttribute("data-scrub-t"));
  assert(t2 > t1, `${label}: dragging right should advance scrub time (${t1} -> ${t2})`);
  const tipInBounds = await page.evaluate(() => {
    const box = document.querySelector("#shotDetail .chart-box").getBoundingClientRect();
    const tip = document.querySelector("#shotDetail .chart-scrub").getBoundingClientRect();
    return tip.left >= box.left - 1 && tip.right <= box.right + 1 && tip.top >= box.top - 1;
  });
  assert(tipInBounds, `${label}: history scrub readout must stay inside .chart-box`);

  // Tapping outside dismisses the scrub readout.
  await page.locator("#shotDetail h2").click();
  await detailTip.waitFor({ state: "hidden" });

  // Brew this again: never starts a shot or calls apply, loads exact profile/bag/recipe/snapped grind.
  const targetShot = await page.evaluate(() => {
    window._brewAgainCalls = { setState: 0, apply: 0 };
    const origSet = S.api.machine.setState.bind(S.api.machine);
    const origApply = S.api.apply.bind(S.api);
    S.api.machine.setState = (...a) => { window._brewAgainCalls.setState++; return origSet(...a); };
    S.api.apply = (...a) => { window._brewAgainCalls.apply++; return origApply(...a); };
    const s = S.shots.find((x) => x.id === S.selShot);
    return {
      id: s.id,
      batch: s.batch,
      profileTitle: s.profileTitle,
      doseG: s.doseG,
      targetYieldG: s.targetYieldG,
      tempC: s.profile?.steps?.[0]?.temperature,
    };
  });
  await page.locator("#brewAgainBtn").scrollIntoViewIfNeeded();
  await page.click("#brewAgainBtn");
  await page.waitForFunction(() => location.hash === "#brew");
  await page.waitForTimeout(250);

  const afterBrewAgain = await page.evaluate(() => ({
    calls: window._brewAgainCalls,
    state: S.snap?.state?.state,
    loaded: S.loaded,
    batch: S.current?.batch,
    next: S.next,
    toast: document.querySelector("#toast")?.textContent || "",
    grindVal: document.querySelector("#grindInput")?.value,
  }));
  assert.equal(afterBrewAgain.calls.setState, 0, `${label}: Brew this again must never start or control the machine`);
  assert.equal(afterBrewAgain.calls.apply, 0, `${label}: Brew this again must only populate next-shot draft`);
  assert.equal(afterBrewAgain.state, "idle", `${label}: machine must stay idle`);
  assert.equal(afterBrewAgain.loaded, false, `${label}: draft should remain unloaded until Load/Espresso`);
  assert.equal(afterBrewAgain.batch, targetShot.batch, `${label}: should select the shot's bag`);
  assert.equal(afterBrewAgain.next.profileTitle, targetShot.profileTitle, `${label}: should restore exact profile`);
  assert.equal(afterBrewAgain.next.doseG, targetShot.doseG, `${label}: should restore dose`);
  assert.equal(afterBrewAgain.next.yieldG, targetShot.targetYieldG, `${label}: should restore target yield`);
  assert.equal(afterBrewAgain.next.tempC, targetShot.tempC, `${label}: should restore temperature`);
  assert.equal(afterBrewAgain.grindVal, "1.35", `${label}: grind should snap to Lagom P80 0.05 step`);
  assert(afterBrewAgain.toast.includes("Ready in next shot"), `${label}: expected clear confirmation toast, got "${afterBrewAgain.toast}"`);

  // 2. Inline bean-dosing meter on Brew screen (under, ready, over, heavy vessel, zero overflow)
  const doseCheck = async (weight, expectStatus, expectSub) => {
    const res = await page.evaluate((w) => {
      S.scale = { connected: true, weight: w, batteryLevel: 84 };
      renderReadouts();
      const tile = document.querySelector(".scale-tile");
      const main = document.querySelector(".scale-reading .num")?.textContent || "";
      const sub = document.querySelector(".scale-reading .scale-sub")?.textContent || "";
      const barHidden = document.querySelector(".dose-meter")?.hidden;
      return { status: tile?.dataset.dose ?? null, main, sub, barHidden, sw: document.documentElement.scrollWidth, iw: innerWidth };
    }, weight);
    assert.equal(res.status, expectStatus, `${label}: weight ${weight} status`);
    assert(res.sub.includes(expectSub), `${label}: weight ${weight} sub "${res.sub}" should include "${expectSub}"`);
    assert.equal(res.barHidden, !expectStatus, `${label}: weight ${weight} bar visibility`);
    assert(res.sw <= res.iw, `${label}: no horizontal overflow during dosing (${res.sw} > ${res.iw})`);
  };
  await doseCheck(0.0, null, "Scale");
  await doseCheck(16.4, "add", "Add");
  await doseCheck(targetShot.doseG, "ready", "Dose ready");
  await doseCheck(targetShot.doseG + 0.4, "remove", "Remove 0.4 g");
  await doseCheck(targetShot.doseG * 2, null, "Scale");
  await doseCheck(0.0, null, "Scale");

  // 3. Live pour has zero scrub; After-Shot chart supports tap/drag scrub + dismissal.
  await page.evaluate(() => { S.scale = { connected: true, weight: 0, batteryLevel: 84 }; renderReadouts(); });
  await page.click('[data-run="espresso"]');
  await page.waitForTimeout(1200);
  const duringPour = await page.evaluate(() => ({
    scrubbable: document.querySelector("#liveChart")?.classList.contains("scrubbable"),
    tipVisible: !!document.querySelector(".live-col .chart-scrub:not([hidden])"),
  }));
  assert.equal(duringPour.scrubbable, false, `${label}: live pour chart must not be scrubbable`);
  assert.equal(duringPour.tipVisible, false, `${label}: no scrub overlay during live pour`);

  await page.waitForSelector("#afterShot:not([hidden])", { timeout: 25000 });
  await page.waitForTimeout(400);
  await page.locator("#liveChart").scrollIntoViewIfNeeded();
  const liveBox = await page.locator("#liveChart").boundingBox();
  assert(liveBox && liveBox.width > 100, `${label}: after-shot #liveChart must be laid out`);
  assert(
    await page.locator("#liveChart").evaluate((c) => c.classList.contains("scrubbable")),
    `${label}: after-shot #liveChart must be scrubbable`,
  );
  await page.mouse.click(liveBox.x + liveBox.width * 0.45, liveBox.y + liveBox.height * 0.5);
  const afterTip = page.locator(".live-col .chart-scrub");
  await afterTip.waitFor({ state: "visible" });
  const afterText = await afterTip.textContent();
  assert(/bar/.test(afterText) && /ml\/s/.test(afterText) && /g/.test(afterText) && /°C/.test(afterText), `${label}: after-shot scrub missing telemetry: ${afterText}`);
  await page.locator("#afterResult").click();
  await afterTip.waitFor({ state: "hidden" });

  // Also verify compact tablet after-shot scrub fits without overflow at 1005x552.
  if (vp.width >= 1000) {
    await page.setViewportSize({ width: 1005, height: 552 });
    await page.waitForTimeout(300);
    const compactBox = await page.locator("#liveChart").boundingBox();
    await page.mouse.click(compactBox.x + compactBox.width * 0.5, compactBox.y + compactBox.height * 0.5);
    await afterTip.waitFor({ state: "visible" });
    const compactOk = await page.evaluate(() => {
      const tip = document.querySelector(".live-col .chart-scrub");
      return tip.classList.contains("compact-scrub") && document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
    });
    assert(compactOk, "1005x552: compact after-shot scrub must stay within tablet viewport");
  }

  assert.deepEqual(errors, [], `${label}: page errors: ${errors.join("; ")}`);
  await page.close();
  console.log(`${label} (${built ? "built" : "source"}): scrub, Brew this again, and dosing meter ok`);
}

async function checkLiveScaleDosing(browser) {
  const port = 18080 + Math.floor(Math.random() * 1000);
  const mock = spawn("npx", ["tsx", "dev/mock-decaid.ts"], {
    cwd: root,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mock-decaid timed out")), 15000);
    mock.stdout.on("data", (d) => {
      if (String(d).includes(`localhost:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    mock.on("exit", (code) => { clearTimeout(timer); reject(new Error(`mock-decaid exited ${code}`)); });
  });

  // Seed one open bag in mock-decaid so Brew immediately gets a real recipe with target doseG.
  const bean = await fetch(`http://127.0.0.1:${port}/api/v1/beans`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ roaster: "ONA", name: "Live Dosing Test", country: "Colombia", processing: "Washed" }),
  }).then((r) => r.json());
  await fetch(`http://127.0.0.1:${port}/api/v1/beans/${bean.id}/batches`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ roastLevel: "medium", weight: 250 }),
  });

  // Minimal static server for skin/
  const mime = { ".html": "text/html", ".js": "application/javascript", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
  const staticSrv = http.createServer((req, res) => {
    const clean = (req.url || "/").split("?")[0];
    const file = path.join(root, "skin", clean === "/" ? "index.html" : clean.slice(1));
    if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => staticSrv.listen(0, "127.0.0.1", r));
  const skinPort = staticSrv.address().port;

  try {
    const page = await browser.newPage({ viewport: { width: 1340, height: 800 }, colorScheme: "dark" });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${skinPort}/?decaid=http://127.0.0.1:${port}&full#brew`);
    await page.waitForSelector(".scale-tile");
    await page.waitForFunction(() => !!S.next?.doseG && S.scale.connected === true, { timeout: 15000 });
    const targetDose = await page.evaluate(() => S.next.doseG);

    const postScale = (body) =>
      fetch(`http://127.0.0.1:${port}/dev/scale`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    await postScale({ weight: targetDose - 1.2 });
    await page.waitForFunction(() => document.querySelector(".scale-tile")?.dataset.dose === "add", { timeout: 5000 });
    const addText = await page.textContent(".scale-reading");
    assert(addText.includes("Add 1.2 g"), `live dosing under target: ${addText}`);

    await postScale({ weight: targetDose });
    await page.waitForFunction(() => document.querySelector(".scale-tile")?.dataset.dose === "ready", { timeout: 5000 });

    await postScale({ weight: targetDose + 0.5 });
    await page.waitForFunction(() => document.querySelector(".scale-tile")?.dataset.dose === "remove", { timeout: 5000 });

    // Disconnecting scale clears stale weight and removes dosing indicator.
    await postScale({ connected: false });
    await page.waitForFunction(() => !document.querySelector(".scale-tile")?.dataset.dose && S.scale.weight === null, { timeout: 5000 });

    assert.deepEqual(errors, [], `live mode page errors: ${errors.join("; ")}`);
    await page.close();
    console.log("live mock-decaid: WebSocket dosing meter & disconnect clear ok");
  } finally {
    staticSrv.close();
    try { process.kill(-mock.pid, "SIGTERM"); } catch {}
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    const url = demoUrl();
    for (const entry of [["tablet 1340x800", { width: 1340, height: 800 }], ["phone 390x844", { width: 390, height: 844 }]]) {
      await checkDevice(browser, url, entry);
    }
    if (!built) await checkLiveScaleDosing(browser);
  } finally {
    await browser.close();
  }
})();
