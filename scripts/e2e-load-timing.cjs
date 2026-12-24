// When a recipe reaches the machine, against the local simulator. Simulator only: it
// starts and stops the machine, so never point it at a real one. Needs Playwright.
//
//   node scripts/e2e-load-timing.cjs [--shots dir]
//
// It checks that a recipe loaded during a shot, or just after one, never takes over that
// shot's record, however the load was asked for; that a machine with group-head controls
// says when the recipe on screen isn't the one it would pour; and that a recipe with
// numbers outside the limits is refused.
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const BASE = 26500 + Math.floor(Math.random() * 1000), SKIN = BASE + 2001;
const shotsDir = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

let failed = false;
const check = (ok, label, detail = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || detail === "" ? "" : ` (${detail})`}`); if (!ok) failed = true; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 12000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return true; return false; };

const mocks = [];
async function simulator(port, env = {}) {
  const mock = spawn("npx", ["tsx", "dev/mock-decaid.ts"], { cwd: root, env: { ...process.env, PORT: String(port), ...env }, stdio: ["ignore", "pipe", "inherit"], detached: true });
  mocks.push(mock);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("mock-decaid did not start")), 30000);
    mock.stdout.on("data", (d) => { if (String(d).includes("mock-decaid on")) { clearTimeout(t); resolve(); } });
  });
  const api = async (method, p, body) => (await fetch(`http://localhost:${port}${p}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })).json();
  for (const name of ["Alpha", "Beta"]) {
    const bean = await api("POST", "/api/v1/beans", { name, roaster: "Test Roasters" });
    await api("POST", `/api/v1/beans/${bean.id}/batches`, { weight: 250 });
  }
  const latest = async () => (await api("GET", "/api/v1/shots?limit=1")).items[0];
  return {
    port, api, latest,
    onMachine: async () => (await api("GET", "/api/v1/workflow")).context.coffeeName,
    state: async () => (await api("GET", "/api/v1/machine/state")).state.state,
    press: () => api("POST", "/dev/machine/press", { state: "espresso" }),
    stop: () => api("PUT", "/api/v1/machine/state/idle"),
    // The shot saved after `id`, once it is there.
    savedAfter: async (id) => { await until(async () => (await latest()).id !== id); return latest(); },
  };
}
const server = http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname, file = path.join(root, "skin", p === "/" ? "index.html" : p);
  if (!file.startsWith(path.join(root, "skin")) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": { ".html": "text/html", ".js": "text/javascript", ".svg": "image/svg+xml" }[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});

(async () => {
  let browser;
  const errs = [];
  try {
    const [sim, quiet] = await Promise.all([simulator(BASE), simulator(BASE + 1000, { MOCK_SHOT_STATE: "0" }), new Promise((r) => server.listen(SKIN, r))]);
    browser = await chromium.launch();
    const open = async (m, viewport = { width: 1340, height: 800 }, context) => {
      const p = await (context ?? await browser.newContext({ viewport })).newPage();
      p.on("pageerror", (e) => errs.push(e.message));
      await p.goto(`http://localhost:${SKIN}/?full&decaid=http://localhost:${m.port}#brew`);
      await p.waitForFunction(() => typeof S !== "undefined" && S.presets && S.shelfLoaded && S.snap && S.next && S.machineInfo, null, { timeout: 20000 });
      return p;
    };
    const snap = (p, name) => shotsDir && p.screenshot({ path: path.join(shotsDir, `${name}.png`) });
    const choose = (p, name) => p.evaluate((n) => selectBean(S.shelf.find((b) => b.info.name.value === n).key, { quiet: true }), name);
    const loaded = (p) => p.waitForFunction(() => S.loaded && !S.heldLoad, null, { timeout: 15000 }).then(() => true, () => false);
    const pouring = (p) => p.waitForFunction(() => S.snap?.state?.state === "espresso", null, { timeout: 10000 });
    const stopped = (p) => p.waitForFunction(() => S.snap && S.snap.state.state !== "espresso", null, { timeout: 10000 });
    // A pour long enough to be saved, then stopped. Returns the shot that was newest before it.
    const pour = async (m, p, ms = 1500) => { const before = (await m.latest()).id; await m.press(); await pouring(p); await sleep(ms); return before; };
    const under = async (m, before) => (await m.savedAfter(before)).workflow.context.coffeeName;
    const loadText = (p) => p.textContent("#loadBtn");

    const page = await open(sim);
    await choose(page, "Alpha"); await page.evaluate(() => loadOntoMachine(true)); await loaded(page);

    // ---- 1. a finished shot keeps its own coffee ----
    let before = await pour(sim, page);
    await choose(page, "Beta"); await page.evaluate(() => loadOntoMachine(true));
    await sim.stop(); await stopped(page); await sleep(400);
    check(/Loads in a few seconds/.test(await loadText(page)) && await sim.onMachine() === "Alpha", "after the shot, the held load still waits, and the button says so", `${await loadText(page)} / ${await sim.onMachine()}`);
    await snap(page, "waiting");
    let coffee = await under(sim, before);
    check(coffee === "Alpha", "a recipe chosen during a shot doesn't take over that shot", coffee);
    check(await loaded(page) && await sim.onMachine() === "Beta", "and is loaded once the shot is saved");

    before = await pour(sim, page); await sim.stop(); await stopped(page);
    await choose(page, "Alpha"); await page.click("#loadBtn");
    const said = await page.textContent("#toast");
    coffee = await under(sim, before);
    check(coffee === "Beta" && /once the last shot is saved/.test(said), "nor does one loaded just after it", `${coffee} / ${said}`);
    check(await loaded(page) && await sim.onMachine() === "Alpha", "which is loaded a few seconds later");

    // Another shot at the group head while a load waits: both shots keep the recipe that poured them.
    await pour(sim, page); await sim.stop(); await stopped(page);
    await choose(page, "Beta"); await page.evaluate(() => loadOntoMachine(true));
    await sim.press(); await pouring(page); await sleep(5500);
    check(await sim.onMachine() === "Alpha", "a shot started while a load waits isn't written over", await sim.onMachine());
    before = (await sim.latest()).id;
    await sim.stop();
    coffee = await under(sim, before);
    const pair = (await sim.api("GET", "/api/v1/shots?limit=2")).items.map((s) => s.workflow.context.coffeeName).join(", ");
    check(pair === "Alpha, Alpha", "and both shots are filed under the coffee that was poured", pair);
    check(await loaded(page) && await sim.onMachine() === "Beta", "then the waiting recipe is loaded");

    // Espresso on the screen, needing a load first: it waits, and Stop calls it off.
    before = await pour(sim, page); await sim.stop(); await stopped(page); await choose(page, "Alpha");
    await page.click('[data-run="espresso"]'); await sleep(500);
    check(/Saving the last shot/.test(await page.textContent('[data-run="espresso"]')) && await page.isEnabled("#stopBtn") && await sim.state() === "idle", "Espresso waits for the last shot to be saved, with Stop ready", await page.textContent('[data-run="espresso"]'));
    await pouring(page);
    check(await sim.onMachine() === "Alpha" && (await sim.latest()).workflow.context.coffeeName === "Beta", "then loads its recipe and starts", `${await sim.onMachine()}, last shot ${(await sim.latest()).workflow.context.coffeeName}`);
    await sleep(1500); await page.click("#stopBtn"); await stopped(page);
    await choose(page, "Beta"); await page.waitForFunction(() => !isStarting()); await page.click('[data-run="espresso"]'); await sleep(300); await page.click("#stopBtn"); await sleep(6000);
    check(await sim.state() === "idle", "Stop during the wait means it never starts");

    // Crema opened again just after a shot, and a second screen.
    await choose(page, "Alpha"); await page.evaluate(() => loadOntoMachine(true)); await loaded(page);
    before = await pour(sim, page);
    const context = page.context();
    await page.close(); await sim.stop();
    let again = await open(sim, undefined, context);
    await choose(again, "Beta"); await again.evaluate(() => loadOntoMachine(true));
    coffee = await under(sim, before);
    check(coffee === "Alpha", "Crema opened just after a shot leaves that shot alone", coffee);
    check(await loaded(again) && await sim.onMachine() === "Beta", "and then loads");

    // ×5 straight after a coffee: written too soon, the shot would count as cleaning and be lost.
    before = await pour(sim, again); await sim.stop(); await stopped(again);
    await again.evaluate(() => { void startOp("espresso", { x5: true }); });
    coffee = await under(sim, before);
    check((await sim.latest()).id !== before && coffee === "Beta", "a ×5 flush right after a shot doesn't lose the shot", coffee);
    await again.waitForFunction(() => S.flushX5?.live, null, { timeout: 10000 }).catch(() => {});
    await again.evaluate(() => stopMachine()); await again.waitForFunction(() => !S.flushX5 && S.loaded, null, { timeout: 20000 }).catch(() => {});

    // Without Decaid's shot stream there is only the time limit.
    const old = await open(quiet);
    await choose(old, "Alpha"); await old.evaluate(() => loadOntoMachine(true)); await loaded(old);
    before = await pour(quiet, old); await quiet.stop(); await stopped(old);
    await choose(old, "Beta"); await old.evaluate(() => loadOntoMachine(true));
    coffee = await under(quiet, before);
    check(coffee === "Alpha" && await loaded(old) && await quiet.onMachine() === "Beta", "with no shot stream it waits out the time limit, then loads", `${coffee}, ${await quiet.onMachine()}`);
    await old.close();

    // ---- 2. a machine that only starts at the group head ----
    await sim.api("POST", "/dev/machine/ghc", { present: true });
    await again.close(); again = await open(sim);
    const phone = await open(sim, { width: 390, height: 844 });
    const tile = (p) => p.evaluate(() => { const b = document.querySelector('[data-run="espresso"]'), s = b.querySelector(".sub"); return { text: s.textContent, off: b.disabled, clipped: s.scrollWidth > s.clientWidth + 1, hint: document.querySelector("#chartEmpty").textContent, away: document.querySelector("#phoneAwayAction").textContent }; });
    await choose(again, "Alpha"); await again.evaluate(() => loadOntoMachine(true)); await loaded(again);
    let t = await tile(again);
    check(t.off && t.text === "Start at group head" && /^Press the espresso button on the group head/.test(t.hint), "loaded: the tile sends you to the group head, with nothing to set by hand", JSON.stringify(t));
    check(await again.evaluate(() => ["steam", "hotWater", "flush"].every((k) => document.querySelector(`[data-run="${k}"]`).disabled)), "the buttons the machine would ignore are off");
    await again.evaluate(() => { step("dose:1"); });
    t = await tile(again);
    check(t.off && t.text === "Load first" && /^Load this recipe first/.test(t.hint) && t.away === "Load first", "edited: it says to load first", JSON.stringify(t));
    for (const [width, height] of [[1340, 800], [1005, 552], [390, 844]]) {
      await again.setViewportSize({ width, height }); await sleep(250);
      t = await tile(again);
      const fits = await again.evaluate(() => document.documentElement.scrollWidth <= innerWidth && (innerWidth < 760 || document.documentElement.scrollHeight <= innerHeight + 1));
      check(t.text === "Load first" && !t.clipped && fits, `"Load first" is readable at ${width}x${height}`, JSON.stringify({ ...t, fits }));
      await snap(again, `load-first-${width}`);
    }
    await again.setViewportSize({ width: 1340, height: 800 });
    await again.click("#loadBtn"); await loaded(again);
    check((await tile(again)).text === "Start at group head", "loading it clears the warning", (await tile(again)).text);
    await choose(phone, "Beta"); await phone.evaluate(() => loadOntoMachine(true)); await loaded(phone);
    check(await until(async () => (await tile(again)).text === "Load first", 8000), "a recipe loaded from another screen brings it back within seconds", (await tile(again)).text);
    await phone.evaluate(() => { step("dose:1"); location.hash = "#shelf"; });
    await phone.waitForSelector("#phoneAwayAction", { state: "visible" });
    check(await phone.textContent("#phoneAwayAction") === "Load first" && await phone.isDisabled("#phoneAwayAction"), "the phone's button says so away from Brew", await phone.textContent("#phoneAwayAction"));
    await snap(phone, "load-first-phone-shelf");
    await sim.api("POST", "/dev/machine/ghc", { present: false });
    await again.reload(); await again.waitForFunction(() => S.presets && S.next && S.snap && S.machineInfo && S.shelfLoaded);
    check(await again.isEnabled('[data-run="espresso"]'), "a machine without group-head controls still starts from the screen");
    await again.evaluate(() => { S.ghc = true; renderControls(); });
    check(await again.isDisabled('[data-run="espresso"]'), "and the switch in Settings still turns that off");
    await again.evaluate(() => { S.ghc = false; renderControls(); });

    // ---- 3. numbers no recipe should have ----
    await choose(again, "Alpha"); await again.evaluate(() => loadOntoMachine(true)); await loaded(again);
    const temp = async () => Number((await sim.api("GET", "/api/v1/workflow")).profile.steps[0].temperature);
    const good = await temp();
    await again.evaluate(() => { S.next.tempC = 201; S.loaded = false; renderNextShot(); });
    await again.click("#loadBtn");
    await again.waitForFunction(() => /201 °C, outside 60 to 100 °C/.test(document.querySelector("#toast").textContent), null, { timeout: 5000 }).catch(() => {});
    check(await temp() === good && /Not loaded: the temperature is 201 °C, outside 60 to 100 °C/.test(await again.textContent("#toast")), "a 201 °C recipe isn't loaded, and it says why", `${await temp()} °C / ${await again.textContent("#toast")}`);
    await snap(again, "refused");
    check(await again.evaluate(() => S.api.apply(null, { ...S.next, tempC: 201 }).then(() => "written", (e) => e.message)) !== "written" && await temp() === good, "the last step before the machine refuses it too");
    await again.evaluate(() => step("temp:-1"));
    check(await again.evaluate(() => S.next.tempC) === 100, "one tap on the value brings it into range");
    // Saved before there were limits: picked again, it is worked out again.
    const bean = await again.evaluate(() => S.shelf.find((b) => b.info.name.value === "Beta").id);
    const keys = await sim.api("GET", "/api/v1/store/crema"), key = keys.find((k) => k.includes(bean));
    const record = await sim.api("GET", `/api/v1/store/crema/${encodeURIComponent(key)}`);
    await sim.api("POST", `/api/v1/store/crema/${encodeURIComponent(key)}`, { ...record, recipe: { ...record.recipe, tempC: 201 } });
    await again.reload(); await again.waitForFunction(() => S.shelfLoaded && S.next && S.snap);
    await choose(again, "Beta");
    const healed = await again.evaluate(() => S.next.tempC);
    check(healed >= 60 && healed <= 100, "a saved recommendation with such a number is replaced when the coffee is picked", healed);
  } catch (e) {
    check(false, e.message.split("\n").slice(0, 3).join(" "));
  }
  check(!errs.length, `no page errors${errs.length ? `: ${errs.join(" | ")}` : ""}`);
  await browser?.close(); server.close();
  for (const m of mocks) try { process.kill(-m.pid, "SIGTERM"); } catch {}
  process.exit(failed ? 1 : 0);
})();
