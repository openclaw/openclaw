import { describe, expect, it, vi } from "vitest";
import { FailoverError } from "./failover-error.js";
import { LiveSessionModelSwitchError } from "./live-model-switch-error.js";
import { runWithModelFallback as runWithModelFallbackBase } from "./model-fallback-runner.js";
import {
  createModelFallbackConfig,
  makeModelFallbackCfg,
} from "./test-helpers/model-fallback-config-fixture.js";

type FallbackParams<T> = Parameters<typeof runWithModelFallbackBase<T>>[0];
function runWithModelFallback<T>(
  params: Omit<FallbackParams<T>, "cfg" | "provider" | "model"> &
    Partial<Pick<FallbackParams<T>, "cfg" | "provider" | "model">>,
) {
  return runWithModelFallbackBase({
    cfg: makeModelFallbackCfg(),
    provider: "openai",
    model: "gpt-4.1-mini",
    manifestPlugins: [],
    ...params,
  });
}

function configuredFallback(primary: string, fallbacks: string[]) {
  const separator = primary.indexOf("/");
  return {
    cfg: createModelFallbackConfig(primary, fallbacks),
    provider: primary.slice(0, separator),
    model: primary.slice(separator + 1),
  };
}

describe("model fallback live selection", () => {
  const switchTarget = { provider: "anthropic", model: "claude-sonnet-4-6" };
  it.each([true, false])(
    "handles a live switch on the last candidate (target selected=%s)",
    async (selected) => {
      const switchError = new LiveSessionModelSwitchError(switchTarget);
      const run = vi.fn().mockRejectedValue(switchError);
      const error = await runWithModelFallback({
        skipAuthProfileRuntime: true,
        fallbacksOverride: [],
        ...(selected ? switchTarget : {}),
        run,
      }).catch((caught: unknown) => caught);
      if (selected) {
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(LiveSessionModelSwitchError);
        expect(error).toMatchObject({ reason: "unknown" });
      } else {
        expect(error).toBe(switchError);
      }
      expect(run).toHaveBeenCalledOnce();
    },
  );

  it("preserves a later live-session model switch through subsequent failure (#57471)", async () => {
    const switchError = new LiveSessionModelSwitchError(switchTarget);
    const run = vi.fn(async (provider: string, model: string) => {
      if (provider === "openai" && model === "gpt-4.1-mini") {
        throw switchError;
      }
      if (provider === "anthropic" && model === "claude-sonnet-4-6") {
        throw new FailoverError("rate limited", { reason: "rate_limit", provider, model });
      }
      if (provider === "openrouter" && model === "openrouter/deepseek-chat") {
        return "ok";
      }
      throw new Error(`unexpected fallback candidate: ${provider}/${model}`);
    });
    const onError = vi.fn();

    const result = await runWithModelFallback({
      ...configuredFallback("openai/gpt-4.1-mini", [
        "anthropic/claude-haiku-3-5",
        "anthropic/claude-sonnet-4-6",
        "openrouter/deepseek-chat",
      ]),
      skipAuthProfileRuntime: true,
      run,
      onError,
    });
    expect(result).toMatchObject({
      result: "ok",
      provider: "openrouter",
      model: "openrouter/deepseek-chat",
      attempts: [{ provider: "anthropic", model: "claude-sonnet-4-6", reason: "rate_limit" }],
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(run.mock.calls).toMatchObject([
      [
        "openai",
        "gpt-4.1-mini",
        { isFinalFallbackAttempt: false, modelRoutingProvenance: { selectionChanged: false } },
      ],
      [
        "anthropic",
        "claude-sonnet-4-6",
        { isFinalFallbackAttempt: false, modelRoutingProvenance: { selectionChanged: true } },
      ],
      [
        "openrouter",
        "openrouter/deepseek-chat",
        { isFinalFallbackAttempt: true, modelRoutingProvenance: { selectionChanged: true } },
      ],
    ]);
  });

  it.each([
    { current: undefined, next: "profile-b" },
    { current: "profile-a", next: undefined },
  ])(
    "returns a same-model auth-pin change to the retry owner ($current -> $next)",
    async ({ current, next }) => {
      const switchError = new LiveSessionModelSwitchError({
        ...switchTarget,
        authProfileId: next,
        authProfileIdSource: next ? "user" : undefined,
      });
      const run = vi.fn().mockRejectedValue(switchError);
      await expect(
        runWithModelFallback({
          ...switchTarget,
          fallbacksOverride: [],
          skipAuthProfileRuntime: true,
          userLockedAuthProfileId: current,
          run,
        }),
      ).rejects.toBe(switchError);
      expect(run).toHaveBeenCalledOnce();
    },
  );

  it.each([
    configuredFallback("openai/gpt-5.6-luna", []),
    configuredFallback("anthropic/claude-haiku-3-5", ["openai/gpt-5.6-luna"]),
  ])(
    "returns runtime-changing live switches from $provider/$model to the retry owner",
    async (fallback) => {
      const switchError = new LiveSessionModelSwitchError({
        provider: "openai",
        model: "gpt-5.6-luna",
        agentRuntimeOverride: "codex",
      });
      const run = vi.fn().mockRejectedValue(switchError);

      await expect(
        runWithModelFallback({
          skipAuthProfileRuntime: true,
          ...fallback,
          resolveAgentHarnessRuntimeOverride: (provider) =>
            provider === "openai" ? "openclaw" : undefined,
          run,
        }),
      ).rejects.toBe(switchError);
      expect(run).toHaveBeenCalledOnce();
    },
  );
});
