import { describe, expect, it } from "vitest";
import { resolveCacheRetention } from "./prompt-cache-retention.js";

describe("prompt cache retention", () => {
  it("forwards native ChatGPT retention", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "openai",
        "openai-chatgpt-responses",
        "gpt-5.6-sol",
        undefined,
        "https://chatgpt.com/backend-api/codex",
      ),
    ).toBe("long");
  });

  it.each([undefined, "none"] as const)(
    "honors explicit retention %s for Anthropic-marker completions without cache keys",
    (cacheRetention) => {
      expect(
        resolveCacheRetention({ cacheRetention }, "custom", "openai-completions", "qwen-plus", {
          cacheControlFormat: "anthropic",
        }),
      ).toBe(cacheRetention);
    },
  );

  it("passes explicit cacheRetention through for direct Google models", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "google",
        "google-generative-ai",
        "gemini-3.1-pro-preview",
      ),
    ).toBe("long");
  });

  it("maps legacy cacheControlTtl for direct Google models", () => {
    expect(
      resolveCacheRetention(
        { cacheControlTtl: "5m" },
        "google",
        "google-generative-ai",
        "gemini-2.5-flash",
      ),
    ).toBe("short");
  });

  it("does not default cacheRetention for direct Google models without explicit config", () => {
    expect(
      resolveCacheRetention(undefined, "google", "google-generative-ai", "gemini-3.1-pro-preview"),
    ).toBeUndefined();
  });

  it("passes explicit cacheRetention through for openai-completions providers when supportsPromptCacheKey (issue #81281)", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBe("long");
    expect(
      resolveCacheRetention(
        { cacheRetention: "short" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBe("short");
    expect(
      resolveCacheRetention(
        { cacheRetention: "none" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBe("none");
  });

  it("keeps undocumented cacheRetention values outside the Bedrock runtime contract", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "standard" },
        "amazon-bedrock",
        "openai-completions",
        "us.anthropic.claude-sonnet-4-6",
      ),
    ).toBeUndefined();
  });

  it("does not honor explicit cacheRetention for openai-completions without supportsPromptCacheKey", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "amazon-bedrock",
        "openai-completions",
        "amazon.nova-micro-v1:0",
      ),
    ).toBeUndefined();
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: false },
      ),
    ).toBeUndefined();
  });

  it("returns undefined for openai-completions without explicit cacheRetention", () => {
    expect(
      resolveCacheRetention(undefined, "omlx-local", "openai-completions", "local_model", {
        supportsPromptCacheKey: true,
      }),
    ).toBeUndefined();
    expect(
      resolveCacheRetention({}, "omlx-local", "openai-completions", "local_model", {
        supportsPromptCacheKey: true,
      }),
    ).toBeUndefined();
  });

  it("does not map legacy cacheControlTtl for openai-completions prompt-cache-key providers", () => {
    expect(
      resolveCacheRetention(
        { cacheControlTtl: "1h" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBeUndefined();
    expect(
      resolveCacheRetention(
        { cacheControlTtl: "5m" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBeUndefined();
  });
});
