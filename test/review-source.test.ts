import { describe, expect, it } from "vitest";
import {
  formatActiveProvider,
  formatChainProvider,
  formatModelName,
  formatReviewSource,
} from "../server/control/review-source.js";

describe("formatModelName", () => {
  it("formats GPT codenames, Claude families, Gemini models, and raw unknown models", () => {
    expect(formatModelName("codex-cli", "gpt-6.1-terra")).toBe("Terra");
    expect(formatModelName("codex-cli", "gpt-6-luna")).toBe("Luna");
    expect(formatModelName("codex-cli", "gpt-6.1-sol")).toBe("Sol");
    expect(formatModelName("codex-cli", "gpt-6.1-terra-mini")).toBe("Terra Mini");
    expect(formatModelName("claude-cli", "claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(formatModelName("anthropic-api", "claude-sonnet-4-6-20260201")).toBe("Claude Sonnet 4.6");
    expect(formatModelName("claude-cli", "opus")).toBe("Claude Opus");
    expect(formatModelName("claude-cli", "sonnet")).toBe("Claude Sonnet");
    expect(formatModelName("claude-cli", "haiku")).toBe("Claude Haiku");
    expect(formatModelName("gemini-api", "gemini-2.5-flash")).toBe("Gemini 2.5 Flash");
    expect(formatModelName("gemini-api", "gemini-2.5-pro")).toBe("Gemini 2.5 Pro");
    expect(formatModelName("codex-cli", "o4-mini")).toBe("o4-mini");
  });

  it("picks the primary non-haiku entry from comma-separated Claude modelUsage", () => {
    expect(formatModelName("claude-cli", "claude-haiku-4-5,claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(formatModelName("claude-cli", "claude-sonnet-5-5, claude-haiku-4-5")).toBe("Claude Sonnet 5.5");
    expect(formatModelName("claude-cli", "claude-haiku-4-5,claude-haiku-3-5")).toBe("Claude Haiku 4.5");
  });

  it("falls back to provider names when model is absent and returns null for unknown sources", () => {
    expect(formatModelName("codex-cli", null)).toBe("Codex");
    expect(formatModelName("claude-cli", undefined)).toBe("Claude");
    expect(formatModelName("anthropic-api", "")).toBe("Claude");
    expect(formatModelName("gemini-api", null)).toBe("Gemini");
    expect(formatModelName("mock", null)).toBe("Mock AI");
    expect(formatModelName("rules", null)).toBe("Crema rules");
    expect(formatModelName("rules (AI unavailable)", "gpt-6.1-terra")).toBe("Crema rules");
    expect(formatModelName("", null)).toBeNull();
    expect(formatModelName(null, null)).toBeNull();
    expect(formatModelName("mystery-provider", null)).toBeNull();
  });
});

describe("formatReviewSource", () => {
  it("formats single-model AI and rules reviews with raw tooltips", () => {
    expect(formatReviewSource({
      source: "codex-cli",
      sourceDetails: { provider: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" },
    })).toEqual({
      text: "Written by Terra · medium",
      title: "codex-cli · gpt-6.1-terra · medium",
    });

    expect(formatReviewSource({
      source: "codex-cli",
      sourceDetails: { provider: "codex-cli", model: "gpt-6-luna", reasoningEffort: "low" },
    })).toEqual({
      text: "Written by Luna · low",
      title: "codex-cli · gpt-6-luna · low",
    });

    expect(formatReviewSource({
      source: "claude-cli",
      sourceDetails: { provider: "claude-cli", model: "claude-opus-5-5", reasoningEffort: null },
    })).toEqual({
      text: "Written by Claude Opus 5.5",
      title: "claude-cli · claude-opus-5-5",
    });

    expect(formatReviewSource({
      source: "gemini-api",
      sourceDetails: { provider: "gemini-api", model: "gemini-2.5-flash", reasoningEffort: null },
    })).toEqual({
      text: "Written by Gemini 2.5 Flash",
      title: "gemini-api · gemini-2.5-flash",
    });

    expect(formatReviewSource({
      source: "rules",
      sourceDetails: { provider: "rules", model: null, reasoningEffort: null },
    })).toEqual({
      text: "Written with Crema rules",
      title: "rules",
    });
  });

  it("handles mixed curve and notes providers, deduplication, and rules curve + AI notes", () => {
    expect(formatReviewSource({
      source: "codex-cli",
      sourceDetails: {
        provider: "codex-cli",
        model: "gpt-6.1-terra",
        reasoningEffort: "medium",
        notes: { provider: "claude-cli", model: "claude-opus-5-5", reasoningEffort: null },
      },
    })).toEqual({
      text: "Written by Terra · medium · notes by Claude Opus 5.5",
      title: "curve: codex-cli · gpt-6.1-terra · medium; notes: claude-cli · claude-opus-5-5",
    });

    expect(formatReviewSource({
      source: "codex-cli",
      sourceDetails: {
        provider: "codex-cli",
        model: "gpt-6.1-terra",
        reasoningEffort: "medium",
        notes: { provider: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" },
      },
    })).toEqual({
      text: "Written by Terra · medium",
      title: "codex-cli · gpt-6.1-terra · medium",
    });

    expect(formatReviewSource({
      source: "rules",
      sourceDetails: {
        provider: "rules",
        model: null,
        reasoningEffort: null,
        notes: { provider: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" },
      },
    })).toEqual({
      text: "Curve by Crema rules · notes by Terra · medium",
      title: "curve: rules; notes: codex-cli · gpt-6.1-terra · medium",
    });
  });

  it("handles older reviews without sourceDetails and omits unknown or missing sources", () => {
    expect(formatReviewSource({ source: "codex-cli" })).toEqual({
      text: "Written by Codex",
      title: "codex-cli",
    });
    expect(formatReviewSource({ source: "rules" })).toEqual({
      text: "Written with Crema rules",
      title: "rules",
    });
    expect(formatReviewSource({ source: "" })).toBeNull();
    expect(formatReviewSource({ source: null })).toBeNull();
    expect(formatReviewSource({ source: "unrecognized" })).toBeNull();
    expect(formatReviewSource(null)).toBeNull();
  });
});

describe("formatActiveProvider", () => {
  it("formats chain entries cleanly", () => {
    expect(formatChainProvider({ id: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" }))
      .toBe("codex-cli (gpt-6.1-terra · medium)");
    expect(formatChainProvider({ id: "claude-cli", model: "opus" })).toBe("claude-cli (opus)");
    expect(formatChainProvider({ id: "codex-cli" })).toBe("codex-cli");
  });

  it("formats connected Terra, Claude, older server, and mock states", () => {
    expect(formatActiveProvider({
      enabled: true,
      available: true,
      healthy: true,
      providers: [
        { id: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" },
        { id: "claude-cli", model: "opus" },
        { id: "gemini-api", model: "gemini-2.5-flash" },
      ],
    })).toEqual({
      pill: "Connected",
      pillStyle: "good",
      active: "Terra",
      detail: "medium effort",
      chain: ["codex-cli (gpt-6.1-terra · medium)", "claude-cli (opus)", "gemini-api (gemini-2.5-flash)"],
      chainPrefix: null,
      highlightFirst: true,
      hint: "Tried in order. Set with LLM_PROVIDERS and CODEX_MODEL on the Crema server",
    });

    expect(formatActiveProvider({
      enabled: true,
      available: true,
      healthy: true,
      providers: [
        { id: "claude-cli", model: "opus" },
        { id: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" },
      ],
    })).toMatchObject({
      pill: "Connected",
      pillStyle: "good",
      active: "Claude Opus",
      detail: null,
      chain: ["claude-cli (opus)", "codex-cli (gpt-6.1-terra · medium)"],
    });

    expect(formatActiveProvider({
      enabled: true,
      available: true,
      healthy: true,
      providers: [{ id: "codex-cli" }, { id: "claude-cli" }],
    })).toEqual({
      pill: "Connected",
      pillStyle: "good",
      active: "Codex",
      detail: "model not reported",
      chain: ["codex-cli", "claude-cli"],
      chainPrefix: null,
      highlightFirst: true,
      hint: "Update the Crema server to report model and reasoning effort",
    });

    expect(formatActiveProvider({
      enabled: true,
      available: true,
      healthy: true,
      providers: [{ id: "mock" }],
    })).toMatchObject({
      pill: "Connected",
      pillStyle: "good",
      active: "Mock AI",
      detail: null,
      chain: ["mock"],
    });
  });

  it("formats offline, local, off, and demo states truthfully", () => {
    expect(formatActiveProvider({
      enabled: true,
      available: true,
      healthy: false,
      providers: [{ id: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" }],
    })).toEqual({
      pill: "Offline",
      pillStyle: "warn",
      active: "Crema rules",
      detail: "server unreachable",
      chain: ["codex-cli (gpt-6.1-terra · medium)"],
      chainPrefix: "Last seen: ",
      highlightFirst: false,
      hint: "Using Crema's rules until the server answers again",
    });

    expect(formatActiveProvider({
      enabled: true,
      available: false,
      healthy: true,
      serverError: "http://nas:8787",
    })).toEqual({
      pill: "Offline",
      pillStyle: "warn",
      active: "Crema rules",
      detail: "server unreachable",
      chain: ["Can't reach http://nas:8787"],
      chainPrefix: null,
      highlightFirst: false,
      hint: "Using Crema's rules until the server answers again",
    });

    expect(formatActiveProvider({
      enabled: true,
      available: false,
      healthy: true,
      serverError: null,
    })).toEqual({
      pill: "Local",
      pillStyle: "plain",
      active: "Crema rules",
      detail: "no server connected",
      chain: [],
      chainPrefix: null,
      highlightFirst: false,
      hint: "Connect a Crema server in Connections to use AI models",
    });

    expect(formatActiveProvider({
      enabled: false,
      available: true,
      healthy: true,
      providers: [{ id: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" }],
    })).toEqual({
      pill: "Off",
      pillStyle: "plain",
      active: "Crema rules",
      detail: "local only",
      chain: [],
      chainPrefix: null,
      highlightFirst: false,
      hint: "Reviews and profile picks run locally in Crema with no server calls",
    });

    expect(formatActiveProvider({
      demo: true,
      enabled: true,
      available: true,
      healthy: true,
      providers: [{ id: "codex-cli", model: "gpt-6.1-terra", reasoningEffort: "medium" }],
    })).toEqual({
      pill: "Demo",
      pillStyle: "plain",
      active: "Simulated",
      detail: "rules reviews",
      chain: [],
      chainPrefix: null,
      highlightFirst: false,
      hint: "Demo uses simulated AI recipes; shot reviews run locally with Crema's rules",
    });

    expect(formatActiveProvider({
      demo: true,
      enabled: false,
      available: true,
      healthy: true,
    })).toMatchObject({
      pill: "Off",
      pillStyle: "plain",
      active: "Crema rules",
      detail: "local only",
    });
  });
});
