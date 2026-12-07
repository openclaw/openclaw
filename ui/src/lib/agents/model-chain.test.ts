import { describe, expect, it } from "vitest";
import {
  buildModelChainSetting,
  modelChainEntryFromRef,
  modelChainEntryKey,
  modelChainEntryToRef,
  readModelChainFallbacks,
  readModelChainPrimary,
  validateModelChain,
} from "./model-chain.ts";

const entry = (model: string, profile = "", thinking = "") => ({ model, profile, thinking });

describe("model chain read/build", () => {
  it("keeps the bare-string primary shape when only the primary is set", () => {
    const setting = buildModelChainSetting(entry("anthropic/claude-opus-5-5"), []);
    expect(setting).toBe("anthropic/claude-opus-5-5");
  });

  it("clears the key when the chain is empty", () => {
    expect(buildModelChainSetting(entry(""), [])).toBeUndefined();
  });

  it("writes primary, primary thinking and per-entry fallbacks", () => {
    const setting = buildModelChainSetting(
      entry("anthropic/claude-opus-5-5", "anthropic:personal", "high"),
      [entry("anthropic/claude-opus-5-5", "anthropic:work"), entry("openai/gpt-5.4", "", "medium")],
    );
    expect(setting).toEqual({
      primary: "anthropic/claude-opus-5-5@anthropic:personal",
      primaryThinking: "high",
      fallbacks: [
        "anthropic/claude-opus-5-5@anthropic:work",
        { model: "openai/gpt-5.4", thinking: "medium" },
      ],
    });
  });

  it("writes a fallback-only override when there is no primary", () => {
    expect(buildModelChainSetting(entry(""), [entry("openai/gpt-5.4")])).toEqual({
      fallbacks: ["openai/gpt-5.4"],
    });
  });

  it("round-trips profile and thinking through read", () => {
    const setting = buildModelChainSetting(
      entry("anthropic/claude-opus-5-5", "anthropic:personal", "high"),
      [entry("openai/gpt-5.4", "", "medium")],
    );
    expect(readModelChainPrimary(setting)).toEqual(
      entry("anthropic/claude-opus-5-5", "anthropic:personal", "high"),
    );
    expect(readModelChainFallbacks(setting)).toEqual([entry("openai/gpt-5.4", "", "medium")]);
  });

  it("reads the same model on two profiles as two distinct entries", () => {
    const setting = {
      primary: "anthropic/claude-opus-5-5@anthropic:personal",
      fallbacks: ["anthropic/claude-opus-5-5@anthropic:work"],
    };
    expect(readModelChainPrimary(setting)).toEqual(
      entry("anthropic/claude-opus-5-5", "anthropic:personal"),
    );
    expect(readModelChainFallbacks(setting)).toEqual([
      entry("anthropic/claude-opus-5-5", "anthropic:work"),
    ]);
  });

  it("splits and rebuilds refs, dropping an empty profile suffix", () => {
    expect(modelChainEntryFromRef("openai/gpt-5.4@work")).toEqual(entry("openai/gpt-5.4", "work"));
    expect(modelChainEntryToRef(entry("openai/gpt-5.4"))).toBe("openai/gpt-5.4");
    expect(modelChainEntryToRef(entry(""))).toBe("");
  });

  it("ignores malformed stored fallback entries", () => {
    expect(readModelChainFallbacks({ fallbacks: [42, { thinking: "high" }, null] })).toEqual([]);
  });
});

describe("model chain round-trip preserves the authored shape", () => {
  const roundTrip = (setting: unknown) =>
    buildModelChainSetting(
      readModelChainPrimary(setting),
      readModelChainFallbacks(setting),
      setting,
    );

  it("keeps a bare-string primary", () => {
    expect(roundTrip("anthropic/claude-opus-5-5")).toBe("anthropic/claude-opus-5-5");
  });

  it("keeps an object primary with an empty fallback list", () => {
    const setting = { primary: "anthropic/claude-opus-5-5", fallbacks: [] };
    expect(roundTrip(setting)).toEqual(setting);
  });

  it("keeps an object primary with fallbacks", () => {
    const setting = {
      primary: "anthropic/claude-opus-5-5",
      fallbacks: ["openai/gpt-5.4", "deepseek/deepseek-chat"],
    };
    expect(roundTrip(setting)).toEqual(setting);
  });

  it("keeps the authored primary when the last fallback is cleared", () => {
    const setting = { primary: "anthropic/claude-opus-5-5", fallbacks: ["openai/gpt-5.4"] };
    expect(buildModelChainSetting(readModelChainPrimary(setting), [], setting)).toEqual({
      primary: "anthropic/claude-opus-5-5",
      fallbacks: [],
    });
  });

  it("keeps an authored empty fallback list instead of re-inheriting the global chain", () => {
    const setting = { fallbacks: ["openai/gpt-5.4"] };
    expect(buildModelChainSetting(readModelChainPrimary(setting), [], setting)).toEqual({
      fallbacks: [],
    });
  });
});

describe("validateModelChain", () => {
  const profiles = new Set(["anthropic:work", "anthropic:personal"]);

  it("accepts a distinct ordered chain", () => {
    expect(
      validateModelChain(
        [
          entry("anthropic/claude-opus-5-5", "anthropic:personal"),
          entry("anthropic/claude-opus-5-5", "anthropic:work"),
          entry("openai/gpt-5.4"),
        ],
        profiles,
      ),
    ).toEqual([null, null, null]);
  });

  it("flags a duplicate model and profile combination", () => {
    expect(
      validateModelChain(
        [entry("openai/gpt-5.4"), entry("openai/gpt-5.4"), entry("openai/gpt-5.4", "", "")],
        profiles,
      ),
    ).toEqual([null, "duplicate", "duplicate"]);
  });

  it("treats the same model on two profiles as distinct", () => {
    expect(
      validateModelChain(
        [
          entry("anthropic/claude-opus-5-5", "anthropic:work"),
          entry("anthropic/claude-opus-5-5", "anthropic:personal"),
        ],
        profiles,
      ),
    ).toEqual([null, null]);
  });

  it("flags an unknown auth profile", () => {
    expect(validateModelChain([entry("openai/gpt-5.4", "ghost:profile")], profiles)).toEqual([
      "unknownProfile",
    ]);
  });

  it("flags a known auth profile that belongs to another provider", () => {
    expect(validateModelChain([entry("openai/gpt-5.4", "anthropic:work")], profiles)).toEqual([
      "profileProviderMismatch",
    ]);
  });

  it("flags a profile or thinking level without a model", () => {
    expect(validateModelChain([entry("", "anthropic:work")], profiles)).toEqual([
      "profileWithoutModel",
    ]);
    expect(validateModelChain([entry("", "", "high")], profiles)).toEqual(["thinkingWithoutModel"]);
    expect(validateModelChain([entry("")], profiles)).toEqual([null]);
  });

  it("is case-insensitive for duplicate detection", () => {
    expect(modelChainEntryKey(entry("OpenAI/GPT-5.4"))).toBe(
      modelChainEntryKey(entry("openai/gpt-5.4")),
    );
  });
});
