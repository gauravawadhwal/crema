import { z } from "zod";
import { resolveCodexSettings } from "../../../server/llm/codex-settings.js";
import { CliPin } from "./providers.js";

const CodexSubject = z.object({
  provider: z.literal("codex-cli"),
  model: z.string().optional(),
  effort: z.string().optional(),
});

/** Materialize the production Codex settings before hashing or executing the plan. */
export const IterationSubjectPin = z.preprocess((raw) => {
  const codex = CodexSubject.safeParse(raw);
  if (!codex.success) return raw;
  const { model, reasoningEffort } = resolveCodexSettings({ model: codex.data.model, reasoningEffort: codex.data.effort });
  return { ...(raw as object), model, effort: reasoningEffort };
}, CliPin);
