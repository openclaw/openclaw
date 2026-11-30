import { describe, expect, it, vi } from "vitest";
import { FailoverError } from "./failover-error.js";
import type { ModelFallbackRunOptions } from "./model-fallback-attempt.js";
import { runWithModelFallback } from "./model-fallback-runner.js";

describe("fallback candidates with an explicit auth profile", () => {
  it("retries the same model with its next auth profile after a rate limit", async () => {
    const run = vi.fn(
      async (provider: string, model: string, options?: ModelFallbackRunOptions) => {
        if (!options?.authProfileId) {
          throw new FailoverError(`${provider}/${model} rate limited`, {
            reason: "rate_limit",
            provider,
            model,
          });
        }
        return `${provider}/${model}@${options.authProfileId}`;
      },
    );

    const result = await runWithModelFallback({
      cfg: { plugins: { enabled: false } },
      provider: "anthropic",
      model: "claude-opus-5-5",
      fallbacksOverride: ["anthropic/claude-opus-5-5@anthropic:katalyst", "openai/gpt-6.2-sol"],
      skipAuthProfileRuntime: true,
      manifestPlugins: [],
      run,
    });

    expect(result.result).toBe("anthropic/claude-opus-5-5@anthropic:katalyst");
    expect(
      run.mock.calls.map(([provider, model, options]) => [provider, model, options?.authProfileId]),
    ).toEqual([
      ["anthropic", "claude-opus-5-5", undefined],
      ["anthropic", "claude-opus-5-5", "anthropic:katalyst"],
    ]);
  });
});
