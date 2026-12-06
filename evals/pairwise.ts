import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { jsonSchemaFor } from "../server/llm/types.js";
import { AGY_DEFAULT_TIMEOUT_MS } from "./lib/agy-cli.js";
import { requestEvalCli, totalTokens } from "./lib/iteration/providers.js";
import { readJson, saveJson, stopCheck } from "./lib/iteration/runtime.js";
import { PairwiseInput, PairwiseVerdict, pairwiseMarkdown, pairwiseOutcome, pairwiseRequest,
  summarizePairwise, type PairwiseResult } from "./lib/pairwise.js";

const usage = `npm run eval:pairwise -- --input pairs.json --out NEW_DIRECTORY
  [--provider claude-cli|codex-cli|agy-cli] [--model opus] [--effort low|medium|high]
  [--max-calls 100] [--max-tokens 10000000] [--max-call-tokens 100000]
  [--timeout-ms MILLISECONDS] [--stop ABSOLUTE_OR_RELATIVE_PATH]`;

function positiveInt(value: string, flag: string, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new Error(`--${flag} requires a positive integer up to ${max}`);
  }
  return number;
}

async function main() {
  const { values } = parseArgs({ options: {
    input: { type: "string" }, out: { type: "string" }, stop: { type: "string" },
    provider: { type: "string", default: "claude-cli" }, model: { type: "string" },
    effort: { type: "string", default: "medium" }, "timeout-ms": { type: "string" },
    "max-calls": { type: "string", default: "100" }, "max-tokens": { type: "string", default: "10000000" },
    "max-call-tokens": { type: "string", default: "100000" }, help: { type: "boolean" },
  } });
  if (values.help) { console.log(usage); return; }
  if (!values.input || !values.out) throw new Error(usage);
  const provider = z.enum(["claude-cli", "codex-cli", "agy-cli"]).parse(values.provider);
  const effort = z.enum(["low", "medium", "high"]).parse(values.effort);
  const timeoutMs = positiveInt(values["timeout-ms"] ??
    (provider === "agy-cli" ? process.env.AGY_TIMEOUT_MS ?? String(AGY_DEFAULT_TIMEOUT_MS) : "360000"), "timeout-ms", 2_147_483_647);
  const maxCalls = positiveInt(values["max-calls"], "max-calls");
  const maxTokens = positiveInt(values["max-tokens"], "max-tokens");
  const maxCallTokens = positiveInt(values["max-call-tokens"], "max-call-tokens");
  const model = values.model ?? (provider === "claude-cli" ? "opus" : undefined);
  if (!model || !/^[a-z0-9][a-z0-9.-]+$/.test(model)) throw new Error("Supply an exact --model for the selected provider");
  const binary = provider === "claude-cli" ? process.env.CLAUDE_BIN || "claude" :
    provider === "codex-cli" ? process.env.CODEX_BIN || "codex" : process.env.AGY_BIN || "agy";
  const { pairs } = PairwiseInput.parse(readJson(resolve(values.input)));
  const out = resolve(values.out);
  const stop = resolve(values.stop ?? join(out, "STOP"));
  stopCheck(stop);
  mkdirSync(out, { mode: 0o700 });
  const cwd = mkdtempSync(join(tmpdir(), "crema-pairwise-"));
  const results = pairs.map(({ id, family, reviews }): PairwiseResult => ({
    id, family, writers: [reviews[0].writer, reviews[1].writer], orders: [],
  }));
  const report = {
    provider, model, effort: provider === "agy-cli" ? undefined : effort,
    limits: { maxCalls, maxTokens, maxCallTokens, timeoutMs },
    calls: 0, tokens: 0, resolvedModels: [] as string[], error: undefined as string | undefined, results,
  };
  const save = () => {
    saveJson(join(out, "comparison.json"), {
      ...report, summary: summarizePairwise(results),
      results: results.map(result => ({ ...result, ...pairwiseOutcome(result) })),
    });
    writeFileSync(join(out, "comparison.md"), pairwiseMarkdown(report), { mode: 0o600 });
  };
  try {
    for (const [i, pair] of pairs.entries()) {
      stopCheck(stop);
      if (report.calls + 2 > maxCalls || report.tokens + 2 * maxCallTokens > maxTokens) {
        throw new Error("Budget cannot reserve both presentations of the next pair");
      }
      const presentations = (["AB", "BA"] as const).map(order => ({ order, ...pairwiseRequest(pair, order) }));
      const schemaBytes = Buffer.byteLength(JSON.stringify(jsonSchemaFor(PairwiseVerdict)));
      for (const { request } of presentations) {
        if (Buffer.byteLength(request.system + request.prompt) + schemaBytes >= maxCallTokens) {
          throw new Error(`Pair ${pair.id} exceeds the conservative request token reservation`);
        }
      }
      for (const { order, request, checkQuotes } of presentations) {
        stopCheck(stop);
        // Count failed or interrupted calls against the budget.
        report.calls++;
        report.tokens += maxCallTokens;
        save();
        const answer = await requestEvalCli({ provider, model, effort, binary }, request, {
          cwd, env: process.env, timeoutMs, stop, allowAlias: true,
        });
        if (!answer.usage) throw new Error("Judge did not report token usage");
        const tokens = totalTokens(answer.usage);
        report.tokens += tokens - maxCallTokens;
        if (answer.usage.model && !report.resolvedModels.includes(answer.usage.model)) {
          report.resolvedModels.push(answer.usage.model);
        }
        const verdict = PairwiseVerdict.parse(answer.raw);
        results[i].orders.push({ order, verdict, validQuotes: checkQuotes(verdict) });
        if (tokens > maxCallTokens) throw new Error("Reported usage exceeded the call reservation");
        save();
      }
    }
  } catch (error) {
    report.error = error instanceof z.ZodError ? "Judge returned an invalid verdict or CLI envelope" :
      error instanceof Error ? error.message : String(error);
    throw new Error(report.error);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    save();
    console.log(join(out, "comparison.md"));
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
