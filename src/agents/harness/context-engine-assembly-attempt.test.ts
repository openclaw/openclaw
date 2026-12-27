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
      "verified 1M window without lower input cap",
      200_000,
      1_048_576,
      1_048_576,
      1_048_576,
      1_048_576,
    ],
    [
      "verified 1M window with lower configured contextTokens cap",
      200_000,
      1_048_576,
      180_000,
      1_048_576,
      180_000,
    ],
    [
      "already-resolved 1M modelContextWindow with lower input cap and no separate verified window",
      1_048_576,
      undefined,
      180_000,
      1_048_576,
      180_000,
    ],
    [
      "catalog 1.05M modelContextWindow with lower catalog contextTokens cap",
      1_050_000,
      1_050_000,
      272_000,
      1_050_000,
      272_000,
    ],
    [
      "synthetic placeholder without verified window stays placeholder",
      200_000,
      undefined,
      180_000,
      200_000,
      180_000,
    ],
  ])(
    "handles unpinned matching plugin-harness turn with %s",
    (
      _label,
      modelContextWindow,
      verifiedModelContextWindow,
      contextTokenBudget,
      expectedWindow,
      expectedBudget,
    ) => {
      const context = resolveContextEngineCompletionRuntimeContext(
        {
          ...baseParams,
          modelContextWindow,
          verifiedModelContextWindow,
          contextTokenBudget,
        },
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

  it("keeps uncapped runtime capacity ahead of verified window while rejecting capped runtime-configured overrides", () => {
    const uncapped = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        contextTokenBudget: 180_000,
        verifiedModelContextWindow: 1_048_576,
      },
      {
        ...sameModelResult,
        contextTokens: 900_000,
        contextTokensSource: "runtime",
      },
      false,
      undefined,
    );
    expect(uncapped).toEqual({
      provider: baseParams.provider,
      modelId: baseParams.modelId,
      modelContextWindow: 900_000,
      tokenBudget: 180_000,
    });

    const cappedUnpinned = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        modelContextWindow: 1_048_576,
        verifiedModelContextWindow: 1_048_576,
        contextTokenBudget: 180_000,
        authoredContextTokenCap: 180_000,
      },
      {
        ...sameModelResult,
        contextTokens: 180_000,
        contextTokensSource: "runtime-configured",
      },
      false,
      undefined,
    );
    expect(cappedUnpinned).toEqual({
      provider: baseParams.provider,
      modelId: baseParams.modelId,
      modelContextWindow: 1_048_576,
      tokenBudget: 180_000,
    });

    const cappedPinnedWithVerifiedWindow = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        verifiedModelContextWindow: 1_048_576,
        authoredContextTokenCap: 180_000,
      },
      {
        ...sameModelResult,
        contextTokens: 180_000,
        contextTokensSource: "runtime-configured",
      },
      true,
      undefined,
    );
    expect(cappedPinnedWithVerifiedWindow).toEqual({
      provider: baseParams.provider,
      modelId: baseParams.modelId,
      modelContextWindow: 1_048_576,
      tokenBudget: 180_000,
    });

    const cappedPinnedWithoutVerifiedWindow = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        authoredContextTokenCap: 500_000,
      },
      {
        ...sameModelResult,
        contextTokens: 475_000,
        contextTokensSource: "runtime-configured",
      },
      true,
      undefined,
    );
    expect(cappedPinnedWithoutVerifiedWindow).toEqual({
      provider: baseParams.provider,
      modelId: baseParams.modelId,
      modelContextWindow: 475_000,
      tokenBudget: 475_000,
    });
  });

  it("never leaks verified window metadata across a model switch or unverified pinned turns", () => {
    const switched = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        contextTokenBudget: 1_048_576,
        verifiedModelContextWindow: 1_048_576,
      },
      {
        ...createAttemptResult(),
        runtimeModelSelection: { provider: "other-provider", model: "other-model" },
      },
      false,
      undefined,
    );
    expect(switched).toEqual({ provider: "other-provider", modelId: "other-model" });

    const pinnedWithoutVerifiedWindow = resolveContextEngineCompletionRuntimeContext(
      { ...baseParams, contextTokenBudget: 180_000 },
      sameModelResult,
      true,
      undefined,
    );
    expect(pinnedWithoutVerifiedWindow).toEqual({
      provider: baseParams.provider,
      modelId: baseParams.modelId,
    });

    const pinnedWithVerifiedSameModel = resolveContextEngineCompletionRuntimeContext(
      {
        ...baseParams,
        contextTokenBudget: 180_000,
        verifiedModelContextWindow: 1_048_576,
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
