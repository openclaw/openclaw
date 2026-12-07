import { describe, expect, it } from "vitest";
import {
  normalizeAgentModelSelectionForConfig,
  resolveAgentModelChainEntries,
  resolveAgentModelFallbackEntries,
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryThinkingValue,
  resolveAgentModelPrimaryValue,
  resolveSelectedModelFallbacksOverride,
} from "./model-input.js";
import { AgentModelSchema } from "./zod-schema.agent-model.js";

describe("AgentModelSchema model chain", () => {
  it("keeps the legacy string and string-list shapes valid", () => {
    expect(AgentModelSchema.parse("anthropic/claude-opus-5-5")).toBe("anthropic/claude-opus-5-5");
    const legacy = {
      primary: "anthropic/claude-opus-5-5",
      fallbacks: ["openai/gpt-5.4", "deepseek/deepseek-chat"],
    };
    expect(AgentModelSchema.parse(legacy)).toEqual(legacy);
  });

  it("accepts a per-entry reasoning level on object fallback entries", () => {
    const chain = {
      primary: "anthropic/claude-opus-5-5@anthropic:personal",
      primaryThinking: "high",
      fallbacks: [
        "anthropic/claude-opus-5-5@anthropic:work",
        { model: "openai/gpt-5.4", thinking: "medium" },
      ],
    };
    expect(AgentModelSchema.parse(chain)).toEqual(chain);
  });

  it("rejects an unknown reasoning level and unknown entry keys", () => {
    expect(() =>
      AgentModelSchema.parse({ fallbacks: [{ model: "openai/gpt-5.4", thinking: "turbo" }] }),
    ).toThrow();
    expect(() =>
      AgentModelSchema.parse({ fallbacks: [{ model: "openai/gpt-5.4", effort: "high" }] }),
    ).toThrow();
  });
});

describe("model chain resolvers", () => {
  const chain = {
    primary: "anthropic/claude-opus-5-5@anthropic:personal",
    primaryThinking: "high",
    fallbacks: [
      "anthropic/claude-opus-5-5@anthropic:work",
      { model: "openai/gpt-5.4", thinking: "medium" },
      "deepseek/deepseek-chat",
    ],
  };

  it("reads fallback refs in order, dropping the object form to its ref", () => {
    expect(resolveAgentModelFallbackValues(chain)).toEqual([
      "anthropic/claude-opus-5-5@anthropic:work",
      "openai/gpt-5.4",
      "deepseek/deepseek-chat",
    ]);
  });

  it("reads fallback entries losslessly, keeping each reasoning level", () => {
    expect(resolveAgentModelFallbackEntries(chain)).toEqual([
      { model: "anthropic/claude-opus-5-5@anthropic:work" },
      { model: "openai/gpt-5.4", thinking: "medium" },
      { model: "deepseek/deepseek-chat" },
    ]);
  });

  it("reads the full chain: primary first, then fallbacks, with profile and reasoning", () => {
    expect(resolveAgentModelChainEntries(chain)).toEqual([
      { model: "anthropic/claude-opus-5-5@anthropic:personal", thinking: "high" },
      { model: "anthropic/claude-opus-5-5@anthropic:work" },
      { model: "openai/gpt-5.4", thinking: "medium" },
      { model: "deepseek/deepseek-chat" },
    ]);
  });

  it("keeps the same model with two auth profiles as two ordered entries", () => {
    const entries = resolveAgentModelChainEntries({
      primary: "anthropic/claude-opus-5-5@anthropic:personal",
      fallbacks: ["anthropic/claude-opus-5-5@anthropic:work"],
    });
    expect(entries).toEqual([
      { model: "anthropic/claude-opus-5-5@anthropic:personal" },
      { model: "anthropic/claude-opus-5-5@anthropic:work" },
    ]);
  });

  it("exposes the primary thinking level and primary ref separately", () => {
    expect(resolveAgentModelPrimaryValue(chain)).toBe(
      "anthropic/claude-opus-5-5@anthropic:personal",
    );
    expect(resolveAgentModelPrimaryThinkingValue(chain)).toBe("high");
    expect(resolveAgentModelPrimaryThinkingValue({ primary: "openai/gpt-5.4" })).toBeUndefined();
  });

  it("projects object-form fallbacks to refs for the fallback override contract", () => {
    expect(resolveSelectedModelFallbacksOverride(chain)).toEqual([
      "anthropic/claude-opus-5-5@anthropic:work",
      "openai/gpt-5.4",
      "deepseek/deepseek-chat",
    ]);
    expect(resolveSelectedModelFallbacksOverride({ primary: "openai/gpt-5.4" })).toEqual([]);
    expect(resolveSelectedModelFallbacksOverride({ fallbacks: [] })).toEqual([]);
    expect(resolveSelectedModelFallbacksOverride(undefined)).toBeUndefined();
  });

  it("ignores malformed fallback entries instead of leaking them into the runtime list", () => {
    const malformed = { fallbacks: ["openai/gpt-5.4", 42, { thinking: "high" }, null] };
    expect(resolveAgentModelFallbackValues(malformed)).toEqual(["openai/gpt-5.4"]);
  });
});

describe("normalizeAgentModelSelectionForConfig", () => {
  it("returns unchanged legacy config by identity (no migration)", () => {
    const legacy = {
      primary: "anthropic/claude-opus-5-5",
      fallbacks: ["openai/gpt-5.4", "deepseek/deepseek-chat"],
    };
    expect(normalizeAgentModelSelectionForConfig(legacy)).toBe(legacy);
  });

  it("normalizes the model ref inside object fallback entries, preserving thinking", () => {
    const input = {
      primary: "openai/gpt-5.4",
      fallbacks: [{ model: "google/gemini-3-pro-preview", thinking: "high" }],
    };
    expect(normalizeAgentModelSelectionForConfig(input)).toEqual({
      primary: "openai/gpt-5.4",
      fallbacks: [{ model: "google/gemini-3.1-pro-preview", thinking: "high" }],
    });
  });

  it("keeps an already-normalized object entry by reference", () => {
    const entry = { model: "openai/gpt-5.4", thinking: "high" as const };
    const input = { fallbacks: [entry] };
    const normalized = normalizeAgentModelSelectionForConfig(input) as {
      fallbacks: unknown[];
    };
    expect(normalized.fallbacks[0]).toBe(entry);
  });
});
