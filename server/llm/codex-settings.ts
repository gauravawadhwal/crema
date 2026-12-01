import { z } from "zod";

export const CodexModel = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/, "Expected a Codex model identifier");
export const CodexReasoningEffort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

const CodexSettings = z.object({
  CODEX_MODEL: CodexModel.default("gpt-6-luna"),
  CODEX_REASONING_EFFORT: CodexReasoningEffort.default("low"),
});

type CodexEnv = Partial<Record<"CODEX_MODEL" | "CODEX_REASONING_EFFORT", string>>;

/** Explicit overrides take precedence over the environment and Crema's production pins. */
export function resolveCodexSettings(overrides: { model?: string; reasoningEffort?: string } = {}, env: CodexEnv = process.env) {
  const { CODEX_MODEL: model, CODEX_REASONING_EFFORT: reasoningEffort } = CodexSettings.parse({
    CODEX_MODEL: overrides.model ?? env.CODEX_MODEL,
    CODEX_REASONING_EFFORT: overrides.reasoningEffort ?? env.CODEX_REASONING_EFFORT,
  });
  return { model, reasoningEffort };
}
