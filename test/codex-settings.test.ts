import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ROOT_DIR } from "../evals/lib/dataset.js";
import { IterationSubjectPin } from "../evals/lib/iteration/subject.js";
import { createApp } from "../server/app.js";
import { resolveCodexSettings } from "../server/llm/codex-settings.js";
import { ProviderChain } from "../server/llm/index.js";

afterEach(() => vi.unstubAllEnvs());

describe("Codex model settings", () => {
  it("uses the pinned Codex model and effort when the environment is unset", () => {
    expect(resolveCodexSettings({}, {})).toEqual({ model: "gpt-6.1-terra", reasoningEffort: "medium" });
  });

  it("resolves explicit and environment overrides independently", () => {
    const env = { CODEX_MODEL: "gpt-6-luna", CODEX_REASONING_EFFORT: "low" };
    expect(resolveCodexSettings({}, env)).toEqual({ model: "gpt-6-luna", reasoningEffort: "low" });
    expect(resolveCodexSettings({ model: "gpt-6.1-sol" }, env)).toEqual({ model: "gpt-6.1-sol", reasoningEffort: "low" });
    expect(resolveCodexSettings({ reasoningEffort: "high" }, env)).toEqual({ model: "gpt-6-luna", reasoningEffort: "high" });
  });

  it.each(["", "  "])("treats blank settings %j as unset", blank => {
    const defaults = { model: "gpt-6.1-terra", reasoningEffort: "medium" };
    expect(resolveCodexSettings({}, { CODEX_MODEL: blank, CODEX_REASONING_EFFORT: blank })).toEqual(defaults);
    expect(resolveCodexSettings({ model: blank, reasoningEffort: blank }, {})).toEqual(defaults);
    expect(resolveCodexSettings({ model: blank }, { CODEX_MODEL: "gpt-6-luna" }).model).toBe("gpt-6-luna");
  });

  it.each([
    ["CODEX_MODEL", "--help"], ["CODEX_MODEL", "my model"],
    ["CODEX_REASONING_EFFORT", "bogus"], ["CODEX_REASONING_EFFORT", "low\""],
  ])("rejects invalid %s=%j", (key, value) => {
    expect(() => resolveCodexSettings({}, { [key]: value })).toThrow(key);
  });

  it("exposes the running provider's default and configured values in /api/config", async () => {
    vi.stubEnv("CODEX_MODEL", undefined);
    vi.stubEnv("CODEX_REASONING_EFFORT", undefined);
    const defaultApp = createApp({ llm: ProviderChain.fromEnv("codex-cli,mock") });
    const defaultResponse = await defaultApp.request("/api/config");
    expect(defaultResponse.status).toBe(200);
    expect((await defaultResponse.json()).providers).toEqual([
      { id: "codex-cli", billing: expect.any(String), model: "gpt-6.1-terra", reasoningEffort: "medium" },
      { id: "mock", billing: expect.any(String) },
    ]);

    vi.stubEnv("CODEX_MODEL", "gpt-6-luna");
    vi.stubEnv("CODEX_REASONING_EFFORT", "low");
    const app = createApp({ llm: ProviderChain.fromEnv("codex-cli,mock") });
    // The endpoint describes the provider initialized at startup.
    vi.stubEnv("CODEX_MODEL", "gpt-6.1-sol");
    const response = await app.request("/api/config");
    expect(response.status).toBe(200);
    expect((await response.json()).providers).toEqual([
      { id: "codex-cli", billing: expect.any(String), model: "gpt-6-luna", reasoningEffort: "low" },
      { id: "mock", billing: expect.any(String) },
    ]);
  });

  it("fills the iteration subject pin from the production settings without changing explicit pins", () => {
    vi.stubEnv("CODEX_MODEL", undefined);
    vi.stubEnv("CODEX_REASONING_EFFORT", undefined);
    const pin = { provider: "codex-cli", binary: "/test/codex", cliVersion: "codex-cli 0.167.0", maxCallTokens: 30000, tier: "standard" };
    expect(IterationSubjectPin.parse(pin)).toEqual({ ...pin, model: "gpt-6.1-terra", effort: "medium" });
    vi.stubEnv("CODEX_MODEL", "gpt-6-luna");
    vi.stubEnv("CODEX_REASONING_EFFORT", "low");
    expect(IterationSubjectPin.parse({ ...pin, effort: "high" })).toEqual({ ...pin, model: "gpt-6-luna", effort: "high" });
    expect(IterationSubjectPin.safeParse({ ...pin, provider: "claude-cli" }).success).toBe(false);
  });

  it("passes the production pins to Codex and labels the eval with the same values", () => {
    const dir = mkdtempSync(join(tmpdir(), "crema-codex-test-"));
    try {
      const binary = join(dir, "codex");
      writeFileSync(binary, `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
assert.equal(value("-m"), "gpt-6.1-terra");
assert.equal(value("-c"), 'model_reasoning_effort="medium"');
fs.writeFileSync(value("-o"), JSON.stringify({ rewrites: [] }));
`, { mode: 0o700 });
      vi.stubEnv("CODEX_BIN", binary);
      vi.stubEnv("CODEX_MODEL", undefined);
      vi.stubEnv("CODEX_REASONING_EFFORT", undefined);
      const stdout = execFileSync(process.execPath, ["--import", "tsx", "evals/run.ts", "--task", "review", "--filter", "history-grind-progress",
        "--provider", "codex-cli", "--out", dir], { cwd: ROOT_DIR, encoding: "utf8" });
      expect(stdout).toContain("codex-cli:gpt-6.1-terra (reasoning effort medium)");
      const files = readdirSync(dir);
      const results = JSON.parse(readFileSync(join(dir, files.find(file => file.endsWith(".json"))!), "utf8"));
      expect(results.meta).toMatchObject({ provider: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" });
      expect(results.records).toHaveLength(1);
      expect(results.records[0].calls).toEqual([expect.objectContaining({ schemaName: "CurveNarrative", output: { rewrites: [] } })]);
      const report = readFileSync(join(dir, files.find(file => file.endsWith(".md"))!), "utf8");
      expect(report).toContain("codex-cli:gpt-6.1-terra");
      expect(report).toContain("Subject reasoning effort `medium`");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
