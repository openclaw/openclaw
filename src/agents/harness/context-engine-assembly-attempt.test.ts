import { describe, expect, it } from "vitest";
import { resolveContextEngineCompletionRuntimeContext } from "./context-engine-assembly-attempt.js";
import { createAttemptResult } from "./lifecycle.test-support.js";

it("records the attempt's last-call prompt usage for durable turn commits", () => {
  const promptCache = { lastCallUsage: { input: 900, cacheRead: 270_000, total: 270_900 } };
  const params = { provider: "codex", modelId: "gpt-5.4", sessionKey: "session-key" };
  const hostOwned = { ...createAttemptResult(), promptCache };
  const nativeSelected = {
    ...hostOwned,
    runtimeModelSelection: { provider: "openai", model: "x" },
  };
  for (const [result, native] of [
    [hostOwned, false],
    [nativeSelected, true],
  ] as const) {
    const context = resolveContextEngineCompletionRuntimeContext(params, result, native, undefined);
    expect(context.promptCache).toEqual(promptCache);
  }
});

describe("resolveContextEngineCompletionRuntimeContext verified window provenance", () => {
  const baseParams = {
    provider: "acp-antigravity",
    modelId: "gemini-4-neon",
    sessionKey: "session-key",
    modelContextWindow: 200_000,
  };
  const sameModelResult = {
    ...createAttemptResult(),
    runtimeModelSelection: { provider: baseParams.provider, model: baseParams.modelId },
  };

  it.each([
    [
      "modelsConfig 1M window",
      { tokens: 1_048_576, source: "modelsConfig" as const },
      1_048_576,
      1_048_576,
      1_048_576,
    ],
    [
      "model catalog 1M window",
      { tokens: 1_048_576, source: "model" as const },
      1_048_576,
      1_048_576,
      1_048_576,
    ],
    [
      "modelsConfig 1M window capped to smaller effective budget",
      { tokens: 180_000, referenceTokens: 1_048_576, source: "modelsConfig" as const },
      180_000,
      1_048_576,
      180_000,
    ],
    [
      "synthetic default fallback stays placeholder",
      { tokens: 200_000, source: "default" as const },
      200_000,
      200_000,
      200_000,
    ],
    [
      "agentContextTokens source does not override model window",
      { tokens: 180_000, source: "agentContextTokens" as const },
      180_000,
      200_000,
      180_000,
    ],
  ])(
    "handles unpinned matching plugin-harness turn with %s",
    (_label, contextWindowInfo, contextTokenBudget, expectedWindow, expectedBudget) => {
      const context = resolveContextEngineCompletionRuntimeContext(
        { ...baseParams, contextTokenBudget, contextWindowInfo },
        sameModelResult,
        false,
        undefined,
      );
      expect(context).toEqual({
        provider: baseParams.provider,
        modelId: baseParams.modelId,
        modelContextWindow: expectedWindow,
        tokenBudget: expectedBudget,
      });
    },
  );

  it("keeps runtime-reported capacity ahead of configured fallback while preserving host budget", () => {
    const context = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        contextTokenBudget: 1_048_576,
        contextWindowInfo: { tokens: 1_048_576, source: "modelsConfig" },
      },
      {
        ...sameModelResult,
        contextTokens: 900_000,
        contextTokensSource: "runtime",
      },
      false,
      undefined,
    );
    expect(context).toEqual({
      provider: baseParams.provider,
      modelId: baseParams.modelId,
      modelContextWindow: 900_000,
      tokenBudget: 1_048_576,
    });
  });

  it("never leaks verified window metadata across a model switch or synthetic default on pinned turns", () => {
    const switched = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        contextTokenBudget: 1_048_576,
        contextWindowInfo: { tokens: 1_048_576, source: "modelsConfig" },
      },
      {
        ...createAttemptResult(),
        runtimeModelSelection: { provider: "other-provider", model: "other-model" },
      },
      false,
      undefined,
    );
    expect(switched).toEqual({ provider: "other-provider", modelId: "other-model" });

    const pinnedWithoutProvenance = resolveContextEngineCompletionRuntimeContext(
      { ...baseParams },
      sameModelResult,
      true,
      undefined,
    );
    expect(pinnedWithoutProvenance).toEqual({
      provider: baseParams.provider,
      modelId: baseParams.modelId,
    });

    const pinnedWithSyntheticDefault = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        contextTokenBudget: 200_000,
        contextWindowInfo: { tokens: 200_000, source: "default" },
      },
      sameModelResult,
      true,
      undefined,
    );
    expect(pinnedWithSyntheticDefault).toEqual({
      provider: baseParams.provider,
      modelId: baseParams.modelId,
    });

    const pinnedWithVerifiedSameModel = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        contextTokenBudget: 1_048_576,
        contextWindowInfo: { tokens: 1_048_576, source: "modelsConfig" },
      },
      sameModelResult,
      true,
      undefined,
    );
    expect(pinnedWithVerifiedSameModel).toEqual({
      provider: baseParams.provider,
      modelId: baseParams.modelId,
      modelContextWindow: 1_048_576,
    });
  });
});
