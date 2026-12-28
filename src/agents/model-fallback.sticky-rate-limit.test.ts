import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createProviderRateLimitRequest,
  withProviderRateLimitRetryDeadline,
} from "../llm/provider-rate-limit.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { markFallbackCandidateSkipped } from "./fallback-skip-cache.js";
import { resolveModelCandidateChain } from "./model-fallback-candidates.js";
import { previewModelFallbackAttempt } from "./model-fallback-plan.js";
import { prepareModelFallbackRateLimit } from "./model-fallback-rate-limit.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "./model-fallback.types.js";
import { buildEmbeddedRunnerAssistant } from "./test-helpers/embedded-agent-runner-e2e-fixtures.js";

const start = Date.UTC(2026, 0, 1);
const minute = 60_000;

function stickySelection(sessionId: string) {
  return {
    cfg: { plugins: { enabled: false } },
    provider: "sticky-provider",
    model: "primary",
    fallbacksOverride: ["sticky-provider/backup"],
    manifestPlugins: [],
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
  };
}

function runTurn(
  sessionId: string,
  run: Parameters<typeof runWithModelFallback<string>>[0]["run"],
  stickySessionFallback?: boolean,
) {
  return runWithModelFallback({
    ...stickySelection(sessionId),
    skipAuthProfileRuntime: true,
    stickySessionFallback,
    run,
  });
}

function failPrimary(status = 429) {
  return vi.fn(async (_provider: string, model: string) => {
    if (model === "primary") {
      throw Object.assign(new Error("synthetic provider failure"), { status });
    }
    return "backup reply";
  });
}

async function expectSelectedModel(sessionId: string, model: string) {
  const run = vi.fn<Parameters<typeof runWithModelFallback<string>>[0]["run"]>(
    async (_provider, selected) => selected,
  );
  const result = await runTurn(sessionId, run, true);
  expect(result.result).toBe(model);
  return { run, result };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("session rate-limit fallback stickiness", () => {
  it("keeps a 429 sticky only for the requested literal ID", async () => {
    const calls: string[] = [];
    const turn = (model: string) =>
      runWithModelFallback({
        cfg: { plugins: { enabled: false } },
        provider: "lab",
        model,
        requestedRouteResolution: "resolved",
        fallbacksOverride: ["lab/backup"],
        manifestPlugins: [],
        skipAuthProfileRuntime: true,
        sessionId: "sticky-literal-siblings",
        stickySessionFallback: true,
        run: async (_provider, selected) => {
          calls.push(selected);
          if (selected === "vision") {
            throw Object.assign(new Error("synthetic provider failure"), { status: 429 });
          }
          return selected;
        },
      });
    const first = await turn("vision");
    expect(first.attempts).toMatchObject([{ model: "vision", reason: "rate_limit" }]);
    const next = await turn("lab/vision");
    expect(calls).toEqual(["vision", "backup", "lab/vision"]);
    expect(next.attempts).toEqual([]);
  });

  it("does not blame the primary for a literal sibling's rate limit", async () => {
    const calls: string[] = [];
    const turn = () =>
      runWithModelFallback({
        cfg: { plugins: { enabled: false } },
        provider: "lab",
        model: "lab/vision",
        requestedRouteResolution: "resolved",
        fallbacksOverride: ["lab/vision", "lab/backup"],
        manifestPlugins: [],
        skipAuthProfileRuntime: true,
        sessionId: "sticky-attribution-siblings",
        stickySessionFallback: true,
        run: async (_provider, model) => {
          calls.push(model);
          if (calls.length < 3) {
            throw Object.assign(new Error("synthetic provider failure"), {
              status: model === "vision" ? 429 : 503,
            });
          }
          return model;
        },
      });
    const first = await turn();
    expect(first.attempts).toMatchObject([
      { model: "lab/vision" },
      { model: "vision", reason: "rate_limit" },
    ]);
    expect((await turn()).model).toBe("lab/vision");
    expect(calls).toEqual(["lab/vision", "vision", "backup", "lab/vision"]);
  });
  it("keeps the fallback warm only for the rate-limited session until idle expiry", async () => {
    const first = failPrimary();
    const result = await runTurn("sticky-session", first, true);
    expect(first.mock.calls.map(([, model]) => model)).toEqual(["primary", "backup"]);
    expect(result.attempts).toMatchObject([{ model: "primary", reason: "rate_limit" }]);

    await expectSelectedModel("other-session", "primary");

    vi.setSystemTime(start + minute);
    const { run: second, result: warm } = await expectSelectedModel("sticky-session", "backup");
    expect(warm.attempts).toMatchObject([
      { model: "primary", reason: "rate_limit", code: MODEL_FALLBACK_SKIPPED_CODE },
    ]);
    expect(second.mock.calls[0]?.[2]?.modelRoutingProvenance).toMatchObject({
      stage: "fallback",
      fallbackReason: "rate_limit",
    });

    vi.setSystemTime(start + 11 * minute + 1);
    await expectSelectedModel("sticky-session", "primary");
  });

  it("keeps the preferred backup visible to previews while it answers", async () => {
    const sessionId = "sticky-preview";
    const preview = () =>
      previewModelFallbackAttempt({
        ...stickySelection(sessionId),
        agentId: "main",
        authStore: null,
      })?.model;
    await runTurn(sessionId, failPrimary(), true);
    const turn = await runTurn(sessionId, async () => preview() ?? "none", true);
    expect(turn.model).toBe("backup");
    expect(turn.result).toBe("backup");
    expect(preview()).toBe("backup");
  });

  it("caps sliding reuse at 30 minutes and clears a failed sticky attempt", async ({
    onTestFinished,
  }) => {
    await runTurn("sticky-session", failPrimary(), true);
    for (const minutes of [5, 10, 15, 20, 25, 30]) {
      vi.setSystemTime(start + minutes * minute);
      await expectSelectedModel("sticky-session", "backup");
    }
    vi.setSystemTime(start + 30 * minute + 1);
    await expectSelectedModel("sticky-session", "primary");

    await runTurn("sticky-session", failPrimary(), true);
    const changes: string[] = [];
    onTestFinished(
      onSessionLifecycleEvent((event) => {
        if (event.reason === "model-retry" && event.catalogChanged) {
          changes.push(event.sessionKey);
        }
      }),
    );
    await expectSelectedModel("sticky-session", "backup");
    expect(changes).toEqual([]);
    const failingSticky = vi.fn(async (_provider: string, model: string) => {
      if (model === "backup") {
        throw Object.assign(new Error("synthetic server error"), { status: 500 });
      }
      return "primary reply";
    });
    await runTurn("sticky-session", failingSticky, true);
    expect(failingSticky.mock.calls.map(([, model]) => model)).toEqual(["backup", "primary"]);
    expect(changes).toEqual(["agent:main:sticky-session"]);
    await expectSelectedModel("sticky-session", "primary");
  });

  it("does not stick after other failures or without the opt-in", async () => {
    for (const { status, enabled } of [
      { status: 500, enabled: true },
      { status: 429, enabled: undefined },
    ]) {
      const first = failPrimary(status);
      await runTurn("sticky-session", first, enabled);
      expect(first.mock.calls.map(([, model]) => model)).toEqual(["primary", "backup"]);
      await expectSelectedModel("sticky-session", "primary");
    }
  });
});

describe("session refusal fallback stickiness", () => {
  const sameModelBackups = (profiles: string[]) =>
    profiles.map((profile) => `sticky-provider/primary@sticky-provider:${profile}`);
  function refusalTurn(
    sessionId: string,
    fallbacksOverride: string[],
    run: Parameters<typeof runWithModelFallback<string>>[0]["run"],
  ) {
    return runWithModelFallback<string>({
      cfg: { plugins: { enabled: false } },
      provider: "sticky-provider",
      model: "primary",
      fallbacksOverride,
      manifestPlugins: [],
      skipAuthProfileRuntime: true,
      sessionId,
      stickySessionFallback: true,
      stickyRefusalFallback: true,
      run,
      classifyResult: ({ result, provider, model }) =>
        result === "refused"
          ? {
              message: `${provider}/${model} was refused by the provider safety filter`,
              reason: "unknown",
              code: "PROVIDER_REFUSAL",
            }
          : null,
    });
  }
  const routes = (run: ReturnType<typeof vi.fn>) =>
    run.mock.calls.map(
      (call) =>
        (call[2] as { configuredFallbackProfileId?: string } | undefined)
          ?.configuredFallbackProfileId ?? "selected",
    );

  it("keeps the named same-model fallback that answered, not the first configured one", async () => {
    const backups = sameModelBackups(["one", "two"]);
    const first = vi.fn<Parameters<typeof runWithModelFallback<string>>[0]["run"]>(
      async (_provider, _model, options) => {
        const profile = options?.configuredFallbackProfileId;
        if (!profile) {
          return "refused";
        }
        if (profile === "sticky-provider:one") {
          throw Object.assign(new Error("synthetic backup failure"), { status: 500 });
        }
        return "answered";
      },
    );
    expect((await refusalTurn("named-session", backups, first)).result).toBe("answered");
    expect(routes(first)).toEqual(["selected", "sticky-provider:one", "sticky-provider:two"]);

    const second = vi.fn<Parameters<typeof runWithModelFallback<string>>[0]["run"]>(
      async () => "answered",
    );
    await refusalTurn("named-session", backups, second);
    expect(routes(second)).toEqual(["sticky-provider:two"]);

    const third = vi.fn<Parameters<typeof runWithModelFallback<string>>[0]["run"]>(
      async () => "answered",
    );
    await refusalTurn("named-session", sameModelBackups(["one"]), third);
    expect(routes(third)).toEqual(["selected"]);
  });
});

describe("shared model saturation guards", () => {
  const provider = "shared-tpm-test";
  const baseUrl = "https://shared-tpm.example/v1";
  const apiKey = "synthetic-shared-account";
  const cfg = {
    plugins: { enabled: false },
    agents: {
      defaults: { model: { primary: `${provider}/primary`, fallbacks: [`${provider}/backup`] } },
    },
    models: {
      providers: {
        [provider]: {
          api: "openai-responses",
          auth: "api-key",
          apiKey,
          baseUrl,
          models: ["primary", "backup", "last"].map((id) => ({
            id,
            name: id,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 16000,
            maxTokens: 1000,
          })),
        },
      },
    },
  } satisfies OpenClawConfig;
  const request = (id: string, headers?: Record<string, string>) =>
    createProviderRateLimitRequest(
      { id, provider, baseUrl, headers },
      { apiKey, maxRetryDelayMs: 0 },
    );
  function saturate(id: string, delay: number, headers?: Record<string, string>) {
    request(id, headers).observe?.(
      buildEmbeddedRunnerAssistant({
        provider,
        model: id,
        stopReason: "error",
        retryAfterMs: delay,
        errorMessage: `429 Rate limit reached for ${id} in organization org-shared-test on tokens per min (TPM). Please try again in ${delay / 1000}s.`,
      }),
    );
  }
  const runSharedTurn = (
    sessionId: string,
    run: Parameters<typeof runWithModelFallback<string>>[0]["run"],
    fallbacksOverride?: string[],
  ) =>
    runWithModelFallback({
      cfg,
      provider,
      model: "primary",
      sessionId,
      skipAuthProfileRuntime: true,
      manifestPlugins: [],
      run,
      fallbacksOverride,
    });
  beforeEach(() => vi.setSystemTime(Date.UTC(2026, 9, 26)));
  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(120000);
  });
  it.each([provider, "unlisted"])(
    "refreshes the preview when %s can be retried",
    async (backup) => {
      const sessionId = `auth-skip-${backup}`;
      const fallbacksOverride = [`${backup}/backup`, `${provider}/last`];
      const expiresAt = Date.now() + 10_000;
      saturate("primary", 60_000);
      markFallbackCandidateSkipped({
        sessionId,
        provider: backup,
        model: "backup",
        reason: "auth",
        ttlMs: 10_000,
      });
      const changeAt = vi.fn();
      const preview = () =>
        previewModelFallbackAttempt({
          cfg,
          agentId: "main",
          sessionId,
          provider,
          model: "primary",
          fallbacksOverride,
          authStore: null,
          manifestPlugins: [],
          onEligibilityChangeAt: changeAt,
        })?.model;
      const turn = () => runSharedTurn(sessionId, async (_, model) => model, fallbacksOverride);
      expect(preview()).toBe("last");
      expect((await turn()).model).toBe("last");
      expect(changeAt).toHaveBeenCalledWith(expiresAt);
      vi.setSystemTime(expiresAt);
      expect(preview()).toBe("backup");
      expect((await turn()).model).toBe("backup");
    },
  );
  it("waits in the earliest shared gate when both models are saturated and preserves strict requests", async () => {
    saturate("primary", 20_000);
    saturate("backup", 5_000);
    const sent: string[] = [];
    const run = vi.fn(async (_provider: string, model: string) => {
      await request(model).wait();
      sent.push(model);
      return model;
    });
    const pending = runSharedTurn("shared-both-saturated", run);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(["backup"]);
    expect((await pending).model).toBe("backup");

    const strict = runSharedTurn("shared-strict", run, []);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await strict).model).toBe("primary");
    expect(sent).toEqual(["backup", "primary"]);
  });
  it("reads saturation for the pinned starting account before possible recovery accounts", () => {
    saturate("primary", 20_000);
    const profileConfig: OpenClawConfig = {
      ...cfg,
      models: {
        providers: { [provider]: { ...cfg.models.providers[provider], apiKey: undefined } },
      },
    };
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        pinned: { type: "api_key", provider, key: apiKey },
        recovery: { type: "api_key", provider, key: "synthetic-recovery-account" },
      },
    };
    const chain = resolveModelCandidateChain({
      cfg: profileConfig,
      provider,
      model: "primary",
      manifestPlugins: [],
    });
    const routed = prepareModelFallbackRateLimit(chain, {
      cfg: profileConfig,
      authStore,
      userLockedAuthProfileId: "pinned",
    });
    expect(routed.candidates[0]?.model).toBe("backup");
  });
  it.each(["header"])("blocks later turns on a generic timed 429 (%s)", async (source) => {
    const model = { id: "long-limit", provider, baseUrl };
    const initialRequest = createProviderRateLimitRequest(model, { apiKey });
    const resetAt = Date.now() + 3 * 86_400_000;
    initialRequest.observe?.(
      buildEmbeddedRunnerAssistant({
        stopReason: "error",
        errorMessage: "429 Too Many Requests",
        ...(source === "header"
          ? { errorBody: JSON.stringify({ headers: { "retry-after": "259200" } }) }
          : { errorMessage: "429 Too Many Requests; Retry-After: 259200 seconds" }),
      }),
    );
    await expect(createProviderRateLimitRequest(model, { apiKey }).wait()).rejects.toMatchObject({
      reason: "rate_limit",
      provider,
      model: "long-limit",
      rateLimitResetAt: resetAt,
    });
    await expect(
      withProviderRateLimitRetryDeadline(performance.now() + 15_000, () =>
        createProviderRateLimitRequest(model, { apiKey }).wait(),
      ),
    ).rejects.toMatchObject({ provider, model: "long-limit", rateLimitResetAt: resetAt });
    await expect(
      createProviderRateLimitRequest(model, { apiKey: "synthetic-other" }).wait(),
    ).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(3 * 86_400_000 + 60_001);
    await expect(createProviderRateLimitRequest(model, { apiKey }).wait()).resolves.toBeUndefined();
  });
  const managed = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "managed-gateway", providers: [provider], managesOwnAvailability: true }],
  });
  const asManagedProvider = (run: () => Promise<void>) =>
    withPluginMetadataSnapshotScope(managed, run, { trustConfigIdentity: true });
  it("caps a timed 429 hold at one minute for a provider that manages its own availability", async () => {
    const model = { id: "managed-limit", provider, baseUrl };
    await asManagedProvider(async () => {
      createProviderRateLimitRequest(model, { apiKey }).observe?.(
        buildEmbeddedRunnerAssistant({
          stopReason: "error",
          errorMessage: "429 Too Many Requests",
          errorBody: JSON.stringify({ headers: { "retry-after": "3120" } }),
        }),
      );
    });
    await expect(
      createProviderRateLimitRequest(model, { apiKey, maxRetryDelayMs: 100 }).wait(),
    ).rejects.toMatchObject({ reason: "rate_limit", rateLimitResetAt: Date.now() + minute });
    await vi.advanceTimersByTimeAsync(minute);
    const admitted = createProviderRateLimitRequest(model, { apiKey, maxRetryDelayMs: 100 }).wait();
    await vi.advanceTimersByTimeAsync(250);
    await expect(admitted).resolves.toBeUndefined();
  });
  it.each([
    ["a provider-wide", "managed-shared-limit", "429 Provider-wide rate limit exceeded", undefined],
    [
      "an organization",
      "managed-org-limit",
      "429 Too many requests in organization org-example on tokens per minute",
      undefined,
    ],
    [
      "an organization-header",
      "managed-org-header-limit",
      "429 Too Many Requests",
      { "OpenAI-Organization": "org-example" },
    ],
  ])(
    "keeps the full hold for %s 429 from a provider that manages its own availability",
    async (_kind, id, errorMessage, headers) => {
      const model = { id, provider, baseUrl, headers };
      await asManagedProvider(async () => {
        createProviderRateLimitRequest(model, { apiKey }).observe?.(
          buildEmbeddedRunnerAssistant({
            stopReason: "error",
            errorMessage,
            errorBody: JSON.stringify({ headers: { "retry-after": "120" } }),
          }),
        );
      });
      await vi.advanceTimersByTimeAsync(65_000);
      const resetAt = Date.now() + 55_000;
      const outcome = createProviderRateLimitRequest(model, { apiKey, maxRetryDelayMs: 100 })
        .wait()
        .then(
          () => "admitted",
          (error: unknown) => error,
        );
      await vi.advanceTimersByTimeAsync(250);
      await expect(outcome).resolves.toMatchObject({
        reason: "rate_limit",
        rateLimitResetAt: resetAt,
      });
    },
  );
  it("keeps the full hold when a generic 429 renews a gate already shared with an organization", async () => {
    const id = "managed-renewed-org-limit";
    const limited = (errorMessage: string) =>
      buildEmbeddedRunnerAssistant({
        stopReason: "error",
        errorMessage,
        errorBody: JSON.stringify({ headers: { "retry-after": "120" } }),
      });
    await asManagedProvider(async () => {
      createProviderRateLimitRequest({ id, provider, baseUrl }, { apiKey }).observe?.(
        limited("429 Too many requests in organization org-example on tokens per minute"),
      );
    });
    await vi.advanceTimersByTimeAsync(125_000);
    await asManagedProvider(async () => {
      createProviderRateLimitRequest({ id, provider, baseUrl }, { apiKey }).observe?.(
        limited("429 Too Many Requests"),
      );
    });
    await vi.advanceTimersByTimeAsync(65_000);
    const resetAt = Date.now() + 55_000;
    const outcome = createProviderRateLimitRequest(
      { id, provider, baseUrl, headers: { "OpenAI-Organization": "org-example" } },
      { apiKey, maxRetryDelayMs: 100 },
    )
      .wait()
      .then(
        () => "admitted",
        (error: unknown) => error,
      );
    await vi.advanceTimersByTimeAsync(250);
    await expect(outcome).resolves.toMatchObject({
      reason: "rate_limit",
      rateLimitResetAt: resetAt,
    });
  });
  it.each([false, true])(
    "keeps a short organization TPM hold when managesOwnAvailability is %s",
    async (declared) => {
      const id = `tpm-managed-${declared}`;
      const observe = async () => saturate(id, 30_000);
      await (declared ? asManagedProvider(observe) : observe());
      await expect(
        createProviderRateLimitRequest(
          { id, provider, baseUrl },
          { apiKey, maxRetryDelayMs: 100 },
        ).wait(),
      ).rejects.toMatchObject({ reason: "rate_limit", rateLimitResetAt: Date.now() + 30_000 });
    },
  );
});
