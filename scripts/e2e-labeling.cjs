// Exercise the offline labeler with synthetic shots and no model or machine calls.
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { resolve, join } = require("node:path");
const { chromium } = require("playwright");

const root = resolve(__dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "crema-labeling-e2e-"));
let server, browser;
async function stop() {
  if (server && server.exitCode == null && server.signalCode == null) {
    const closed = once(server, "exit");
    server.kill("SIGTERM");
    await closed;
  }
}
async function start() {
  server = spawn(process.execPath, ["--import", "tsx", "evals/label/server.ts", "--data", dir, "--port", "0"], { cwd: root });
  const output = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Label server did not start")), 12_000);
    server.once("exit", code => { clearTimeout(timeout); reject(new Error(`Label server exited (${code})`)); });
    server.stdout.once("data", data => { clearTimeout(timeout); resolve(String(data)); });
  });
  return output.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
}

(async () => {
  try {
    execFileSync(process.execPath, ["--import", "tsx", "evals/label/fixtures/prepare.ts", dir], { cwd: root });
    let url = await start();
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => { assert.equal(new URL(request.url()).origin, url); });
    await page.goto(url);
    await page.getByText("Shot 1 of 3").waitFor();
    assert.equal(await page.locator(".card:visible").count(), 5);
    const initial = await (await page.request.get(`${url}/api/session`)).json();
    assert.equal(JSON.stringify(initial).includes("fixture-terra"), false);
    const card = page.locator("#review-A");
    await card.getByRole("button", { name: "Thumbs up" }).click();
    await card.getByText("Quick tags").click();
    await card.getByRole("button", { name: "Good insight" }).click();
    await card.getByLabel("Note for review A").fill("Useful fixture analogy");
    await page.getByLabel("Note about this shot").fill("Synthetic tasting comment");
    await page.getByRole("button", { name: "Prefer review A" }).click();
    await page.getByRole("button", { name: "Save & reveal" }).click();
    await page.getByText("Labels saved", { exact: true }).waitFor();
    assert.equal(await page.locator(".card .model").count(), 5);
    await page.getByRole("button", { name: "Dark theme", exact: true }).click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    await page.setViewportSize({ width: 1005, height: 552 });
    assert.equal(await page.locator(".card:visible").count(), 5);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.locator(".card:visible").count(), 1);
    await page.getByRole("tab", { name: "Review E" }).click();
    assert.equal(await page.locator("#review-E").isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), true);
    await page.keyboard.press("ArrowRight");
    await page.getByText("Shot 2 of 3").waitFor();
    assert.equal(await page.locator(".model").count(), 0);
    await page.getByRole("button", { name: "Skip", exact: true }).click();
    await page.getByText("Shot 3 of 3").waitFor();
    await page.getByLabel("Note about this shot").fill("Resumable draft");
    await page.getByText("Autosaved", { exact: true }).waitFor();
    await stop();
    url = await start();
    await page.goto(url);
    await page.getByText("Shot 3 of 3").waitFor();
    assert.equal(await page.getByLabel("Note about this shot").inputValue(), "Resumable draft");
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.getByText("Change undone", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("Note about this shot").inputValue(), "");
    await page.getByRole("button", { name: "Summary", exact: true }).click();
    await page.getByText("1 of 3 labeled · 1 skipped", { exact: true }).waitFor();
    await page.getByText("Review · Useful fixture analogy", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Export labels" }).click();
    await page.getByText(/Exported 1 shots and 4 preference pairs/).waitFor();
    const exported = JSON.parse(readFileSync(join(dir, "human-labels.v1.json")));
    assert.equal(exported.version, 1);
    assert.equal(exported.preferences.length, 4);
    assert.equal(exported.shots[0].note, "Synthetic tasting comment");
    assert.deepEqual(errors, []);
    console.log("Labeling flow passed at desktop, tablet and phone widths");
  } finally {
    await browser?.close();
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
