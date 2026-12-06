import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ROOT_DIR } from "../evals/lib/dataset.js";
import { PairwiseInput, pairwiseOutcome, pairwiseRequest, summarizePairwise, type PairwiseResult } from "../evals/lib/pairwise.js";

const pair = {
  id: "private-case", family: "private-family", evidence: { yield: 36 },
  reviews: [{ writer: "writer-z", review: { sentence: "A specific repeat." } },
    { writer: "writer-a", review: { sentence: "A generic repeat." } }] as [Review, Review],
};
type Review = { writer: string; review: { sentence: string } };

function result(first: "A" | "B" | "tie", second: "A" | "B" | "tie"): PairwiseResult {
  return {
    id: pair.id, family: pair.family, writers: ["writer-z", "writer-a"],
    orders: ([["AB", first], ["BA", second]] as const).map(([order, winner]) => ({
      order, validQuotes: true, verdict: { winner, reason: "reason", quotes: { A: "a", B: "b" } },
    })),
  };
}

describe("pairwise aggregation", () => {
  it("blinds identity and validates each quote against its presented review", () => {
    const ab = pairwiseRequest(pair, "AB");
    const ba = pairwiseRequest(pair, "BA");
    expect(JSON.parse(ab.request.prompt)).toEqual({
      caseEvidence: pair.evidence, reviews: { A: pair.reviews[0].review, B: pair.reviews[1].review },
    });
    const verdict = { winner: "A", reason: "A gives a specific repeat.", quotes: { A: "specific repeat", B: "generic repeat" } } as const;
    expect(ab.checkQuotes(verdict)).toBe(true);
    expect(ba.checkQuotes(verdict)).toBe(false);
    expect(PairwiseInput.safeParse({ pairs: [pair, pair] }).success).toBe(false);
  });

  it("aggregates agreement by writer and separates positional flips, ties and incomplete pairs", () => {
    const rows = [result("A", "B"), result("B", "A"), result("A", "A"), result("B", "tie"),
      result("tie", "tie"), { ...result("A", "B"), orders: result("A", "B").orders.slice(0, 1) }];
    rows[5].orders[0].validQuotes = false;
    expect(rows.map(row => pairwiseOutcome(row).outcome)).toEqual(["A", "B", "tie", "tie", "tie", "unassessed"]);
    for (const group of summarizePairwise(rows)) {
      expect(group).toMatchObject({ writers: ["writer-a", "writer-z"], assessed: 5, positionBiasRate: 0.2,
        counts: { wins: 1, losses: 1, ties: 3, unassessed: 1, positionBiased: 1, disagreements: 2 } });
    }
    // A missing/rejected reverse presentation never awards a win or a tie.
    const invalid = result("A", "B");
    invalid.orders[1].validQuotes = false;
    expect(pairwiseOutcome(invalid).outcome).toBe("unassessed");
  });
});

describe("pairwise CLI", () => {
  let dir: string, binary: string, input: string, out: string, attempts: string, stop: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "crema-pairwise-test-"));
    binary = join(dir, "agy");
    input = join(dir, "pairs.json");
    out = join(dir, "results");
    attempts = join(dir, "attempts");
    stop = join(dir, "STOP");
    writeFileSync(input, JSON.stringify({ pairs: [pair] }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function stub(script: string) {
    writeFileSync(binary, `#!${process.execPath}\nconst fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(attempts)}, ".");\n${script}\n`, { mode: 0o700 });
  }

  function runJudge(providerFlags: string[], flags: string[]) {
    return spawnSync(process.execPath, ["--import", "tsx", "evals/pairwise.ts", "--input", input, "--out", out, "--stop", stop,
      ...providerFlags, ...flags], {
      cwd: ROOT_DIR, encoding: "utf8", env: { ...process.env, AGY_BIN: binary, CLAUDE_BIN: binary, CODEX_BIN: binary },
      timeout: 10_000,
    });
  }

  function run(...flags: string[]) {
    return runJudge(["--provider", "agy-cli", "--model", "gemini-4-neon-high"], flags);
  }

  it("runs both blinded orders and writes structured and human-readable comparisons", () => {
    stub(`
      const prompt = process.argv[process.argv.indexOf("-p") + 1].split("\\n\\n---\\n\\n")[1];
      const { reviews, caseEvidence } = JSON.parse(prompt);
      const assert = require("node:assert/strict");
      assert.equal(caseEvidence.yield, 36);
      assert(!prompt.includes("private-") && !prompt.includes("writer-"));
      const winner = reviews.A.sentence.includes("specific") ? "A" : "B";
      console.log(JSON.stringify({ status: "SUCCESS", num_turns: 1,
        structured_output: { winner, reason: "More specific.", quotes: { A: reviews.A.sentence, B: reviews.B.sentence } },
        usage: { input_tokens: 13, output_tokens: 4 }
      }));
    `);
    const runResult = run("--max-calls", "2");
    expect(runResult.stderr).toBe("");
    expect(runResult.status).toBe(0);
    const report = JSON.parse(readFileSync(join(out, "comparison.json"), "utf8"));
    expect(report).toMatchObject({ calls: 2, tokens: 34, results: [{ outcome: "A", positionBias: false }] });
    expect(readFileSync(join(out, "comparison.md"), "utf8")).toContain("A specific repeat");
    expect(readFileSync(attempts, "utf8")).toBe("..");
  });

  it.each([["--max-calls", "1"], ["--max-tokens", "100000"]])("checks %s before launching either order", (flag, value) => {
    const runResult = run(flag, value);
    expect(runResult.status).toBe(1);
    expect(runResult.stderr).toContain("Budget cannot reserve both presentations");
    expect(JSON.parse(readFileSync(join(out, "comparison.json"), "utf8"))).toMatchObject({ calls: 0, tokens: 0 });
  });

  it("defaults to a fresh Opus session and records the model behind the alias", () => {
    stub(`
      const assert = require("node:assert/strict");
      assert.equal(process.argv[process.argv.indexOf("--model") + 1], "opus");
      assert.equal(process.argv[process.argv.indexOf("--tools") + 1], "");
      assert(process.argv.includes("--no-session-persistence"));
      const { reviews } = JSON.parse(fs.readFileSync(0, "utf8"));
      const winner = reviews.A.sentence.includes("specific") ? "A" : "B";
      console.log(JSON.stringify({ is_error: false, num_turns: 2,
        structured_output: { winner, reason: "More specific.", quotes: { A: reviews.A.sentence, B: reviews.B.sentence } },
        usage: { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 2 },
        modelUsage: { "claude-opus-5-5": {} }
      }));
    `);
    const runResult = runJudge([], []);
    expect(runResult.stderr).toBe("");
    expect(runResult.status).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "comparison.json"), "utf8"))).toMatchObject({
      provider: "claude-cli", model: "opus", resolvedModels: ["claude-opus-5-5"], calls: 2, tokens: 20,
      results: [{ outcome: "A" }],
    });
  });

  it("accepts Codex JSON events from two isolated requests", () => {
    stub(`
      const assert = require("node:assert/strict");
      assert(process.argv.includes("--ephemeral"));
      assert.equal(process.argv[process.argv.indexOf("--model") + 1], "gpt-test");
      const { reviews } = JSON.parse(fs.readFileSync(0, "utf8").split("\\n\\n---\\n\\n")[1]);
      const verdict = { winner: "tie", reason: "Equal.", quotes: { A: reviews.A.sentence, B: reviews.B.sentence } };
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(verdict) } }));
      console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9, cached_input_tokens: 3, output_tokens: 2 } }));
    `);
    const runResult = runJudge(["--provider", "codex-cli", "--model", "gpt-test"], []);
    expect(runResult.stderr).toBe("");
    expect(runResult.status).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "comparison.json"), "utf8"))).toMatchObject({
      provider: "codex-cli", model: "gpt-test", calls: 2, tokens: 22, results: [{ outcome: "tie", positionBias: false }],
    });
  });

  it("stops an in-flight call and reports no result for an incomplete pair", () => {
    stub(`fs.writeFileSync(${JSON.stringify(stop)}, ""); setInterval(() => {}, 1000);`);
    const runResult = run();
    expect(runResult.status).toBe(1);
    expect(runResult.stderr).toContain("stopped during subprocess");
    expect(JSON.parse(readFileSync(join(out, "comparison.json"), "utf8"))).toMatchObject({
      calls: 1, results: [{ outcome: "unassessed", orders: [] }],
    });
    expect(readFileSync(attempts, "utf8")).toBe(".");
  });
});
