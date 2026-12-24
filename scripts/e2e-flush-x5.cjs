// The ×5 flush, against the local simulator and then the demo. Simulators only: it
// starts and stops the machine, so never point it at a real one. Needs Playwright.
//
//   node scripts/e2e-flush-x5.cjs [--shots dir]
//
// It checks that ×5 loads Decaid's cleaning profile and never starts it by itself on a
// machine with group-head controls; that the coffee's recipe comes back after a full
// run, a stop, a cancel, a reload and a page that was closed; that the run never lands
// in the shot history, not even when a recipe is loaded right after it; and that a
// hidden or missing profile is handled.
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const MOCK = 22500 + Math.floor(Math.random() * 1000), SKIN = MOCK + 1001;
const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = false;
const check = (ok, label, detail = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || !detail ? "" : ` (${detail})`}`); if (!ok) failed = true; };
const mock = spawn("npx", ["tsx", "dev/mock-decaid.ts"], { cwd: root, env: { ...process.env, PORT: String(MOCK), MOCK_GHC: "1" }, stdio: ["ignore", "pipe", "inherit"], detached: true });
const ready = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("mock-decaid did not start")), 30000);
  mock.stdout.on("data", (d) => { if (String(d).includes("mock-decaid on")) { clearTimeout(t); resolve(); } });
});
const server = http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname, file = path.join(root, "skin", p === "/" ? "index.html" : p);
  if (!file.startsWith(path.join(root, "skin")) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": { ".html": "text/html", ".js": "text/javascript", ".svg": "image/svg+xml" }[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});

const api = async (method, p, body) => (await fetch(`http://localhost:${MOCK}${p}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })).json();
const workflow = () => api("GET", "/api/v1/workflow");
const total = async () => (await api("GET", "/api/v1/shots?limit=1")).total;
const groupHead = () => api("POST", "/dev/machine/press", { state: "espresso" });
const fitGroupHead = async (page, present) => { await api("POST", "/dev/machine/ghc", { present }); await page.evaluate(() => readMachineInfo()); };
const machine = async () => (await api("GET", "/api/v1/machine/state")).state.state;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if (await fn()) return true; return false; };
const X5 = "Cleaning/Forward Flush x5";

(async () => {
  let browser;
  const errs = [];
  try {
    await ready;
    await new Promise((r) => server.listen(SKIN, r));
    browser = await chromium.launch();
    const newPage = async (viewport = { width: 1340, height: 800 }) => {
      const p = await (await browser.newContext({ viewport })).newPage();
      p.on("pageerror", (e) => errs.push(e.message));
      return p;
    };
    const url = `http://localhost:${SKIN}/?full&decaid=http://localhost:${MOCK}`;
    const booted = (p) => p.waitForFunction(() => typeof S !== "undefined" && S.presets && S.shelfLoaded && S.snap && S.machineInfo, null, { timeout: 15000 });
    const shot = (p, name) => shots && p.screenshot({ path: path.join(shots, `${name}.png`) });
    let page = await newPage();

    // Someone who has edited their presets already: ×5 must reach them too.
    await api("POST", "/api/v1/store/crema/presets", { steam: [{ label: "Milk", seconds: 20 }], water: [{ label: "Tea", ml: 200 }], flush: [{ label: "Quick", seconds: 2 }, { label: "Long", seconds: 6 }], selected: { steam: 0, water: 0, flush: 1 } });
    await page.goto(`${url}#add`); await booted(page);
    await page.evaluate(() => setMode("manual"));
    await page.fill("#mRoaster", "Test Roasters"); await page.fill("#mName", "Flush Test");
    await page.selectOption("#mProcess", "Natural"); await page.selectOption("#mRoast", "light");
    await page.click("#identifyBtn"); await page.click("#saveBean");
    await page.waitForFunction(() => S.current?.info.name.value === "Flush Test" && S.next, null, { timeout: 15000 });
    await page.evaluate(() => { location.hash = "#brew"; });
    await page.click("#loadBtn"); await page.waitForFunction(() => S.loaded);
    const coffee = await workflow(), shotsBefore = await total();
    const same = async () => { const w = await workflow(); return JSON.stringify(w.profile) === JSON.stringify(coffee.profile) && w.context.targetYield === coffee.context.targetYield && w.context.beanBatchId === coffee.context.beanBatchId; };
    const isX5 = async () => { const w = await workflow(); return w.profile.title === X5 && w.context.targetYield === 0; };
    const pickX5 = async (p = page) => { await p.click('[data-presets="flush"]'); await p.click("#flushX5"); };
    const back = (p = page) => p.waitForFunction(() => !S.flushX5 && S.loaded, null, { timeout: 20000 }).then(() => true, () => false);

    // 1. The menu, and a machine with group-head controls (the simulator reports them).
    await page.click('[data-presets="flush"]');
    const menu = await page.evaluate(() => [...document.querySelectorAll("#sheet .preset-choice")].map((b) => b.textContent));
    check(menu.length === 3 && /Quick/.test(menu[0]) && /^×5.*Blind basket/.test(menu[2]), "the Flush menu has ×5 after the saved presets, and says it needs a blind basket", menu.join(" | "));
    await shot(page, "menu");
    await page.click("#flushX5");
    await page.waitForSelector("#x5Cancel");
    check(await isX5() && (await machine()) === "idle", "×5 loads the cleaning profile with no yield target, and waits for the group head");
    check(/blind basket/.test(await page.textContent("#x5Banner")) && /group head/.test(await page.textContent("#x5Banner")) && !(await page.$("#x5Start")), "the banner says to use a blind basket and press espresso on the group head", await page.textContent("#x5Banner"));
    check(await page.evaluate(() => S.presets.selected.flush === 1) && (await api("GET", "/api/v1/store/crema/presets")).flush.length === 2, "the plain Flush button keeps its preset");
    await shot(page, "loaded");
    for (const [width, height] of [[1005, 552], [1340, 800]]) {
      await page.setViewportSize({ width, height }); await sleep(200);
      const seen = await page.evaluate(() => ["#x5Cancel", "#stopBtn"].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.width > 0 && r.top >= 0 && r.bottom <= innerHeight && r.right <= innerWidth; }));
      if (width === 1005) await shot(page, "loaded-small");
      check(seen.every(Boolean), `at ${width}x${height} the banner's Cancel and Stop are both in view`, seen.join(", "));
    }
    await page.evaluate(() => window.dispatchEvent(new Event("focus"))); await sleep(700);
    check(await isX5() && !/another recipe/.test(await page.textContent("#toast")), "the periodic check leaves it alone");

    // 2. Cancel.
    await page.click("#x5Cancel");
    check(await back() && await same(), "Cancel puts the coffee's recipe back, loaded");

    // 3. A run from the group head, with a reload in the middle.
    await pickX5(); await page.waitForSelector("#x5Cancel"); await groupHead();
    await page.waitForFunction(() => S.flushX5?.live, null, { timeout: 5000 });
    await sleep(500);
    const running = await page.evaluate(() => ({ overlay: !document.querySelector("#opOverlay").hidden, text: document.querySelector("#opCard").textContent, pouring: document.body.classList.contains("pouring"), status: document.querySelector("#status").textContent }));
    check(running.overlay && /Flushing ×5/.test(running.text) && /1 of 5/.test(running.text) && !running.pouring && /Flushing ×5/.test(running.status), "it shows as a flush, not as a shot", JSON.stringify(running));
    await shot(page, "running");
    for (let i = 0; i < 2; i++) await api("PUT", "/api/v1/machine/state/skipStep");
    await page.reload(); await booted(page);
    check(await page.waitForFunction(() => S.flushX5?.live && /2 of 5/.test(document.querySelector("#opCard").textContent) && !document.body.classList.contains("pouring"), null, { timeout: 8000 }).then(() => true, () => false), "after a reload mid-run it is still a flush, on the right pulse", await page.textContent("#opCard"));
    for (let i = 0; i < 6; i++) await api("PUT", "/api/v1/machine/state/skipStep");
    await page.waitForFunction(() => /5 of 5/.test(document.querySelector("#opCard").textContent), null, { timeout: 5000 });
    check(await until(async () => (await machine()) === "idle", 20000), "it ends by itself after the fifth pulse");
    await sleep(1500);
    check(await isX5() && /Putting your recipe back/.test(await page.textContent("#alerts")), "the recipe waits until Decaid has closed the run");
    await shot(page, "restoring");
    check(await back() && await same(), "then the coffee's recipe goes back");
    check(await page.isHidden("#afterShot") && (await total()) === shotsBefore, "no shot is saved and nothing asks for a rating", `${await total()} shots, ${shotsBefore} before`);
    check(!(await api("GET", "/api/v1/store/crema/flushX5")).armedAt, "and the record is cleared");

    // 4. Stop, with a different recipe loaded the moment it ends.
    await pickX5(); await page.waitForSelector("#x5Cancel"); await groupHead();
    await page.waitForFunction(() => S.flushX5?.live); await sleep(1500);
    await page.click("#opStop"); await page.waitForFunction(() => !S.flushX5?.live);
    await page.evaluate(() => { step("dose:1"); void loadOntoMachine(); });
    await sleep(1500);
    check(await isX5(), "a recipe loaded right after a stop waits too");
    check(await back(), "and is loaded in the old one's place");
    const w4 = await workflow();
    check(w4.context.targetDoseWeight === coffee.context.targetDoseWeight + 0.5 && w4.context.targetYield === coffee.context.targetYield, "with its own numbers", JSON.stringify(w4.context));
    await sleep(4500);
    check((await total()) === shotsBefore, "the stopped flush isn't filed as a coffee");
    await page.evaluate(() => { step("dose:-1"); return loadOntoMachine(true); });

    // 5. The page is closed during the run and opened after it.
    await pickX5(); await page.waitForSelector("#x5Cancel"); await groupHead();
    await page.waitForFunction(() => S.flushX5?.live); await sleep(1000);
    const context = page.context();
    await page.close(); await api("PUT", "/api/v1/machine/state/idle"); await sleep(500);
    page = await context.newPage(); page.on("pageerror", (e) => errs.push(e.message));
    await page.goto(`${url}#brew`); await booted(page);
    check(await back() && await same(), "a page opened after the run puts the recipe back");

    // 6. A phone sees what the tablet loaded, and can cancel it.
    await pickX5(); await page.waitForSelector("#x5Cancel");
    const phone = await newPage({ width: 390, height: 844 });
    await phone.goto(`${url}#brew`); await booted(phone);
    await phone.waitForSelector("#x5Cancel", { timeout: 8000 });
    await shot(phone, "phone-loaded");
    await phone.click("#x5Cancel");
    check(await back(phone) && await same(), "another device can cancel it");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    check(await back(), "and the first one catches up");
    await phone.close();

    // 7. Espresso pressed on the screen while it is loaded: the coffee, never the flush. The
    // machine only takes a start from a screen without group-head controls.
    await pickX5(); await page.waitForSelector("#x5Cancel");
    await fitGroupHead(page, false);
    await page.click('[data-run="espresso"]');
    await page.waitForFunction(() => S.snap?.state?.state === "espresso", null, { timeout: 8000 });
    check(await same() && await page.evaluate(() => !S.flushX5), "Espresso loads the coffee's recipe first");
    await page.evaluate(() => stopMachine());

    // 8. No group-head controls: it asks, then starts by itself; Stop during the load wins.
    await page.waitForFunction(() => !isStarting() && !shotRunning() && !shotSaving()); await sleep(500);
    const n = await total();
    await pickX5(); await page.waitForSelector("#x5Go");
    check(await same() && (await machine()) === "idle" && /blind basket/.test(await page.textContent("#sheet")), "without group-head controls it asks before loading anything");
    await shot(page, "confirm");
    await page.click("#x5Go");
    await page.waitForFunction(() => S.flushX5?.live, null, { timeout: 8000 });
    check(await isX5() && (await machine()) === "espresso", "Start runs it");
    await page.click("#opStop");
    check(await back() && await same() && (await total()) === n, "Stop ends it and the recipe goes back");
    await page.evaluate(() => { const x = S.api.machine.flushX5, load = x.load.bind(x); x.load = async () => { x.load = load; await new Promise((r) => setTimeout(r, 600)); return load(); }; });
    await pickX5(); await page.click("#x5Go"); await sleep(150); await page.evaluate(() => stopMachine());
    await sleep(1500);
    check(await back() && await same() && (await machine()) === "idle", "Stop while it is loading: it never starts, and the recipe goes back");
    await page.click('[data-run="flush"]');
    check(await until(async () => (await machine()) === "flush", 5000), "plain Flush is still a plain flush");
    await page.evaluate(() => stopMachine()); await sleep(800);

    // 9. The profile is hidden in Decaid, then gone.
    await fitGroupHead(page, true);
    await api("POST", "/dev/profiles", { title: X5, visibility: "hidden" });
    await pickX5(); await page.waitForSelector("#x5Cancel");
    check(await isX5(), "a profile hidden in Decaid still runs");
    await page.click("#x5Cancel"); await back();
    await api("POST", "/dev/profiles", { title: X5, purge: true });
    await pickX5();
    check(await page.waitForFunction(() => /isn't in Decaid's profiles/.test(document.querySelector("#toast").textContent), null, { timeout: 5000 }).then(() => true, () => false) && await same(), "a missing one says so and changes nothing");

    // 10. The demo has no group head, so its banner can start it.
    const demo = await newPage();
    await demo.goto(`http://localhost:${SKIN}/?demo&full#brew`); await booted(demo);
    await demo.evaluate(() => loadOntoMachine(true));
    const title = await demo.evaluate(() => S.api.machine.recipe().then((r) => r.profileTitle));
    await pickX5(demo); await demo.click("#x5Start");
    await demo.waitForFunction(() => S.flushX5?.live && /of 5/.test(document.querySelector("#opCard").textContent), null, { timeout: 5000 });
    await sleep(2500); await demo.click("#opStop");
    check(await back(demo) && await demo.evaluate(() => S.api.machine.recipe().then((r) => r.profileTitle)) === title && await demo.isHidden("#afterShot"), "the demo runs it and goes back to the recipe");
  } catch (e) {
    check(false, e.message.split("\n").slice(0, 3).join(" "));
  }
  check(!errs.length, `no page errors${errs.length ? `: ${errs.join(" | ")}` : ""}`);
  await browser?.close(); server.close();
  try { process.kill(-mock.pid, "SIGTERM"); } catch {}
  process.exit(failed ? 1 : 0);
})();
