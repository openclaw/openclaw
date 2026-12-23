import { describe, expect, it } from "vitest";
import { prepareThinkingPolicy } from "../../auto-reply/thinking.js";
import { pickFallbackThinkingLevel } from "./thinking.js";

describe("pickFallbackThinkingLevel", () => {
  it.each([
    ["glm-5.1", "low"],
    ["glm-5.2", undefined],
    ["glm-5.3", undefined],
  ] as const)("uses the active %s offer for an on-only retry", (id, expected) => {
    const model = { provider: "zai", api: "openai-completions", id, reasoning: true };
    const policy = prepareThinkingPolicy({
      provider: model.provider,
      model: id,
      catalog: [model],
      agentRuntime: "openclaw",
    });
    const pick = (attempt: "off" | "low", offered: string) =>
      pickFallbackThinkingLevel({
        model,
        message: `Unsupported reasoning_effort. Supported values are: ${offered}.`,
        attempted: new Set([attempt]),
        canRetry: policy.canRetry,
        retryOnLevel: policy.retryOnLevel,
      });
    expect(pick("off", "on")).toBe(expected);
    expect(pick("low", "on")).toBeUndefined();
    // GLM 5.2 encodes low and high alike. Max is distinct on both scalar routes.
    expect(pick("low", "max")).toBe(expected ? undefined : "max");
  });

  it("returns undefined for undefined message", () => {
    expect(pickFallbackThinkingLevel({ message: undefined, attempted: new Set() })).toBeUndefined();
  });

  it("never opts into a turn mode from a provider's suggested alternatives", () => {
    expect(
      pickFallbackThinkingLevel({
        message:
          'Unsupported reasoning_effort. Supported values are: "persistent", "ultra", "medium"',
        attempted: new Set(),
      }),
    ).toBe("medium");
  });

  it("recognizes an unquoted effort followed by punctuation", () => {
    expect(
      pickFallbackThinkingLevel({
        message: "Unsupported reasoning_effort. Supported values are: low;",
        attempted: new Set(["high"]),
      }),
    ).toBe("low");
  });

  it("reads the supported efforts from a structured API error", () => {
    const error = {
      message: "Reasoning is mandatory for this endpoint. Supported values are: low.",
      type: "invalid_request_error",
      code: "bad_input",
    };
    expect(
      pickFallbackThinkingLevel({
        message: `400 ${JSON.stringify({ error })}`,
        attempted: new Set(["high"]),
        canRetry: (level) => level === "high" || level === "low",
      }),
    ).toBe("low");
  });

  it("uses the rejected parameter when the structured message only lists values", () => {
    const pick = (param: string) =>
      pickFallbackThinkingLevel({
        message: `400 ${JSON.stringify({ error: { param, message: "Unsupported value. Supported values are: low." } })}`,
        attempted: new Set(["high"]),
      });
    expect(pick("reasoning_effort")).toBe("low");
    expect(pick("service_tier")).toBeUndefined();
  });

  it("takes the rejected parameter and alternatives from the same proxy attempt", () => {
    const rejection = (param: string, value: string) => ({
      details: { error: { param, message: `Unsupported value. Supported values are: ${value}.` } },
    });
    const pick = (first: string, last: string) => {
      const attempts = [rejection(first, "high"), rejection(last, "low")];
      const error = { message: "All target providers failed.", attempts };
      return pickFallbackThinkingLevel({
        message: `400 ${JSON.stringify({ error })}`,
        attempted: new Set(["high"]),
      });
    };
    expect(pick("reasoning_effort", "service_tier")).toBeUndefined();
    expect(pick("service_tier", "reasoning_effort")).toBe("low");
  });

  it.each([
    ["off", "high"],
    ["high", "low"],
  ] as const)(
    "does not resend the agent's mapped %s when the provider suggests %s",
    (level, value) => {
      expect(
        pickFallbackThinkingLevel({
          message: `Unsupported reasoning_effort. Supported values are: ${value}.`,
          model: {
            api: "openai-completions",
            id: "example",
            provider: "example",
            reasoning: true,
            thinkingLevelMap: { off: "low", low: "high" },
            compat: { supportedReasoningEfforts: ["low", "high"] },
          },
          attempted: new Set([level]),
          canRetry: (candidate) =>
            candidate === "low" || candidate === "off" || candidate === "high",
        }),
      ).toBeUndefined();
    },
  );

  it("matches an ordinary alternative to its permitted provider alias only once", () => {
    const model = {
      api: "openai-completions",
      id: "test-model",
      provider: "example",
      reasoning: true,
      thinkingLevelMap: { minimal: "on", low: "on" },
    } as const;
    const pick = (attempted: Set<"low" | "high">) =>
      pickFallbackThinkingLevel({
        message: "Unsupported reasoning_effort. Supported values are: on.",
        model,
        attempted,
        canRetry: (level) => level === "minimal" || level === "high",
      });
    expect(pick(new Set(["high"]))).toBe("minimal");
    expect(pick(new Set(["low"]))).toBeUndefined();
  });

  it("compares native Chat Completions attempts after the final effort projection", () => {
    const pick = (baseUrl: string, api = "openai-completions") =>
      pickFallbackThinkingLevel({
        message: "Reasoning is mandatory for this endpoint. Supported values are: xhigh.",
        model: {
          api,
          id: "gpt-6.2-astra",
          provider: "openai",
          baseUrl,
          reasoning: true,
          compat: { supportedReasoningEfforts: ["xhigh", "max"] },
        },
        attempted: new Set(["max"]),
        canRetry: (level) => level === "xhigh" || level === "max",
      });
    expect(pick("https://api.openai.com/v1")).toBeUndefined();
    expect(pick("https://proxy.example/v1")).toBe("xhigh");
    expect(pick("https://api.openai.com/v1", "openai-responses")).toBe("xhigh");
  });

  it("never retries a disallowed level, including implicit off and minimal", () => {
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max", "off"] as const;
    for (let mask = 0; mask < 1 << levels.length; mask++) {
      const allowed = new Set<string>(levels.filter((_, index) => mask & (1 << index)));
      const attempted = new Set(["high" as const]);
      const pick = (message: string) =>
        pickFallbackThinkingLevel({
          message,
          attempted,
          canRetry: (level) => allowed.has(level),
        });
      expect(pick('Unsupported reasoning_effort. Supported values are: "high", "max", "low"')).toBe(
        allowed.has("max") ? "max" : allowed.has("low") ? "low" : undefined,
      );
      expect(pick("400 think value is not supported")).toBe(allowed.has("off") ? "off" : undefined);
      const minimum = levels.find((level) => level !== "off" && allowed.has(level));
      expect(pick("Reasoning is mandatory for this endpoint")).toBe(
        minimum === "high" ? undefined : minimum,
      );
    }
  });

  it("uses the lowest eligible enabled level when the endpoint refuses off", () => {
    expect(
      pickFallbackThinkingLevel({
        message: "Reasoning is mandatory for this endpoint",
        attempted: new Set(["off"]),
        canRetry: (level) => level === "off" || level === "low",
      }),
    ).toBe("low");
    expect(
      pickFallbackThinkingLevel({
        message: "Reasoning is mandatory for this endpoint",
        attempted: new Set(["off", "low"]),
        canRetry: (level) => level === "low" || level === "high",
      }),
    ).toBeUndefined();
  });

  it("skips already attempted values", () => {
    const result = pickFallbackThinkingLevel({
      message: 'Unsupported reasoning_effort. Supported values are: "high", "medium"',
      attempted: new Set(["high"]),
    });
    expect(result).toBe("medium");
  });

  it("deduplicates an implicit off retry for every configured off mapping", () => {
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
    for (const off of levels) {
      for (const level of [off, "off"] as const) {
        expect(
          pickFallbackThinkingLevel({
            model: {
              api: "openai-completions",
              provider: "example",
              id: "mapped",
              reasoning: true,
              thinkingLevelMap: { off },
            },
            message: "400 think value is not supported",
            attempted: new Set([level]),
          }),
        ).toBeUndefined();
      }
    }
  });

  it.each(["on", "low", "enable", "enabled"])(
    "matches %s to an enabled binary switch only once",
    (value) => {
      const pick = (attempted: "off" | "high", mandatory = false) =>
        pickFallbackThinkingLevel({
          model: {
            api: "openai-completions",
            provider: "example",
            id: "binary",
            reasoning: true,
            compat: { thinkingFormat: "qwen" },
          },
          message: `${mandatory ? "Reasoning is mandatory for this endpoint" : "Unsupported reasoning_effort"}. Supported values are: ${value}.`,
          attempted: new Set([attempted]),
          canRetry: (level) => level === "off" || level === "low" || level === "high",
        });
      expect(pick("off")).toBe("low");
      expect(pick("high")).toBeUndefined();
      expect(pick("off", true)).toBe("low");
      expect(pick("high", true)).toBeUndefined();
    },
  );

  it.each([
    ["openrouter", { thinkingFormat: "openrouter", supportsReasoningEffort: false }],
    ["openrouter", { supportedReasoningEfforts: [] }],
    ["together", {}],
    ["example", { thinkingFormat: "together", supportsReasoningEffort: false }],
    ["example", { thinkingFormat: "together", supportedReasoningEfforts: [] }],
    [
      "example",
      {
        thinkingFormat: "qwen-chat-template",
        supportsReasoningEffort: false,
        supportedReasoningEfforts: ["low"],
      },
    ],
  ] as const)("retries a %s switch only once with %j", (provider, compat) => {
    const pick = (level: "low" | "off") =>
      pickFallbackThinkingLevel({
        message: "Unsupported reasoning_effort. Supported values are: on.",
        model: {
          provider,
          api: "openai-completions",
          id: "binary",
          reasoning: true,
          compat,
        },
        attempted: new Set([level]),
        canRetry: (candidate) => candidate === "low" || candidate === "off",
      });
    expect(pick("off")).toBe("low");
    expect(pick("low")).toBeUndefined();
  });

  it.each([false, true])(
    "uses an eligible switch when low is absent (mandatory %s)",
    (mandatory) => {
      const message = mandatory
        ? "Reasoning is mandatory for this endpoint"
        : "Unsupported reasoning_effort";
      expect(
        pickFallbackThinkingLevel({
          model: {
            api: "openai-completions",
            id: "binary",
            provider: "example",
            reasoning: true,
            compat: { thinkingFormat: "qwen" },
          },
          message: message + ". Supported values are: low.",
          attempted: new Set(["off"]),
          canRetry: (level) => level === "off" || level === "high",
        }),
      ).toBe("high");
    },
  );

  it("prefers an explicit none to an omitted Responses effort", () => {
    expect(
      pickFallbackThinkingLevel({
        model: {
          api: "openai-responses",
          id: "custom",
          provider: "example",
          reasoning: true,
          thinkingLevelMap: { low: "none" },
        },
        message: "Unsupported reasoning_effort. Supported values are: none.",
        attempted: new Set(["high"]),
        canRetry: (level) => level === "high" || level === "off" || level === "low",
      }),
    ).toBe("low");
  });

  it("retries logical off when Responses encodes it as none", () => {
    expect(
      pickFallbackThinkingLevel({
        model: {
          api: "openai-responses",
          id: "example",
          provider: "example",
          reasoning: true,
          compat: { supportedReasoningEfforts: ["none", "high"] },
        },
        message: "Unsupported reasoning_effort. Supported values are: off.",
        attempted: new Set(["persistent"]),
        canRetry: (level) => level === "high" || level === "off",
      }),
    ).toBe("off");
  });

  it.each([
    ["minimal", "high", "xhigh"],
    ["extra-high", "high", "minimal"],
    ["extra-high", "minimal", undefined],
  ] as const)("prefers a literal %s over an alias after %s", (minimal, attempted, expected) => {
    expect(
      pickFallbackThinkingLevel({
        model: {
          api: "openai-completions",
          provider: "example",
          id: "scalar",
          reasoning: true,
          thinkingLevelMap: { minimal },
          compat: { supportedReasoningEfforts: [minimal, "high", "xhigh"] },
        },
        message: "Unsupported reasoning_effort. Supported values are: extra-high.",
        attempted: new Set([attempted]),
        canRetry: (level) => level === "minimal" || level === "xhigh" || level === "high",
      }),
    ).toBe(expected);
  });

  it("keeps together scalar effort names distinct from switch aliases", () => {
    const model = {
      api: "openai-completions",
      provider: "together",
      id: "scalar",
      reasoning: true,
      compat: { thinkingFormat: "together", supportsReasoningEffort: true },
    } as const;
    const pick = (value: string) =>
      pickFallbackThinkingLevel({
        model,
        message: `Unsupported reasoning_effort. Supported values are: ${value}.`,
        attempted: new Set(["off"]),
      });
    expect(pick("enabled")).toBeUndefined();
    expect(pick("low")).toBe("low");
  });

  it.each([
    ["openai", "off", "off"],
    ["openai", "none", undefined],
    ["qwen-chat-template", "off", undefined],
    ["together", "off", undefined],
  ] as const)(
    "compares a %s disabled %s against explicit none",
    (thinkingFormat, low, expected) => {
      expect(
        pickFallbackThinkingLevel({
          model: {
            api: "openai-completions",
            id: "custom",
            provider: "example",
            reasoning: true,
            thinkingLevelMap: { low, off: "none" },
            compat: {
              thinkingFormat,
              supportsReasoningEffort: true,
              supportedReasoningEfforts: ["none", "low"],
            },
          },
          message: "Unsupported reasoning_effort. Supported values are: none.",
          attempted: new Set(["low"]),
          canRetry: (level) => level === "low" || level === "off",
        }),
      ).toBe(expected);
    },
  );

  it("compares each literal disabled effort separately from an omitted field", () => {
    for (const offered of ["off", "none"]) {
      for (const first of ["off", "none"]) {
        for (const included of [false, true]) {
          const supportedReasoningEfforts = included ? [offered, "low"] : ["low"];
          const result = pickFallbackThinkingLevel({
            model: {
              api: "openai-completions",
              provider: "example",
              id: "scalar",
              reasoning: true,
              thinkingLevelMap: { low: first, off: offered },
              compat: { supportedReasoningEfforts },
            },
            message: `Unsupported reasoning_effort. Supported values are: ${offered}.`,
            attempted: new Set(["low"]),
            canRetry: (level) => level === "off" || level === "low",
          });
          expect(result).toBe(included && offered !== first ? "off" : undefined);
        }
      }
    }
  });

  it.each([true, false])(
    "compares a template's enabled retries with explicit choice %s",
    (thinkingExplicit) => {
      const result = pickFallbackThinkingLevel({
        model: {
          api: "openai-completions",
          provider: "example",
          id: "template",
          reasoning: true,
          thinkingLevelMap: { high: "tier2", low: "tier1" },
          compat: {
            thinkingFormat: "qwen-chat-template",
            supportedReasoningEfforts: ["tier1", "tier2"],
          },
        },
        message: "Unsupported reasoning_effort. Supported values are: tier1.",
        attempted: new Set(["high"]),
        canRetry: (level) => level === "high" || level === "low",
        thinkingExplicit,
      });
      expect(result).toBe(thinkingExplicit ? "low" : undefined);
    },
  );

  it("matches a mandatory effort against the endpoint's request mapping", () => {
    const model = {
      api: "openai-completions",
      id: "test-model",
      provider: "example",
      reasoning: true,
      thinkingLevelMap: { minimal: "ProviderLow" },
    } as const;
    const message =
      'Reasoning is mandatory for this endpoint. Supported values are: "ProviderLow".';
    expect(pickFallbackThinkingLevel({ message, model, attempted: new Set(["off"]) })).toBe(
      "minimal",
    );
    expect(
      pickFallbackThinkingLevel({ message, model, attempted: new Set(["off", "minimal"]) }),
    ).toBeUndefined();
    expect(
      pickFallbackThinkingLevel({
        message,
        model: {
          ...model,
          compat: { reasoningEffortMap: { minimal: "Other", low: "ProviderLow" } },
        },
        attempted: new Set(["off"]),
      }),
    ).toBe("low");
    expect(
      pickFallbackThinkingLevel({ message, model, attempted: new Set(), canRetry: () => false }),
    ).toBeUndefined();
  });

  it("ranks mandatory retries by wire effort and skips a previously sent alias", () => {
    const model = {
      api: "openai-completions",
      id: "test-model",
      provider: "example",
      reasoning: true,
      thinkingLevelMap: { minimal: "high", low: "low" },
    } as const;
    const message =
      'Reasoning is mandatory for this endpoint. Supported values are: "high", "low".';
    expect(pickFallbackThinkingLevel({ message, model, attempted: new Set(["off"]) })).toBe("low");
    expect(
      pickFallbackThinkingLevel({
        message: 'Reasoning is mandatory for this endpoint. Supported values are: "high".',
        model,
        attempted: new Set(["high"]),
      }),
    ).toBeUndefined();
  });

  it.each([
    ["on", "low", "low"],
    ["tier1", "tier1, tier2", "minimal"],
  ])(
    "matches the provider identifier %s without parsing it as a chat command",
    (minimal, values, expected) => {
      const model = {
        api: "openai-completions",
        id: "test-model",
        provider: "example",
        reasoning: true,
        thinkingLevelMap: { minimal },
      } as const;
      expect(
        pickFallbackThinkingLevel({
          message: `Reasoning is mandatory for this endpoint. Supported values are: ${values}.`,
          model,
          attempted: new Set(["off"]),
        }),
      ).toBe(expected);
    },
  );

  it("keeps punctuation within a quoted provider effort", () => {
    const model = {
      api: "openai-completions",
      id: "test-model",
      provider: "example",
      reasoning: true,
      thinkingLevelMap: { minimal: "provider.low" },
    } as const;
    expect(
      pickFallbackThinkingLevel({
        message:
          'Reasoning is mandatory for this endpoint. Supported values are: "provider.low". Use this only.',
        model,
        attempted: new Set(["off"]),
      }),
    ).toBe("minimal");
  });

  it("uses only the lowest advertised mandatory effort once", () => {
    const pick = (attempted: Set<"off" | "low" | "medium">) =>
      pickFallbackThinkingLevel({
        message:
          'Reasoning is mandatory for this endpoint. Supported values are: "high", "medium", "off".',
        attempted,
        canRetry: (level) => level !== "minimal",
      });
    expect(pick(new Set(["off"]))).toBe("medium");
    expect(pick(new Set(["off", "low", "medium"]))).toBeUndefined();
  });

  it('falls back to "off" when error says "not supported" without listing values', () => {
    const result = pickFallbackThinkingLevel({
      message: '400 think value "low" is not supported for this model',
      attempted: new Set(),
    });
    expect(result).toBe("off");
  });

  it('falls back to "minimal" when the endpoint requires reasoning', () => {
    const result = pickFallbackThinkingLevel({
      message: "400 Reasoning is mandatory for this endpoint and cannot be disabled.",
      attempted: new Set(["off"]),
    });
    expect(result).toBe("minimal");
  });

  it('returns undefined if "off" was already attempted', () => {
    const result = pickFallbackThinkingLevel({
      message: '400 think value "low" is not supported for this model',
      attempted: new Set(["off"]),
    });
    expect(result).toBeUndefined();
  });

  it.each([
    `400 ${JSON.stringify({ error: { message: '"reasoning_effort" is not supported' } })}`,
    "The 'unavailable-reasoning.effort-model' model is not supported when using Codex with a ChatGPT account.",
  ])("does not retry failures without a supported thinking alternative: %s", (message) => {
    const result = pickFallbackThinkingLevel({
      message,
      attempted: new Set(),
    });
    expect(result).toBeUndefined();
  });
});
