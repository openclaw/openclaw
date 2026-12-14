import { describe, expect, it, vi } from "vitest";
import {
  connectUserModelAccount,
  updateUserModelAuthProfile,
} from "../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { ensureAuthProfileStore } from "./auth-profiles/store-runtime.js";
import { FailoverError } from "./failover-error.js";
import { AgentHarnessPreflightError } from "./harness/errors.js";
import { isFallbackSummaryError, type ModelFallbackRunFn } from "./model-fallback-attempt.js";
import {
  markProbeAttempt,
  releaseProbeAttempt,
  resolveCooldownDecision,
  resolveProbeThrottleKey,
} from "./model-fallback-cooldown.js";
import { runWithModelFallback } from "./model-fallback-runner.js";

describe("personal account fallback cooldown summaries", () => {
  it("refreshes selected cooldown with authored order", async () => {
    await withOpenClawTestState(
      { layout: "home", prefix: "fallback-personal-expiry-" },
      async (state) => {
        const person = ensureProfileForEmail("alice@example.test");
        const { authProfileId } = connectUserModelAccount({
          ownerProfileId: person.id,
          credential: { type: "api_key", provider: "personal-provider", key: "synthetic-key" },
          assertCurrent() {},
        });
        const expiry = Date.now() + 120_000;
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            "personal-provider:shared": {
              type: "api_key",
              provider: "personal-provider",
              key: "synthetic-shared-key",
            },
          },
          usageStats: {
            "personal-provider:shared": {
              cooldownUntil: expiry + 600_000,
              cooldownReason: "rate_limit",
            },
          },
        });
        const attempted: string[] = [];
        let failure: unknown;
        try {
          await runWithModelFallback({
            cfg: {
              plugins: { enabled: false },
              auth: { order: { "personal-provider": ["personal-provider:shared"] } },
            },
            agentDir: state.agentDir(),
            provider: "personal-provider",
            model: "test-model",
            fallbacksOverride: ["backup-provider/test-model"],
            userLockedAuthProfileId: authProfileId,
            manifestPlugins: [],
            run: async (provider) => {
              attempted.push(provider);
              if (provider === "personal-provider") {
                updateUserModelAuthProfile(authProfileId, (account) => {
                  account.usageStats = {
                    cooldownUntil: expiry,
                    cooldownReason: "rate_limit",
                    cooldownModel: "test-model",
                  };
                  return true;
                });
              }
              throw Object.assign(new Error("synthetic rate limit"), { status: 429 });
            },
          });
        } catch (error) {
          failure = error;
        }
        expect(attempted).toEqual(["personal-provider", "backup-provider"]);
        expect(isFallbackSummaryError(failure)).toBe(true);
        if (!isFallbackSummaryError(failure)) {
          throw failure;
        }
        expect(failure.soonestCooldownExpiry).toBe(expiry);
        expect(ensureAuthProfileStore(state.agentDir()).profiles).not.toHaveProperty(authProfileId);
      },
    );
  });
});

describe("cooldown probe reservations", () => {
  const withCooldownedProbe = async <T>(
    label: string,
    run: ModelFallbackRunFn<T>,
    verify: (invoke: () => ReturnType<typeof runWithModelFallback>) => Promise<void>,
  ) => {
    await withOpenClawTestState({ layout: "home", prefix: label }, async (state) => {
      const profileId = `openai:${label}`;
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          [profileId]: { type: "api_key", provider: "openai", key: "synthetic-openai-key" },
        },
        usageStats: {
          [profileId]: {
            cooldownUntil: Date.now() + 120_000,
            cooldownReason: "rate_limit",
            cooldownModel: "gpt-4.1-mini",
          },
        },
      });
      await verify(() =>
        runWithModelFallback({
          cfg: {
            plugins: { enabled: false },
            auth: { order: { openai: [profileId] } },
            agents: { defaults: { model: { primary: "openai/gpt-4.1-mini", fallbacks: [] } } },
          },
          agentDir: state.agentDir(),
          provider: "openai",
          model: "gpt-4.1-mini",
          fallbacksOverride: [],
          manifestPlugins: [],
          skipAuthProfileRuntime: false,
          run,
        }),
      );
    });
  };

  it("only releases the cooldown probe reservation it owns", () => {
    const now = 1700000000000;
    const throttleKey = resolveProbeThrottleKey("openai", `probe-${crypto.randomUUID()}`);
    const decision = (at: number) =>
      resolveCooldownDecision({
        candidate: { provider: "openai", model: "gpt-4.1-mini" },
        isPrimary: true,
        requestedModel: true,
        hasFallbackCandidates: false,
        now: at,
        probeThrottleKey: throttleKey,
        authRuntime: {
          getSoonestCooldownExpiry: () => null,
          resolveProfilesUnavailableReason: () => "rate_limit",
        },
        authStore: { version: 1, profiles: {}, usageStats: {} },
        profileIds: ["openai-profile-1"],
      });
    const first = markProbeAttempt(now, throttleKey);
    const current = markProbeAttempt(now, throttleKey);

    releaseProbeAttempt(first);
    expect(decision(now + 29_999)).toEqual({ type: "suspend_session", reason: "rate_limit" });

    releaseProbeAttempt(current);
    expect(decision(now + 29_999)).toEqual({
      type: "attempt",
      reason: "rate_limit",
      markProbe: true,
    });
  });
  it("releases a probe reservation returned by harness preflight", async () => {
    const preflightError = new AgentHarnessPreflightError("local harness preflight failed");
    const run = vi
      .fn<ModelFallbackRunFn<string>>(async () => "primary recovered")
      .mockRejectedValueOnce(preflightError);
    await withCooldownedProbe("fallback-preflight-probe-failure", run, async (invoke) => {
      await expect(invoke()).rejects.toBe(preflightError);
      await expect(invoke()).resolves.toMatchObject({
        outcome: "completed",
        result: "primary recovered",
      });
      expect(run).toHaveBeenCalledTimes(2);
    });
  });
  it("retries after the execution owner releases an unstarted probe", async () => {
    const run = vi
      .fn<ModelFallbackRunFn<string>>(async () => "primary recovered")
      .mockImplementationOnce(async (_provider, _model, options) => {
        expect(options?.releaseUnstartedProbe).toBeTypeOf("function");
        options?.releaseUnstartedProbe?.();
        throw new Error("unstarted execution owner refusal");
      });
    await withCooldownedProbe("fallback-execution-owner-probe-refusal", run, async (invoke) => {
      await expect(invoke()).rejects.toThrow("unstarted execution owner refusal");
      await expect(invoke()).resolves.toMatchObject({
        outcome: "completed",
        result: "primary recovered",
      });
      expect(run).toHaveBeenCalledTimes(2);
    });
  });
  it("reserves a probe before another turn can pass the cooldown decision", async () => {
    const run = vi.fn<ModelFallbackRunFn<string>>(async () => "primary probe completed");
    await withCooldownedProbe("fallback-concurrent-probe-reservation", run, async (invoke) => {
      const outcomes = await Promise.allSettled([invoke(), invoke()]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      expect(run).toHaveBeenCalledOnce();
    });
  });
  it("keeps a cooldowned primary throttled after a provider failure", async () => {
    const run = vi.fn<ModelFallbackRunFn<string>>(async () => {
      throw new FailoverError("synthetic provider rate limit", {
        reason: "rate_limit",
        provider: "openai",
        model: "gpt-4.1-mini",
        status: 429,
      });
    });
    await withCooldownedProbe("fallback-provider-probe-failure", run, async (invoke) => {
      await expect(invoke()).rejects.toThrow("synthetic provider rate limit");
      expect(run).toHaveBeenCalledOnce();
      await expect(invoke()).rejects.toThrow(/cooldown/);
      expect(run).toHaveBeenCalledOnce();
    });
  });
});
