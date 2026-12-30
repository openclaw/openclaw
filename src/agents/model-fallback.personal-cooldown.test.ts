import crypto from "node:crypto";
import { vi, describe, expect, it, onTestFinished } from "vitest";
import { buildKnownAgentRunFailureReplyPayload } from "../auto-reply/reply/agent-runner-failure-reply.js";
import * as providerRuntime from "../plugins/provider-runtime.runtime.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  connectUserModelAccount,
  updateUserModelAuthProfile,
} from "../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as authRuntime from "./auth-profiles.runtime.js";
import {
  createApiKeyCredential,
  createOAuthRefreshCredential,
} from "./auth-profiles/credential-fixtures.test-support.js";
import { ensureAuthProfileStore } from "./auth-profiles/store-runtime.js";
import { FailoverError } from "./failover-error.js";
import { AgentHarnessPreflightError } from "./harness/errors.js";
import { isFallbackSummaryError, type ModelFallbackRunFn } from "./model-fallback-attempt.js";
import { prepareCooldownProbeAttempt } from "./model-fallback-cooldown.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
import * as sessionSuspension from "./session-suspension.js";
import { createModelFallbackConfig } from "./test-helpers/model-fallback-config-fixture.js";

function prepareRateLimitedProbe(provider: string, model: string, agentDir: string) {
  return prepareCooldownProbeAttempt({
    candidate: { provider, model, routeOrigin: "requested", routeResolution: "resolved" },
    isPrimary: true,
    requestedModel: true,
    hasFallbackCandidates: false,
    hasRemainingCandidate: false,
    isAgentHarnessPreflightFailure: false,
    authRuntime: {
      ...authRuntime,
      isProfileInCooldown: () => true,
      resolveProfilesUnavailableReason: () => "rate_limit",
    },
    authStore: { version: 1, profiles: {} },
    candidateAuthProfileIds: ["primary"],
    transientProbeAlreadyUsed: false,
    agentDir,
    pushSkippedAttempt: () => {},
    observeCandidateDecision: async () => {},
    onTerminalSessionSuspension: () => {},
  });
}

describe("personal account fallback cooldown summaries", () => {
  it.each([
    "configured-unavailable",
    "unexpected",
    "stop before claim",
    "stop after claim",
    "observer deadline",
  ] as const)("handles %s after a WHAM 401", async (outcome) => {
    await withOpenClawTestState({ layout: "home", prefix: "wham-refresh-" }, async (state) => {
      const profileId = "openai:default";
      const blockedUntil = Date.now() + 86_400_000;
      const credential = createOAuthRefreshCredential({
        expires: blockedUntil,
        accountId: "fixture",
      });
      const block = { blockedUntil, blockedReason: "subscription_limit", blockedSource: "wham" };
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          [profileId]: credential,
          "backup:default": createApiKeyCredential("backup", "fixture"),
        },
        usageStats: { [profileId]: block },
      });
      const response = createDeferredCore<Response>();
      const requested = createDeferredCore();
      const dispatched = createDeferredCore();
      const release = createDeferredCore();
      const wham = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
        requested.resolve();
        return response.promise;
      });
      const capability = vi.spyOn(
        providerRuntime,
        "resolveProviderOAuthRefreshCapabilityWithPlugin",
      );
      const rotated = { ...credential, access: "rotated-access", refresh: "rotated-refresh" };
      const refresh = vi
        .spyOn(providerRuntime, "resolveProviderOAuthCredentialWithPlugin")
        .mockImplementation(async () => {
          dispatched.resolve();
          await release.promise;
          return { status: "available", credential: rotated, apiKey: rotated.access };
        });
      onTestFinished(() => {
        vi.useRealTimers();
        wham.mockRestore();
        capability.mockRestore();
        refresh.mockRestore();
      });
      if (outcome === "unexpected") {
        capability.mockRejectedValue(new Error("unexpected capability failure"));
      } else {
        capability.mockResolvedValue({
          status: outcome === "configured-unavailable" ? outcome : "available",
        });
      }
      const agentDir = state.agentDir();
      const run = vi.fn(async (provider: string) => provider);
      const start = (abortSignal?: AbortSignal) =>
        runWithModelFallback({
          abortSignal,
          cfg: createModelFallbackConfig("openai/primary", ["backup/healthy"]),
          provider: "openai",
          model: "primary",
          agentDir,
          manifestPlugins: [],
          run,
        });
      const controller = new AbortController();
      const work = new AsyncWorkScope();
      const result = work.run(() => start(controller.signal));
      let stoppedResult = false;
      void result.catch(() => {
        stoppedResult = true;
      });
      let claimedStore:
        | Awaited<ReturnType<typeof authRuntime.ensureAuthProfileStoreAsync>>
        | undefined;
      const stopped = outcome === "stop before claim" || outcome === "stop after claim";
      const claimed = outcome === "stop after claim" || outcome === "observer deadline";
      try {
        await Promise.race([requested.promise, result]);
        if (outcome === "stop before claim") {
          controller.abort();
          release.resolve();
        }
        if (outcome === "observer deadline") {
          vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
        }
        response.resolve(new Response(null, { status: 401 }));
        if (claimed) {
          await Promise.race([dispatched.promise, result]);
          expect(refresh).toHaveBeenCalledOnce();
          claimedStore = await authRuntime.ensureAuthProfileStoreAsync(agentDir);
          if (outcome === "stop after claim") {
            controller.abort();
            await new Promise<void>((resolve) => {
              setImmediate(resolve);
            });
            expect(stoppedResult).toBe(true);
          } else {
            await vi.advanceTimersByTimeAsync(119_999);
            expect(run).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            vi.useRealTimers();
          }
        }
        if (stopped) {
          await expect(result).rejects.toMatchObject({ name: "AbortError" });
          expect(run).not.toHaveBeenCalled();
        } else if (outcome === "unexpected") {
          await expect(result).rejects.toThrow("unexpected capability failure");
          expect(run).not.toHaveBeenCalled();
        } else {
          await expect(result).resolves.toMatchObject({ result: "backup" });
          expect(run).toHaveBeenCalledOnce();
        }
        const store = await authRuntime.ensureAuthProfileStoreAsync(agentDir);
        const stats = store.usageStats?.[profileId];
        if (claimedStore) {
          expect(store.profiles[profileId]).toEqual(claimedStore.profiles[profileId]);
          expect(stats).toEqual(claimedStore.usageStats?.[profileId]);
        }
        expect(stats).toMatchObject({ ...block, lastProbeAt: expect.any(Number) });
        await authRuntime.maybeReprobeWhamBlockedProfiles({
          store,
          agentDir,
          profileIds: [profileId],
          now: (stats?.lastProbeAt ?? 0) + 299_999,
        });
        expect(refresh).toHaveBeenCalledTimes(claimed ? 1 : 0);
        expect(wham).toHaveBeenCalledOnce();
        if (outcome !== "stop before claim") {
          expect(capability).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ provider: "openai" }),
          );
        }
        if (!claimed) {
          expect(store.profiles[profileId]).toMatchObject(credential);
        }
      } finally {
        vi.useRealTimers();
        release.resolve();
        await work.drain();
        if (claimed) {
          const saved = await authRuntime.ensureAuthProfileStoreAsync(agentDir);
          expect(saved.profiles[profileId]).toMatchObject(rotated);
          expect(saved.usageStats?.[profileId]).toEqual(claimedStore?.usageStats?.[profileId]);
        }
      }
    });
  });

  it.each([
    { next: "subscription reset", mixed: false },
    { next: "local timeout", mixed: true },
  ])(
    "attributes only a provider reset when the only model is skipped ($next)",
    async ({ mixed }) => {
      await withOpenClawTestState({ layout: "home", prefix: "skipped-quota-" }, async (state) => {
        const model = "gpt-5.5";
        const now = Date.now();
        const resetAt = now + 5 * 86_400_000;
        const credential = {
          type: "oauth",
          provider: "openai",
          access: "fixture",
          refresh: "fixture",
          expires: resetAt,
        };
        const quota = {
          blockedReason: "subscription_limit",
          blockedSource: "wham",
          blockedScope: "model",
          blockedModel: model,
          blockedUntil: resetAt,
          lastProbeAt: now,
        };
        const usageStats = mixed
          ? {
              "openai:a": quota,
              "openai:b": quota,
              "openai:c": { cooldownReason: "timeout", cooldownUntil: now + 300_000 },
            }
          : { "openai:a": quota };
        await state.writeAuthProfiles({
          version: 1,
          profiles: Object.fromEntries(Object.keys(usageStats).map((id) => [id, credential])),
          usageStats,
        });
        const agentDir = state.agentDir();
        await prepareRateLimitedProbe("openai", model, agentDir);
        const run = vi.fn(async () => "unexpected inference");
        await expect(
          runWithModelFallback({
            cfg: { plugins: { enabled: false } },
            provider: "openai",
            model,
            fallbacksOverride: [],
            agentDir,
            manifestPlugins: [],
            run,
          }),
        ).rejects.toMatchObject({
          reason: "rate_limit",
          rateLimitResetAt: mixed ? undefined : resetAt,
        });
        expect(run).not.toHaveBeenCalled();
      });
    },
  );

  it.each([
    ["fresh", false, 10],
    ["skipped", false, 10],
    ["fresh", true, 10],
    ["skipped", true, 10],
    ["skipped", true, 90],
  ] as const)(
    "reports saved positions of eligible accounts on a %s failure (bound to B: %s, C resets in %i minutes)",
    async (stage, bound, minutesC) => {
      await withOpenClawTestState(
        { layout: "home", prefix: "skipped-accounts-" },
        async (state) => {
          const model = "claude-sonnet-4-6";
          const now = Date.now();
          const key = { type: "api_key", provider: "anthropic", key: "synthetic-key" };
          const limited = (at: number) => ({
            cooldownUntil: at,
            cooldownReason: "rate_limit",
            cooldownModel: model,
            rateLimitReset: { at, model },
          });
          const first = now + minutesC * 60_000;
          const last = now + 3_600_000;
          const profiles = { "anthropic:a": key, "anthropic:b": key, "anthropic:c": key };
          const usageStats = { "anthropic:b": limited(last), "anthropic:c": limited(first) };
          await state.writeAuthProfiles({
            version: 1,
            profiles,
            usageStats: stage === "skipped" ? usageStats : {},
          });
          const agentDir = state.agentDir();
          await prepareRateLimitedProbe("anthropic", model, agentDir);
          const err = await runWithModelFallback({
            cfg: {
              plugins: { enabled: false },
              auth: { order: { anthropic: ["anthropic:b", "anthropic:c"] } },
              ...(bound && {
                models: {
                  providers: {
                    anthropic: {
                      baseUrl: "https://api.anthropic.com",
                      apiKey: "anthropic:b",
                      models: [],
                    },
                  },
                },
              }),
            },
            provider: "anthropic",
            model,
            fallbacksOverride: [],
            agentDir,
            manifestPlugins: [],
            run: async () => {
              expect(stage).toBe("fresh");
              await state.writeAuthProfiles({ version: 1, profiles, usageStats });
              throw new FailoverError("429 rate limit", {
                reason: "rate_limit",
                provider: "anthropic",
                model,
                profileId: "anthropic:b",
                rateLimitResetAt: last,
              });
            },
          }).catch((error: unknown) => error);
          expect(err).toMatchObject({ reason: "rate_limit", rateLimitResetAt: last });
          const text = buildKnownAgentRunFailureReplyPayload({
            err,
            sessionCtx: { ChatType: "group" },
            resolvedVerboseLevel: undefined,
          })?.text;
          expect(text).not.toMatch(/anthropic:[abc]/);
          if (bound) {
            expect(text).toMatch(/retry in (?:60 minutes|1 hour)/);
            expect(text).not.toContain("account 1");
            return;
          }
          expect(text).toMatch(
            /^⚠️ Retry with account 3 in 10 minutes .*Account 2 resets in (?:60 minutes|1 hour)/,
          );
          expect(text).toContain("choose another model or set up fallbacks in Settings");
        },
      );
    },
  );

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

describe("fallback probe and deferred suspension guards", () => {
  const withCooldownedProbe = async <T>(
    label: string,
    run: ModelFallbackRunFn<T>,
    verify: (invoke: () => ReturnType<typeof runWithModelFallback>) => Promise<void>,
  ) => {
    await withOpenClawTestState({ label }, async (state) => {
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

  const deferred = {
    cfg: {},
    sessionId: "test-session",
    reason: "quota_exhausted" as const,
    failedProvider: "openai",
    failedModel: "gpt-4.1-mini",
  };
  const defaults = {
    cfg: {
      plugins: { enabled: false },
      agents: {
        defaults: {
          model: { primary: "openai/gpt-4.1-mini", fallbacks: ["anthropic/claude-haiku-3-5"] },
        },
      },
    },
    provider: "openai",
    model: "gpt-4.1-mini",
    manifestPlugins: [],
    skipAuthProfileRuntime: true,
  };
  const runProbe = (
    params: Omit<Parameters<typeof runWithModelFallback>[0], "provider" | "model" | "cfg"> &
      Partial<Pick<Parameters<typeof runWithModelFallback>[0], "cfg">>,
  ) => runWithModelFallback({ ...defaults, ...params });
  async function withSuspension(action: (suspend: ReturnType<typeof vi.spyOn>) => Promise<void>) {
    using suspend = vi.spyOn(sessionSuspension, "suspendSession").mockResolvedValue(undefined);
    using _ = vi
      .spyOn(sessionSuspension, "runWithDeferredSessionSuspension")
      .mockImplementation((run, onDeferred) => {
        onDeferred?.(deferred);
        return run();
      });
    await action(suspend);
  }
  it.each([0, 30_000])(
    "keeps the current recovery probe when an older reservation is released (%i ms apart)",
    async (elapsed) => {
      const now = 1_700_000_000_000;
      using clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const agentDir = `probe-${crypto.randomUUID()}`;
      const prepare = () => prepareRateLimitedProbe("openai", "gpt-4.1-mini", agentDir);
      const earlier = (await prepare()).runOptions?.releaseUnstartedProbe;
      expect(earlier).toBeTypeOf("function");
      if (elapsed === 0) {
        earlier?.();
      }

      clock.mockReturnValue(now + elapsed);
      const current = (await prepare()).runOptions?.releaseUnstartedProbe;
      expect(current).toBeTypeOf("function");
      earlier?.();
      await expect(prepare()).resolves.toMatchObject({ skipCandidate: true });

      current?.();
      await expect(prepare()).resolves.toMatchObject({ attemptedDuringCooldown: true });
    },
  );
  it("keeps the recovery probe charged when a returned result reports missing tool output", async () => {
    await withOpenClawTestState({ label: "probe-missing-tool-result" }, async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: { primary: { type: "api_key", provider: "openai", key: "fixture-key" } },
        usageStats: {
          primary: { cooldownUntil: Date.now() + 60_000, cooldownReason: "overloaded" },
        },
      });
      const missing = { reason: "missing_tool_result" };
      const run = vi.fn(async () => missing);
      const candidate = {
        agentDir: state.agentDir(),
        skipAuthProfileRuntime: false,
        fallbacksOverride: [],
        run,
      };
      await expect(
        runProbe({ ...candidate, classifyResult: ({ result }) => ({ error: result }) }),
      ).rejects.toBe(missing);
      await expect(runProbe(candidate)).rejects.toMatchObject({ code: "MODEL_FALLBACK_SKIPPED" });
      expect(run).toHaveBeenCalledOnce();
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
  it("retries after an execution owner releases its unstarted probe", async () => {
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
  it.each(["caller abort", "terminal classified result"])(
    "settles deferred suspension for %s",
    async (mode) => {
      await withSuspension(async (suspend) => {
        const controller = new AbortController(),
          error =
            mode === "caller abort"
              ? Object.assign(new Error("client disconnected"), { name: "ClientDisconnectError" })
              : new AggregateError(
                  [
                    new FailoverError("recorded terminal stop", {
                      reason: "unknown",
                      code: "cli_max_turns",
                    }),
                  ],
                  "wrapper",
                );
        const run = vi.fn(async () => {
          if (mode === "caller abort") {
            controller.abort(error);
            throw error;
          }
          return "partial result";
        });
        await expect(
          runProbe({
            run,
            classifyResult: () => ({ error }),
            sessionId: "test-session",
            lane: "main",
            abortSignal: controller.signal,
          }),
        ).rejects.toBe(error);
        expect(run).toHaveBeenCalledOnce();
        if (mode === "terminal classified result") {
          expect(suspend).toHaveBeenCalledExactlyOnceWith(deferred);
        } else {
          expect(suspend).not.toHaveBeenCalled();
        }
      });
    },
  );
  it("restores deferred suspension when a later harness precheck fails", async () => {
    await withOpenClawTestState({ label: "fallback-precheck" }, async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "openai:probe": { type: "api_key", provider: "openai", key: "fixture-openai-key" },
          "anthropic:probe": {
            type: "api_key",
            provider: "anthropic",
            key: "fixture-anthropic-key",
          },
        },
      });
      await withSuspension(async (suspend) => {
        const run = vi.fn().mockRejectedValueOnce(new Error("primary failed"));
        await expect(
          runProbe({
            cfg: {
              ...createModelFallbackConfig("openai/gpt-4.1-mini", ["anthropic/claude-haiku-3-5"]),
              plugins: { enabled: false },
            },
            agentDir: state.agentDir(),
            skipAuthProfileRuntime: false,
            run,
            sessionId: "test-session",
            resolveAgentHarnessRuntimeOverride: (provider) =>
              provider === "anthropic" ? "missing-strict-harness" : undefined,
            prepareAgentHarnessRuntime: () => undefined,
          }),
        ).rejects.toThrow('Requested agent harness "missing-strict-harness" is not registered.');
        expect(run).toHaveBeenCalledOnce();
        expect(suspend).toHaveBeenCalledWith(expect.objectContaining({ failedProvider: "openai" }));
      });
    });
  });
});
