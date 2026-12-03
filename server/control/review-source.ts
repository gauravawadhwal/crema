export interface ReviewSourceEntry {
  provider?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
}

export interface ReviewSourceDetails extends ReviewSourceEntry {
  notes?: ReviewSourceEntry | null;
}

export interface ReviewSourceInput {
  source?: string | null;
  sourceDetails?: ReviewSourceDetails | null;
}

export interface ConfigProvider {
  id: string;
  billing?: string;
  model?: string | null;
  reasoningEffort?: string | null;
}

export interface FormattedReviewSource {
  text: string;
  title: string;
}

export interface ActiveProviderState {
  demo?: boolean;
  enabled: boolean;
  available: boolean;
  healthy: boolean;
  providers?: ConfigProvider[] | null;
  serverError?: string | null;
}

export interface FormattedActiveProvider {
  pill: string;
  pillStyle: "good" | "warn" | "plain";
  active: string;
  detail: string | null;
  chain: string[];
  chainPrefix: string | null;
  highlightFirst: boolean;
  hint: string;
}

const titleWord = (word: string) => (word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : "");

const trimOrNull = (value?: string | null): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
};

const primaryModel = (model?: string | null): string | null => {
  const raw = trimOrNull(model);
  if (!raw) return null;
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  return parts.find((p) => !/haiku/i.test(p)) ?? parts[0];
};

const isRulesProvider = (provider?: string | null): boolean => {
  const raw = trimOrNull(provider);
  return !!raw && /rules/i.test(raw);
};

export function formatModelName(provider?: string | null, model?: string | null): string | null {
  if (isRulesProvider(provider)) return "Crema rules";
  const m = primaryModel(model);
  if (m) {
    const gpt = /^gpt-[\d.]+-([a-z][a-z0-9-]*)$/i.exec(m);
    if (gpt) return gpt[1].split("-").map(titleWord).join(" ");
    const claude = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-\d{8})?$/i.exec(m);
    if (claude) return `Claude ${titleWord(claude[1])} ${claude[2]}.${claude[3]}`;
    const bareClaude = /^(opus|sonnet|haiku)$/i.exec(m);
    if (bareClaude) return `Claude ${titleWord(bareClaude[1])}`;
    const gemini = /^gemini-([\d.]+)-([a-z0-9-]+)$/i.exec(m);
    if (gemini) return `Gemini ${gemini[1]} ${gemini[2].split("-").map(titleWord).join(" ")}`;
    return m;
  }
  const key = trimOrNull(provider)?.toLowerCase();
  if (key === "codex-cli") return "Codex";
  if (key === "claude-cli" || key === "anthropic-api") return "Claude";
  if (key === "gemini-api") return "Gemini";
  if (key === "mock") return "Mock AI";
  return null;
}

const formatEntry = (entry?: ReviewSourceEntry | null) => {
  if (!entry) return null;
  const provider = trimOrNull(entry.provider);
  const model = trimOrNull(entry.model);
  const rules = isRulesProvider(provider);
  const name = formatModelName(provider, model);
  if (!name) return null;
  const effort = rules ? null : trimOrNull(entry.reasoningEffort);
  const label = effort ? `${name} · ${effort}` : name;
  const raw = [provider, model, effort].filter(Boolean).join(" · ");
  return { rules, name, effort, label, raw: raw || label };
};

export function formatReviewSource(saved?: ReviewSourceInput | null): FormattedReviewSource | null {
  if (!saved) return null;
  const primaryInput: ReviewSourceEntry | null = saved.sourceDetails
    ? {
        provider: saved.sourceDetails.provider ?? saved.source ?? null,
        model: saved.sourceDetails.model ?? null,
        reasoningEffort: saved.sourceDetails.reasoningEffort ?? null,
      }
    : saved.source
      ? { provider: saved.source, model: null, reasoningEffort: null }
      : null;
  const curve = formatEntry(primaryInput);
  if (!curve) return null;
  const notes = formatEntry(saved.sourceDetails?.notes);
  const hasDistinctNotes = !!notes && (notes.raw !== curve.raw || notes.label !== curve.label);
  if (!hasDistinctNotes) {
    return {
      text: curve.rules ? "Written with Crema rules" : `Written by ${curve.label}`,
      title: curve.raw,
    };
  }
  return {
    text: curve.rules
      ? `Curve by Crema rules · notes by ${notes.label}`
      : `Written by ${curve.label} · notes by ${notes.label}`,
    title: `curve: ${curve.raw}; notes: ${notes.raw}`,
  };
}

export const formatChainProvider = (provider: ConfigProvider): string => {
  const details = [trimOrNull(provider.model), trimOrNull(provider.reasoningEffort)].filter(Boolean);
  return details.length ? `${provider.id} (${details.join(" · ")})` : provider.id;
};

export function formatActiveProvider(state: ActiveProviderState): FormattedActiveProvider {
  if (!state.enabled) {
    return {
      pill: "Off",
      pillStyle: "plain",
      active: "Crema rules",
      detail: "local only",
      chain: [],
      chainPrefix: null,
      highlightFirst: false,
      hint: "Reviews and profile picks run locally in Crema with no server calls",
    };
  }
  if (state.demo) {
    return {
      pill: "Demo",
      pillStyle: "plain",
      active: "Simulated",
      detail: "rules reviews",
      chain: [],
      chainPrefix: null,
      highlightFirst: false,
      hint: "Demo uses simulated AI recipes; shot reviews run locally with Crema's rules",
    };
  }
  const providers = (state.providers ?? []).filter((p): p is ConfigProvider => !!p && !!trimOrNull(p.id));
  if (!state.available) {
    const serverError = trimOrNull(state.serverError);
    if (serverError) {
      return {
        pill: "Offline",
        pillStyle: "warn",
        active: "Crema rules",
        detail: "server unreachable",
        chain: [`Can't reach ${serverError}`],
        chainPrefix: null,
        highlightFirst: false,
        hint: "Using Crema's rules until the server answers again",
      };
    }
    return {
      pill: "Local",
      pillStyle: "plain",
      active: "Crema rules",
      detail: "no server connected",
      chain: [],
      chainPrefix: null,
      highlightFirst: false,
      hint: "Connect a Crema server in Connections to use AI models",
    };
  }
  if (!state.healthy) {
    return {
      pill: "Offline",
      pillStyle: "warn",
      active: "Crema rules",
      detail: "server unreachable",
      chain: providers.length ? [formatChainProvider(providers[0])] : [],
      chainPrefix: providers.length ? "Last seen: " : null,
      highlightFirst: false,
      hint: "Using Crema's rules until the server answers again",
    };
  }
  if (!providers.length) {
    return {
      pill: "Connected",
      pillStyle: "good",
      active: "Crema rules",
      detail: "no providers configured",
      chain: [],
      chainPrefix: null,
      highlightFirst: false,
      hint: "Set LLM_PROVIDERS and CODEX_MODEL on the Crema server",
    };
  }
  const primary = providers[0];
  const model = trimOrNull(primary.model);
  const effort = trimOrNull(primary.reasoningEffort);
  const name = formatModelName(primary.id, model) ?? primary.id;
  const isMock = primary.id.trim().toLowerCase() === "mock";
  const missingModel = !model && !isMock && !isRulesProvider(primary.id);
  return {
    pill: "Connected",
    pillStyle: "good",
    active: name,
    detail: missingModel ? "model not reported" : effort ? `${effort} effort` : null,
    chain: providers.map(formatChainProvider),
    chainPrefix: null,
    highlightFirst: true,
    hint: missingModel
      ? "Update the Crema server to report model and reasoning effort"
      : "Tried in order. Set with LLM_PROVIDERS and CODEX_MODEL on the Crema server",
  };
}
