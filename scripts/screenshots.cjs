// Takes the screenshots for docs/tour.md from the demo: a 1340×800 landscape tablet
// (the DE1 tablet size) and an iPhone. Ask Crema needs a server, so that one runs
// against dev/mock-decaid.ts with one of the demo's shots. Needs Playwright.
//   node scripts/screenshots.cjs            → docs/screenshots/*.png
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const { once } = require("events");
const path = require("path");

const url = "file://" + path.resolve(__dirname, "../skin/index.html") + "?demo&full";
const out = path.resolve(__dirname, "../docs/screenshots");
const fs = require("fs");
// Morning wherever this runs: shots taken overnight look odd and put Ask Crema in quiet hours.
const ahead = (9 - new Date().getUTCHours() + 36) % 24 - 12; // hours ahead of UTC, -12 to 11
const timezoneId = ahead ? `Etc/GMT${ahead > 0 ? "-" : "+"}${Math.abs(ahead)}` : "UTC"; // Etc names reverse the sign
// Where the key element sits in each screenshot (percent of the image), for the walkthrough's highlights.
const boxes = {};
async function mark(p, name, selector) {
  const vp = p.viewportSize();
  const r = await p.locator(selector).first().boundingBox();
  if (r) {
    const x = Math.max(0, r.x), y = Math.max(0, r.y);
    boxes[name] = { x: x / vp.width * 100, y: y / vp.height * 100, w: Math.max(0, Math.min(vp.width, r.x + r.width) - x) / vp.width * 100, h: Math.max(0, Math.min(vp.height, r.y + r.height) - y) / vp.height * 100 };
  }
}

// The phone's Ask Crema screen: the simulator plus the real server. The Gemini key only
// switches the screen on. Nothing is asked, so nothing is sent.
async function askCrema(b, demoShot, shot) {
  const root = path.resolve(__dirname, ".."), sim = 28080, web = 28787;
  const run = (file, env) => spawn(process.execPath, ["--import", "tsx", file],
    { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  const decaid = run("dev/mock-decaid.ts", { PORT: String(sim) });
  const server = run("server/main.ts", { PORT: String(web), HOST: "127.0.0.1", DECAID_URL: `http://127.0.0.1:${sim}`, LLM_PROVIDERS: "mock", GEMINI_API_KEY: "screenshots-only" });
  try {
    await Promise.all([decaid, server].map((child) => once(child.stdout, "data", { signal: AbortSignal.timeout(15000) })));
    const start = Date.parse(demoShot.timestamp);
    const record = {
      id: "readme", timestamp: demoShot.timestamp,
      workflow: { profile: demoShot.profile, context: { coffeeName: demoShot.coffee, coffeeRoaster: demoShot.roaster, grinderSetting: demoShot.grinderSetting, targetDoseWeight: demoShot.doseG, targetYield: demoShot.targetYieldG } },
      measurements: demoShot.points.map((x) => ({
        machine: { timestamp: new Date(start + x.t * 1000).toISOString(), pressure: x.p, flow: x.f, state: { state: "espresso", substate: x.substate ?? "pouring" } },
        scale: { weight: x.w },
      })),
      annotations: { actualDoseWeight: demoShot.doseG, actualYield: demoShot.yieldG, enjoyment: demoShot.enjoyment, extras: { crema: { review: demoShot.review } } },
    };
    const res = await fetch(`http://127.0.0.1:${sim}/dev/shots/seed`, { method: "POST", body: JSON.stringify({ shots: [record] }) });
    if (!res.ok) throw new Error(`could not seed the simulator: ${res.status}`);
    const p = await b.newPage({ viewport: { width: 390, height: 844 }, timezoneId, deviceScaleFactor: 2, colorScheme: "light", isMobile: true, hasTouch: true });
    await p.goto(`http://localhost:${web}/`);
    const ask = p.frameLocator("#askFrame");
    await ask.locator("#latest").click();
    await ask.locator("#cards").getByText(demoShot.coffee).first().waitFor();
    await p.locator("#toast").waitFor({ state: "hidden" });
    await p.waitForTimeout(800);
    await shot(p, "phone-ask");
    await p.close();
  } finally { decaid.kill(); server.kill(); }
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  // Without this, Linux rounds letter widths, so text spaces unevenly and some of it is cut off.
  const b = await chromium.launch({ args: ["--font-render-hinting=none"] });
  const tablet = await b.newPage({ viewport: { width: 1340, height: 800 }, timezoneId, colorScheme: "dark" });
  const shot = async (p, name, full = false) => {
    await p.evaluate(() => document.fonts.ready);
    return p.screenshot({ path: `${out}/${name}.png`, fullPage: full });
  };

  await tablet.goto(url + "#brew"); await tablet.waitForTimeout(1200);
  await shot(tablet, "tablet-home"); await mark(tablet, "tablet-home", "#nextShot");
  await tablet.click('[data-run="espresso"]'); await tablet.waitForTimeout(4200);
  await shot(tablet, "tablet-pulling"); await mark(tablet, "tablet-pulling", ".live-col > .panel");
  await tablet.waitForSelector("#afterShot:not([hidden])", { timeout: 30000 });
  await tablet.click('#sb [data-v="-1"]'); await tablet.click('#bd [data-v="0"]'); await tablet.locator('#afterStars > span:not(.stars-fill) i[data-n="4"]').click({ position: { x: 24, y: 14 } }); await tablet.click("#reviewShot");
  await tablet.waitForTimeout(800);
  // Start the panel at the taste scales, not partway through a label.
  await tablet.evaluate(() => { const p = document.querySelector("#afterShot"); p.scrollTop += document.querySelector("#tasteControls").getBoundingClientRect().top - p.getBoundingClientRect().top - 10; });
  await shot(tablet, "tablet-after-shot"); await mark(tablet, "tablet-after-shot", "#afterShot");
  await tablet.click('[data-presets="steam"]'); await tablet.click('[data-preset="steam:2"]'); await tablet.click('[data-run="steam"]'); await tablet.waitForTimeout(6200);
  await shot(tablet, "tablet-steam"); await mark(tablet, "tablet-steam", "#opCard");
  await tablet.click("#opStop"); await tablet.waitForTimeout(500);
  for (const v of ["profiles", "shelf", "settings"]) {
    await tablet.goto(url + "#" + v); await tablet.waitForTimeout(1200);
    await shot(tablet, `tablet-${v}`);
    await mark(tablet, `tablet-${v}`, { profiles: "#recommended > .panel", shelf: ".bean-card", settings: "#settings > .panel" }[v]);
  }
  await tablet.goto(url + "#shots"); await tablet.waitForTimeout(900);
  await tablet.click("[data-cmp]:not([disabled]) >> nth=1"); await tablet.waitForTimeout(500);
  await shot(tablet, "tablet-shots"); await mark(tablet, "tablet-shots", "#shotDetail .chart-box");
  // Review a shot from the demo's history: it has the step-by-step recording a review grades.
  await tablet.click("[data-cmp]:checked"); await tablet.click("[data-open] >> nth=1");
  await tablet.click('#detailSb [data-v="-1"]'); await tablet.click('#detailBody [data-v="0"]');
  await tablet.click("#reviewDetail"); await tablet.waitForSelector("#detailReview .coach-review");
  const reviewed = await tablet.evaluate(() => S.shots.find((x) => x.id === S.selShot));
  await tablet.evaluate(() => { const d = document.querySelector("#shotDetail"); d.scrollTop += document.querySelector("#reviewDetail").getBoundingClientRect().top - d.getBoundingClientRect().top - 12; });
  await tablet.waitForTimeout(500);
  await shot(tablet, "tablet-review"); await mark(tablet, "tablet-review", "#detailReview .coach-review");
  await tablet.goto(url + "#add"); await tablet.waitForTimeout(400);
  await tablet.click("#mode-describe"); await tablet.fill("#describeInput", "ONA La Fincona"); await tablet.click("#identifyBtn");
  await tablet.waitForSelector("#saveBean", { timeout: 10000 });
  await shot(tablet, "tablet-add-coffee"); await mark(tablet, "tablet-add-coffee", "#reviewPanel");

  const phone = await b.newPage({ viewport: { width: 390, height: 844 }, timezoneId, deviceScaleFactor: 2, colorScheme: "light", isMobile: true, hasTouch: true });
  await phone.goto(url + "#brew"); await phone.waitForTimeout(1200);
  await shot(phone, "phone-home");
  await phone.click('[data-run="espresso"]'); await phone.waitForTimeout(3000);
  await shot(phone, "phone-pulling");
  await phone.waitForSelector("#afterShot:not([hidden])", { timeout: 30000 });
  await phone.waitForTimeout(800); // the pour screen fades out first
  await shot(phone, "phone-after-shot");
  await phone.goto(url + "#shelf"); await phone.waitForTimeout(900);
  await shot(phone, "phone-shelf");
  await phone.goto(url + "#profiles"); await phone.waitForTimeout(1200);
  await shot(phone, "phone-profiles");
  await askCrema(b, reviewed, shot);
  // One after-shot home screen per theme, for the tour and walkthrough.
  for (const skin of ["verde", "crema", "rosso", "acciaio", "nordic", "notte", "cobalto"]) {
    const p = await b.newPage({ viewport: { width: 1340, height: 800 }, timezoneId, deviceScaleFactor: 0.5, colorScheme: "dark" });
    await p.addInitScript((s) => { window.CREMA_SKIN = s; }, skin);
    await p.goto(url + "#brew"); await p.waitForTimeout(900);
    await p.click('[data-run="espresso"]'); await p.waitForSelector("#afterShot:not([hidden])", { timeout: 30000 }); await p.waitForTimeout(300);
    await shot(p, `theme-${skin}`);
    await p.close();
  }
  fs.writeFileSync(`${out}/boxes.json`, JSON.stringify(boxes, null, 1));
  await b.close();
  console.log(`screenshots written to ${out}`);
})();
