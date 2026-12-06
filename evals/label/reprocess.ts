import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { IsolatedCli, CliPin, isolatedEnv, makeQuotaReader, Sandbox, vendorOf } from "../lib/iteration/providers.js";
import { processOutput, type Vendor } from "../lib/iteration/runtime.js";
import { lockWriter, privateDirectory, readJson, writeJson } from "./files.js";
import { reviewableDataset, type Dataset, type RequestRecord } from "./requests.js";
import { ClaudeContinuation, Limit, ReviewRun } from "./runner.js";

const Config = z.strictObject({
  sandbox: Sandbox,
  binaries: z.strictObject({ codex: z.string(), claude: z.string(), agy: z.string() }),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
});
const plan = [
  { writer: "terra", provider: "codex-cli", model: "gpt-6.1-terra", effort: "medium", vendor: "codex" },
  { writer: "luna", provider: "codex-cli", model: "gpt-6-luna", effort: "low", vendor: "codex" },
  { writer: "sol", provider: "codex-cli", model: "gpt-6.2-sol", effort: "medium", vendor: "codex" },
  { writer: "gemini", provider: "agy-cli", model: "gemini-4-hydrogen-high", effort: "high", vendor: "agy" },
  { writer: "sonnet", provider: "claude-cli", model: "sonnet", effort: "medium", vendor: "claude" },
] as const;

async function main() {
  const { values } = parseArgs({ options: {
    data: { type: "string" }, config: { type: "string" }, vendor: { type: "string" },
    pilot: { type: "boolean" }, neon: { type: "boolean" },
    "claude-continuation": { type: "string" },
  } });
  const dir = privateDirectory(values.data ?? "");
  const config = Config.parse(readJson(values.config ?? join(dir, "reprocess-config.json")));
  const captured = readJson<Dataset>(join(dir, "requests.json"));
  const dataset = reviewableDataset(captured);
  if (existsSync(join(dir, "STOP"))) throw new Error("Remove the stop marker before resuming.");
  const requests = new Map(dataset.usable.map(record => [record.shot.id, record]));
  const selected = dataset.sampled.map(id => {
    const record = requests.get(id);
    if (!record) throw new Error("Captured sample is inconsistent.");
    return record;
  });
  const vendors = ["codex", "agy", "claude"] as const;
  const vendorFilter = z.enum(vendors).optional().parse(values.vendor);
  if (values.pilot && (vendorFilter !== "agy" || values.neon)) throw new Error("Use --vendor agy --pilot for the Hydrogen pilot.");
  const budget = values["claude-continuation"];
  if (budget && vendorFilter !== "claude") throw new Error("Use --vendor claude for a Claude continuation.");
  const scratch = join(dir, "runner-scratch");
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const stop = join(dir, "STOP");
  const release = lockWriter(join(dir, "run.lock"));
  const run = new ReviewRun(dir, config.revision, captured);
  if (dataset !== captured) writeJson(join(dir, "eligible-requests.json"), dataset);
  const workers = vendors.filter(vendor => !vendorFilter || vendor === vendorFilter);
  let exitCode = 0;
  try {
    if (budget) run.useClaudeContinuation(ClaudeContinuation.parse(readJson(budget)));
    await Promise.all(workers.map(async vendor => {
      const sandbox = { ...config.sandbox, timeoutMs: vendor === "agy" ? Math.max(390_000, config.sandbox.timeoutMs) : config.sandbox.timeoutMs };
      const cwd = mkdtempSync(join(scratch, `${vendor}-`));
      let quota: (() => Promise<void>) | undefined;
      try {
        const binary = resolve(config.binaries[vendor]);
        const env = isolatedEnv(sandbox, vendor);
        const cliVersion = (await processOutput(binary, ["--version"], { cwd, env, timeoutMs: 15_000, stop })).trim();
        const pins = plan.filter(set => set.vendor === vendor).map(set => ({ writer: set.writer, pin: CliPin.parse({
          provider: set.provider, model: set.vendor === "agy" && values.neon ? "gemini-4-neon-high" : set.model,
          effort: set.effort, tier: "standard", binary, cliVersion, maxCallTokens: 150_000,
        }) }));
        if (pins.some(({ pin }) => vendorOf(pin) !== vendor)) throw new Error("Unexpected pin.");
        if (vendor === "agy") {
          const catalog = await processOutput(binary, ["models"], { cwd, env, timeoutMs: 30_000, stop });
          const ids = new Set(catalog.split("\n").map(line => line.split(/\s/)[0]));
          if (!pins.every(({ pin }) => ids.has(pin.model))) throw new Limit("Requested Gemini model is not in the authenticated catalog");
        }
        const readQuota = makeQuotaReader(sandbox, cwd, stop, pins.map(({ pin }) => pin));
        // Profile-only probes bypass quota-axi's cache. Pace Claude's reads
        // to avoid rate-limiting the usage endpoint between small batches.
        let lastProbe = 0;
        quota = async () => {
          if (vendor === "claude" && lastProbe) {
            await delay(Math.max(0, lastProbe + 120_000 - Date.now()));
          }
          lastProbe = Date.now();
          const windows = await readQuota(vendor).catch(() => { throw new Limit("Fresh isolated quota reading unavailable"); });
          run.quota(vendor, windows);
          console.log(JSON.stringify({ vendor, attempts: run.attempts(vendor), quota: windows.map(w => ({
            id: w.id, remaining: w.percentRemaining,
          })) }));
        };
        await quota();

        const finished = new Set(run.entries.flatMap(entry =>
          entry.kind === "review" && pins.some(({ writer, pin }) => writer === entry.writer &&
            pin.model === entry.provenance.model && pin.cliVersion === entry.provenance.cliVersion && pin.effort === entry.provenance.effort)
            ? [`${entry.shotId}:${entry.writer}`] : []));
        let records: RequestRecord[] = selected;
        if (values.pilot) {
          // Use two representative mechanics-only reviews. Both count toward
          // the overall Gemini ceiling, and successful reviews stay in the run.
          records = selected.filter(record => !record.request.notes).slice(0, 2);
          if (!records.length) records = selected.slice(0, 1);
        }
        const jobs = records.flatMap(record => pins.map(set => ({ ...set, record })))
          .filter(({ record, writer }) => budget ? !run.claudeFinished(record.shot.id, writer) :
            !finished.has(`${record.shot.id}:${writer}`));
        const ceiling = values.pilot ? 2 : run.ceiling(vendor);
        const width = values.pilot ? 2 : vendor === "codex" ? 5 : 4;
        let badWaves = 0;
        for (let offset = 0; offset < jobs.length && run.attempts(vendor) < ceiling; offset += width) {
          if (offset) await quota();
          if (existsSync(stop)) throw new Limit("Run stopped by marker");
          const wave = jobs.slice(offset, offset + width);
          const before = run.attempts(vendor);
          const results = await Promise.all(wave.map(async ({ writer, pin, record }) => {
            const work = mkdtempSync(join(cwd, "call-"));
            try {
              return await run.review(record, writer, pin, meter => new IsolatedCli(pin, sandbox, work, stop, meter, {
                allowAlias: writer === "sonnet",
                includeReportedUsage: vendor === "agy",
              }), ceiling);
            } finally { rmSync(work, { recursive: true, force: true }); }
          }));
          const counts = { ready: results.filter(result => result?.status === "ready").length,
            unavailable: results.filter(result => result?.status === "unavailable").length };
          console.log(JSON.stringify({ vendor, attempts: run.attempts(vendor), ...counts }));
          if (run.attempts(vendor) > before) badWaves = counts.ready ? 0 : badWaves + 1;
          if (badWaves === 2) throw new Limit("Two consecutive batches yielded no model reviews");
        }
        if (jobs.length && run.attempts(vendor) >= ceiling && !values.pilot) throw new Limit("Call ceiling reached");
      } catch (error) {
        exitCode = 1;
        console.error(`${vendor}: ${error instanceof Limit ? error.message : "Isolated writer setup or batch failed"}`);
      } finally {
        if (quota) {
          try { await quota(); }
          catch (error) {
            exitCode = 1;
            console.error(`${vendor}: final quota check: ${error instanceof Limit ? error.message : "failed"}`);
          }
        }
        rmSync(cwd, { recursive: true, force: true });
      }
    }));
  } finally { release(); }
  process.exitCode = exitCode;
}

if (import.meta.main) {
  // Production provider errors can contain a response excerpt. The private
  // journal preserves results, while terminal output is limited to counts.
  console.warn = () => {};
  void main().catch(() => {
    console.error("Reprocessing setup failed. Check the private config and dataset.");
    process.exitCode = 1;
  });
}
