import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OAuthRefreshFailureError } from "../agents/auth-profiles/oauth-refresh-failure.js";
import {
  createOAuthRefreshFence,
  createFailedOAuthRefreshFence,
} from "../agents/auth-profiles/oauth-refresh-marker.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/runtime-snapshots.js";
import { createSelectedAuthProfileUnavailableError } from "../agents/auth-profiles/selection-error.js";
import { hasAnyAuthProfileStoreSourceAsync } from "../agents/auth-profiles/source-check.js";
import type { AuthProfileCredential, OAuthCredential } from "../agents/auth-profiles/types.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import {
  createClaudeCliBackends,
  testing as cliBackendsTesting,
} from "../agents/cli-backends.test-support.js";
import type { RunEmbeddedAgentInternalParams as AgentRequest } from "../agents/embedded-agent-runner/run/internal-params.js";
import { FailoverError } from "../agents/failover/error.js";
import { markFallbackCandidateSkipped } from "../agents/fallback-skip-cache.js";
import { LiveSessionModelSwitchError } from "../agents/live-model-switch-error.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import {
  runFallbackModelAttempt,
  runInitialModelFallbackAttempt,
  type TestModelFallbackRunnerParams,
} from "../agents/test-helpers/model-fallback-runner.test-support.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { localProvider } from "../config/utility-model-separation.test-support.js";
import { createProviderRateLimitRequest } from "../llm/provider-rate-limit.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  makeIsolatedAgentJobFixture,
  makeIsolatedAgentParamsFixture,
} from "./isolated-agent/job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./isolated-agent/run.suite-helpers.js";
import * as h from "./isolated-agent/run.test-harness.js";
import { resolveCronSessionTargetSessionKey } from "./session-target.js";
import { loadCronJobsStore, saveCronJobsStore } from "./store.js";
import type { CronStoredJob } from "./types.js";

const runCronIsolatedAgentTurn = await h.loadRunCronIsolatedAgentTurn();
const { resolveAgentDir } = await import("./isolated-agent/run.runtime.js");
const backupId = "openai:backup";
const platformId = "openai:platform";
const subscriptionId = "openai:subscription";
const claudeProfile = "anthropic:default";
const claudeModel = "claude-opus-4-6";
const claudeRef = `anthropic/${claudeModel}`;
const cliReply = (model: string) => ({
  payloads: [{ text: "account reply" }],
  meta: { agentMeta: { provider: "claude-cli", model } },
});

const makeAuthJob = (
  overrides: Omit<Partial<CronStoredJob>, "inferenceBinding"> & {
    inferenceBinding?: CronStoredJob["inferenceBinding"] | null;
  } = {},
): CronStoredJob =>
  makeIsolatedAgentJobFixture({
    agentId: "main",
    delivery: { mode: "none" },
    payload: { kind: "agentTurn", message: "check status" },
    ...overrides,
    inferenceBinding: overrides.inferenceBinding ?? undefined,
  });

function runWithConfig(cfg: OpenClawConfig, job = makeAuthJob(), trigger?: "cron" | "event") {
  return runCronIsolatedAgentTurn(
    makeIsolatedAgentParamsFixture({
      cfg,
      job,
      trigger,
      message: "check status",
      sessionKey: resolveCronSessionTargetSessionKey(job.sessionTarget) ?? "cron:job-1",
      lane: "cron",
    }),
  );
}

function setupClaudeCliBackend(): void {
  h.isCliProviderMock.mockImplementation((provider: string) => provider === "claude-cli");
  cliBackendsTesting.setDepsForTest({
    resolveRuntimeCliBackends: () => {
      const backend = createClaudeCliBackends()[0]!;
      backend.authEpochMode = "profile-only";
      backend.autoSelectAuthProfile = false;
      return [backend];
    },
    resolvePluginSetupCliBackend: () => undefined,
  });
}

const oauth = (provider = "openai"): OAuthCredential => ({
  type: "oauth",
  provider,
  access: "synthetic-subscription-access",
  refresh: "synthetic-subscription-refresh",
  expires: Date.now() + 3_600_000,
  accountId: "synthetic-account",
});

const failedRenewal = (profileId: string) =>
  createFailedOAuthRefreshFence(createOAuthRefreshFence({ profileId, credential: oauth() }));

const refreshTimeout = (profileId: string) =>
  new OAuthRefreshFailureError({
    provider: "openai",
    profileId,
    message: "OAuth token refresh failed for openai: connection timed out.",
    retryable: true,
  });

const claudeToken = (): AuthProfileCredential => ({
  type: "token",
  provider: "anthropic",
  token: "synthetic-claude-token",
});

const apiKey = (): AuthProfileCredential => ({
  type: "api_key",
  provider: "openai",
  key: "synthetic-platform-key",
});

describe("runCronIsolatedAgentTurn auth profile propagation (#20624, #90991)", () => {
  setupRunCronIsolatedAgentTurnSuite();
  let state: OpenClawTestState;

  async function saveProfiles(profiles: Record<string, AuthProfileCredential>) {
    const batch = Object.entries(profiles).map(([profileId, credential]) => ({
      profileId,
      credential,
    }));
    await persistAuthProfileBatch({ profiles: batch });
  }

  const config = (primary = "openai/gpt-4.1"): OpenClawConfig => ({
    agents: {
      entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
      defaults: { model: primary },
    },
    auth: {
      profiles: {
        [platformId]: { provider: "openai", mode: "api_key" },
        [subscriptionId]: { provider: "openai", mode: "oauth" },
      },
      order: { openai: [platformId, subscriptionId] },
    },
  });

  beforeEach(async () => {
    state = await createOpenClawTestState({
      label: "cron-auth-propagation",
      env: { OPENAI_API_KEY: undefined, OPENAI_OAUTH_TOKEN: undefined },
    });
    vi.mocked(resolveAgentDir).mockReturnValue(state.agentDir());
    h.loadModelCatalogOwnerMock.mockImplementation(async ({ config: cfg, agentId = "main" }) => ({
      agentId,
      agentDir: state.agentDir(),
      workspaceDir: state.workspaceDir,
      config: cfg,
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [
          { id: "ollama", setup: { providers: [{ id: "ollama", envVars: ["OLLAMA_API_KEY"] }] } },
        ],
      }),
      modelCatalog: { entries: [], routeVariants: [] },
    }));
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "openai", model: "gpt-4.1" });
    h.resolveAllowedModelRefMock.mockReturnValue({ ref: { provider: "openai", model: "gpt-4.1" } });
    h.mockRunCronFallbackPassthrough();
  });

  afterEach(async () => {
    cliBackendsTesting.resetDepsForTest();
    clearRuntimeAuthProfileStoreSnapshots();
    await state.cleanup();
  });

  async function resumeAfterCommand() {
    const wake = await import("../agents/bash-process-registry.js");
    vi.spyOn(wake, "openExecYieldResume").mockReturnValueOnce({
      next: async () => "Command completed",
      [Symbol.dispose]: vi.fn(),
    });
  }

  const savedCases = [
    "user",
    "auto",
    "current",
    "current configured",
    "removed",
    "replaced",
    "other subscription",
    "deleted auto",
    "incompatible",
    "sticky failure",
    "resumed renewal",
    "failed sign-in",
    "failed conversation pin",
    "replaced pin",
    "fallback",
    "renew",
    "overflow",
  ];
  it.each(savedCases)("saved %s account", async (kind) => {
    const resumed = kind === "resumed renewal";
    const sticky = kind === "sticky failure";
    const conversationPin = kind === "failed conversation pin";
    const retry = kind === "failed sign-in" || sticky || conversationPin;
    const deleted = kind === "deleted auto";
    const sharing = deleted || kind === "incompatible";
    const renewal = kind === "renew" || kind === "overflow" || resumed;
    const replaced =
      kind === "replaced" || kind === "other subscription" || kind === "replaced pin" || resumed;
    const source =
      kind === "user" || kind === "removed" || kind === "replaced pin" || conversationPin
        ? "user"
        : "auto";
    const profileId = kind === "user" ? platformId : subscriptionId;
    const subscription = retry ? failedRenewal(profileId) : oauth();
    await saveProfiles({
      [platformId]: apiKey(),
      ...(kind === "removed" || deleted
        ? {}
        : { [subscriptionId]: replaced ? apiKey() : subscription }),
    });
    const { resolveSessionAuthSelection } = await vi.importActual<
      typeof import("../agents/auth-profiles/session-override.js")
    >("../agents/auth-profiles/session-override.js");
    h.resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
    h.runEmbeddedAgentMock.mockImplementation(async (request: AgentRequest) => {
      request.userTurnTranscriptRecorder?.markBlocked();
      if (kind === "overflow" && request.provider === "anthropic") {
        return {
          payloads: [],
          meta: { error: { kind: "context_overflow", message: "Context overflow" } },
        };
      }
      if ((resumed || kind === "fallback") && h.runEmbeddedAgentMock.mock.calls.length === 1) {
        return { payloads: [], meta: { yielded: true } };
      }
      if (renewal && request.provider === "openai") {
        const message = "OAuth token refresh failed for openai: invalid_grant";
        throw new FailoverError(message, {
          reason: "auth_permanent",
          profileId: request.authProfileId,
          rawError: message,
        });
      }
      return { payloads: [{ text: "pinned account" }], meta: { agentMeta: {} } };
    });

    const current = kind === "current" || kind === "current configured";
    const configured = kind === "user" || kind === "current configured";
    const cfg = config(configured ? `openai/gpt-4.1@${subscriptionId}` : undefined);
    const onFallbackStep = vi.fn();
    if (sharing || (replaced && kind !== "replaced")) {
      await saveProfiles({
        [backupId]: sharing ? { ...oauth(), authFlow: "chatgpt-token-sharing" } : oauth(),
      });
      cfg.auth!.profiles![backupId] = { provider: "openai", mode: "oauth" };
      cfg.auth!.order!.openai = [backupId, subscriptionId, platformId];
    }
    const model =
      kind === "other subscription"
        ? "gpt-5.3-codex-spark"
        : kind === "incompatible"
          ? "chat-latest"
          : "gpt-4.1";
    if (kind === "other subscription") {
      await saveProfiles({ "openai:shared": { ...oauth(), authFlow: "chatgpt-token-sharing" } });
      cfg.auth!.profiles!["openai:shared"] = { provider: "openai", mode: "oauth" };
      cfg.auth!.order!.openai!.unshift("openai:shared");
    }
    if (deleted) {
      delete cfg.auth!.profiles![subscriptionId];
    } else if (replaced) {
      cfg.auth!.profiles![subscriptionId] = { provider: "openai", mode: "api_key" };
    }
    if (renewal || replaced || retry || sharing) {
      h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "openai", model });
      if (!retry) {
        await saveProfiles({ [claudeProfile]: { ...apiKey(), provider: "anthropic" } });
      }
      const retryModel = conversationPin ? `openai/gpt-4o@${platformId}` : "openai/gpt-4o";
      cfg.agents!.defaults!.model = {
        primary: `openai/${model}`,
        fallbacks: retry ? [retryModel] : [claudeRef],
      };
      const { runWithModelFallback } = await vi.importActual<
        typeof import("../agents/model-fallback-runner.js")
      >("../agents/model-fallback-runner.js");
      if (retry) {
        cfg.models = {
          providers: {
            openai: {
              ...localProvider("gpt-4.1", "gpt-4o"),
              api: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
              agentRuntime: { id: "openclaw" },
            },
          },
        };
      }
      const session = sticky
        ? { sessionId: "recent-backup", stickySessionFallback: true }
        : undefined;
      if (session) {
        await runWithModelFallback({
          ...session,
          cfg,
          provider: "openai",
          model: "gpt-4.1",
          run: async (_, candidate) => {
            if (candidate === "gpt-4.1") {
              throw new FailoverError("Rate limited", { reason: "rate_limit" });
            }
            return "ok";
          },
        });
      }
      h.runWithModelFallbackMock.mockImplementation(
        (params: Parameters<typeof runWithModelFallback>[0]) =>
          runWithModelFallback({ ...params, ...session, onFallbackStep }),
      );
    }
    if (kind === "fallback" || kind === "overflow") {
      cfg.agents!.defaults!.model = { primary: claudeRef, fallbacks: ["openai/gpt-4.1"] };
      h.resolveConfiguredModelRefMock.mockReturnValue({
        provider: "anthropic",
        model: claudeModel,
      });
    }
    if (kind === "fallback" || resumed) {
      await resumeAfterCommand();
    }
    if (kind === "fallback") {
      h.runWithModelFallbackMock.mockImplementationOnce(
        async (params: TestModelFallbackRunnerParams) => ({
          result: await runFallbackModelAttempt(params, "openai", "gpt-4.1", "rate_limit"),
          provider: "openai",
          model: "gpt-4.1",
          attempts: [],
        }),
      );
    }
    if (current) {
      const sessionEntry = h.makeCronSessionEntry({
        authProfileOverride: platformId,
        authProfileOverrideSource: "user",
      });
      h.resolveCronSessionMock.mockReturnValue(h.makeCronSession({ sessionEntry }));
    }
    const run = runWithConfig(
      cfg,
      makeAuthJob({
        ...(conversationPin ? { sessionTarget: "session:main" } : {}),
        ...(current ? { sessionTarget: "current", sessionKey: "agent:main:work" } : {}),
        inferenceBinding: {
          source,
          provider: "openai",
          profileId,
          ...(kind === "user" ? {} : { authRequirement: "subscription" }),
        },
      }),
    );
    if (kind === "removed") {
      await expect(run).rejects.toMatchObject({ refusal: "automation-account-missing" });
      expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
      return;
    }
    const result = await run;
    if (kind === "replaced") {
      expect(result.error).toContain("The saved subscription is unavailable.");
    }
    if (conversationPin) {
      expect(result.errorClassification, result.error).toEqual({ kind: "reason", reason: "auth" });
    }
    if (kind === "replaced" || kind === "replaced pin" || retry) {
      expect(result.status).toBe("error");
      expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
      return;
    }
    expect(result.status, result.error).toBe(renewal ? "error" : "ok");
    if (kind === "renew") {
      expect(onFallbackStep).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ fallbackStepFinalOutcome: "chain_exhausted" }),
      );
    }
    if (kind === "overflow") {
      expect(h.runEmbeddedAgentMock).toHaveBeenCalledTimes(2);
      expect(result.errorClassification).toEqual({ kind: "reason", reason: "auth_permanent" });
      return;
    }
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledTimes(kind === "fallback" || resumed ? 2 : 1);
    for (const [request] of h.runEmbeddedAgentMock.mock.calls) {
      expect(request).toMatchObject({
        authProfileId: kind === "other subscription" || resumed || sharing ? backupId : profileId,
        authProfileIdSource: "user",
        allowAuthProfileFallback: false,
      });
    }
    expect(h.runCliAgentMock).not.toHaveBeenCalled();
  });

  async function runSubscriptionJob(
    cfg: OpenClawConfig,
    source: "auto" | "user" = "auto",
    profileId = subscriptionId,
  ) {
    const { resolveSessionAuthSelection } = await vi.importActual<
      typeof import("../agents/auth-profiles/session-override.js")
    >("../agents/auth-profiles/session-override.js");
    h.resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
    const { runWithModelFallback } = await vi.importActual<
      typeof import("../agents/model-fallback-runner.js")
    >("../agents/model-fallback-runner.js");
    h.runWithModelFallbackMock.mockImplementation(runWithModelFallback);
    return runWithConfig(
      cfg,
      makeAuthJob({
        inferenceBinding: {
          source,
          provider: profileId.split(":")[0],
          profileId,
          authRequirement: "subscription",
        },
      }),
    );
  }

  it.each([
    ["gpt-4.1", platformId, platformId],
    ["gpt-4o", undefined, subscriptionId],
  ] as const)(
    "uses the current account on a live switch to %s",
    async (model, account, expected) => {
      const cfg = config();
      await saveProfiles({ [subscriptionId]: oauth(), [platformId]: apiKey() });
      h.runEmbeddedAgentMock.mockRejectedValueOnce(
        new LiveSessionModelSwitchError({
          provider: "openai",
          model,
          authProfileId: account,
          authProfileIdSource: account ? "user" : undefined,
        }),
      );
      const result = await runSubscriptionJob(cfg);
      expect(result.status, result.error).toBe("ok");
      expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => [r.model, r.authProfileId])).toEqual([
        ["gpt-4.1", subscriptionId],
        [model, expected],
      ]);
    },
  );

  it.each(["unnamed", "also refused"])(
    "keeps a rate-limited substitute on the same model with a backup that is %s",
    async (kind) => {
      const cfg = config();
      const provider = "anthropic";
      const baseUrl = "https://api.anthropic.com";
      const work = "anthropic:work";
      const token = "synthetic-limited-work";
      const named = kind === "also refused";
      cfg.agents!.defaults!.model = {
        primary: claudeRef,
        fallbacks: [named ? `openai/gpt-4.1@${backupId}` : "openai/gpt-4.1"],
      };
      cfg.models = {
        providers: {
          anthropic: {
            ...localProvider(claudeModel),
            api: "anthropic-messages",
            baseUrl,
            agentRuntime: { id: "openclaw" },
          },
        },
      };
      cfg.auth!.order!.anthropic = [claudeProfile, work];
      h.resolveConfiguredModelRefMock.mockReturnValue({ provider, model: claudeModel });
      await saveProfiles({
        ...(named ? { [backupId]: failedRenewal(backupId) } : { [platformId]: apiKey() }),
        [claudeProfile]: createFailedOAuthRefreshFence(
          createOAuthRefreshFence({ profileId: claudeProfile, credential: oauth(provider) }),
        ),
        [work]: { type: "token", provider, token },
      });
      createProviderRateLimitRequest(
        { provider, id: claudeModel, baseUrl },
        { apiKey: token },
      ).observe?.(
        makeAgentAssistantMessage({
          content: [],
          stopReason: "error",
          errorMessage: "429 Too Many Requests",
          retryAfterMs: 120_000,
        }),
      );
      const result = await runSubscriptionJob(cfg, "auto", claudeProfile);
      expect(result.status, result.error).toBe("ok");
      expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => [r.model, r.authProfileId])).toEqual([
        [claudeModel, work],
      ]);
    },
  );

  it.each([
    ["incompatible", subscriptionId, "chat-latest"],
    ["deleted", platformId, "gpt-4o"],
    ["replaced", platformId, "gpt-4o"],
    ["replaced", subscriptionId, undefined],
  ] as const)(
    "respects backup account selection when the subscription is %s (backup %s)",
    async (kind, account, expectedModel) => {
      const cfg = config();
      const model = "gpt-5.3-codex-spark";
      const sharing = kind === "incompatible";
      await saveProfiles({
        [platformId]: apiKey(),
        [claudeProfile]: { ...apiKey(), provider: "anthropic" },
        ...(kind === "deleted"
          ? {}
          : {
              [subscriptionId]: sharing
                ? { ...oauth(), authFlow: "chatgpt-token-sharing" }
                : apiKey(),
            }),
      });
      if (kind === "replaced") {
        cfg.auth!.profiles![subscriptionId] = { provider: "openai", mode: "api_key" };
      }
      cfg.agents!.defaults!.model = {
        primary: `openai/${model}`,
        fallbacks: sharing ? [claudeRef, "openai/chat-latest"] : [`openai/gpt-4o@${account}`],
      };
      h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "openai", model });
      const result = await runSubscriptionJob(cfg);
      expect(result.status, result.error).toBe(expectedModel ? "ok" : "error");
      expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => [r.model, r.authProfileId])).toEqual(
        expectedModel ? [[expectedModel, account]] : [],
      );
    },
  );

  it.each([
    ["refused", [subscriptionId, backupId], "ok"],
    ["already refused", [backupId], "ok"],
    ["backup timeout", [backupId, "openai:third"], "ok"],
    ["expired grant", [backupId], "ok"],
    ["promoted expired", [platformId], "ok"],
    ["promoted refused", [platformId], "ok"],
    ["expired then busy", [backupId, platformId], "ok"],
    ["missing key", [backupId], "error"],
    ["missing key after rate limit", [backupId], "error"],
    ["refused then named key", [subscriptionId, backupId, platformId], "ok"],
    ["both refused", [subscriptionId, backupId], "error"],
    ["pinned", [subscriptionId], "error"],
    ["offline primary", [subscriptionId, backupId], "ok"],
    ["backup busy", [backupId], "error"],
    ["backup limited", [backupId], "error"],
    ["provider timeout", [backupId], "error"],
    ["oversized input", [backupId], "error"],
  ] as const)("selects the renewal fallback (%s)", async (kind, ids, status) => {
    const cfg = config();
    const providerFailure =
      kind === "backup busy" ||
      kind === "backup limited" ||
      kind === "provider timeout" ||
      kind === "oversized input";
    const resetAt = Date.now() + 120_000;
    const missingKey = kind === "missing key" || kind === "missing key after rate limit";
    const limited = kind === "backup limited" || kind === "missing key after rate limit";
    const expiredBusy = kind === "expired then busy" || missingKey;
    cfg.auth!.profiles![backupId] = { provider: "openai", mode: "oauth" };
    cfg.auth!.order!.openai = [platformId, subscriptionId, backupId];
    if (kind === "backup timeout") {
      await saveProfiles({ "openai:third": { ...oauth(), accountId: "third" } });
      cfg.auth!.profiles!["openai:third"] = { provider: "openai", mode: "oauth" };
      cfg.auth!.order!.openai.push("openai:third");
    }
    cfg.agents!.defaults!.model = {
      primary: "openai/gpt-4.1",
      fallbacks:
        kind === "pinned" || kind === "both refused" || providerFailure
          ? ["openai/gpt-4o"]
          : [`openai/gpt-4o@${platformId}`],
    };
    if (kind === "refused then named key") {
      await saveProfiles({ [claudeProfile]: oauth("anthropic") });
      cfg.agents!.defaults!.model.fallbacks!.unshift(claudeRef);
    }
    const promoted = kind === "promoted expired" || kind === "promoted refused";
    if (kind === "offline primary" || promoted) {
      h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "ollama", model: "local" });
      h.preflightCronModelProviderMock.mockResolvedValueOnce({
        status: "unavailable",
        reason: "offline",
      });
      cfg.agents!.defaults!.model = {
        primary: "ollama/local",
        fallbacks: promoted
          ? [`openai/gpt-4o@${platformId}`, "openai/gpt-4.1"]
          : ["openai/gpt-4.1"],
      };
    }
    await saveProfiles({
      ...(missingKey ? {} : { [platformId]: apiKey() }),
      [subscriptionId]:
        kind === "already refused" ||
        kind === "promoted refused" ||
        providerFailure ||
        kind === "backup timeout"
          ? failedRenewal(subscriptionId)
          : kind === "expired grant" || kind === "promoted expired" || expiredBusy
            ? { ...oauth(), expires: 1, refreshExpiresAt: 1 }
            : oauth(),
      [backupId]: { ...oauth(), accountId: "second" },
    });
    h.runEmbeddedAgentMock.mockImplementation(async (request: AgentRequest) => {
      request.userTurnTranscriptRecorder?.markBlocked();
      if (kind === "backup timeout" && request.authProfileId === backupId) {
        throw refreshTimeout(backupId);
      }
      if (kind === "oversized input" && request.authProfileId === backupId) {
        return {
          payloads: [],
          meta: { error: { kind: "context_overflow", message: "Context length exceeded" } },
        };
      }
      if (kind === "provider timeout" && request.authProfileId === backupId) {
        throw new FailoverError("Request timed out", { reason: "timeout", profileId: backupId });
      }
      if (limited && request.authProfileId === backupId) {
        throw new FailoverError("429 Too Many Requests", {
          reason: "rate_limit",
          profileId: backupId,
          status: 429,
          rateLimitResetAt: resetAt,
        });
      }
      if ((kind === "backup busy" || expiredBusy) && request.authProfileId === backupId) {
        throw new FailoverError("Busy", { reason: "overloaded", profileId: backupId });
      }
      if (
        request.authProfileId === subscriptionId ||
        kind === "both refused" ||
        (kind === "refused then named key" && request.authProfileId === backupId)
      ) {
        throw new FailoverError("Failed renewal", {
          reason: "auth_permanent",
          profileId: request.authProfileId,
          rawError: "OAuth token refresh failed for openai: invalid_grant",
        });
      }
      return { payloads: [{ text: "done" }], meta: { agentMeta: {} } };
    });
    const result = await runSubscriptionJob(cfg, kind === "pinned" ? "user" : "auto");
    expect(
      h.runEmbeddedAgentMock.mock.calls.map(([r]) => [
        r.model,
        r.authProfileId,
        r.allowAuthProfileFallback,
      ]),
    ).toEqual(ids.map((id) => [id === platformId ? "gpt-4o" : "gpt-4.1", id, false]));
    expect(result.status, result.error).toBe(status);
    if (limited) {
      expect(result.errorClassification).toEqual({ kind: "reason", reason: "rate_limit" });
      expect(result.rateLimitResetAt).toBe(resetAt);
    }
    if (kind === "provider timeout" || kind === "oversized input") {
      expect(result.errorClassification, result.error).toEqual({
        kind: "reason",
        reason: kind === "provider timeout" ? "timeout" : "context_overflow",
      });
    }
    if (kind === "backup busy" || kind === "missing key") {
      expect(result.errorClassification).toEqual({ kind: "reason", reason: "overloaded" });
      expect(result.error).toContain("Busy");
    }
  });

  it.each([
    ["chat-latest", "gpt-5.5", subscriptionId],
    ["gpt-5.3-codex-spark", "chat-latest", backupId],
    ["gpt-5.3-codex-spark", claudeModel, claudeProfile],
    ["gpt-4.1", claudeModel, claudeProfile],
  ])("skips an incompatible primary %s to run %s on %s", async (primary, backup, account) => {
    const cfg = config();
    const provider = account === claudeProfile ? "anthropic" : "openai";
    if (primary === "gpt-4.1") {
      await saveProfiles({ [subscriptionId]: { ...oauth(), expires: 1, refreshExpiresAt: 1 } });
    }
    await saveProfiles({
      [platformId]: apiKey(),
      [account]:
        account === backupId ? { ...oauth(), authFlow: "chatgpt-token-sharing" } : oauth(provider),
    });
    cfg.auth!.profiles![account] = { provider, mode: "oauth" };
    cfg.auth!.order![provider] = provider === "openai" ? [platformId, account] : [account];
    cfg.agents!.defaults!.model = {
      primary: `openai/${primary}`,
      fallbacks: [
        ...(account === backupId ? ["openai/gpt-4o@openai:removed"] : []),
        `${provider}/${backup}`,
      ],
    };
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "openai", model: primary });
    const result = await runSubscriptionJob(cfg);
    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => [r.model, r.authProfileId])).toEqual([
      [backup, account],
    ]);
  });

  it.each(["expired", "deleted"])(
    "keeps the sign-in failure when the final backup account is gone (%s)",
    async (kind) => {
      const cfg = config();
      if (kind === "expired") {
        await saveProfiles({ [subscriptionId]: { ...oauth(), expires: 1, refreshExpiresAt: 1 } });
      } else {
        delete cfg.auth!.profiles![subscriptionId];
      }
      cfg.agents!.defaults!.model = {
        primary: "openai/gpt-4.1",
        fallbacks: ["openai/gpt-4o@openai:deleted"],
      };
      const result = await runSubscriptionJob(cfg);
      expect(result.errorClassification).toEqual({ kind: "reason", reason: "auth" });
      expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
    },
  );

  it.each(["loopback", "service", "discovery", "custom"])(
    "allows a keyless local backup after expiry (%s)",
    async (kind) => {
      await saveProfiles({ [subscriptionId]: { ...oauth(), expires: 1, refreshExpiresAt: 1 } });
      const cfg = config();
      const provider = kind === "custom" ? "my-studio" : "ollama";
      cfg.agents!.defaults!.model = { primary: "openai/gpt-4.1", fallbacks: [`${provider}/local`] };
      if (kind === "custom") {
        cfg.models = {
          providers: {
            [provider]: { ...localProvider("local"), api: "openai-completions", auth: "none" },
          },
        };
      } else if (kind !== "discovery") {
        const ollama = localProvider("local");
        ollama.api = "ollama";
        if (kind === "service") {
          ollama.baseUrl = "http://ollama:11434";
          ollama.apiKey = "ollama-local";
        }
        cfg.models = { providers: { ollama } };
      }
      const result = await withEnvAsync(
        { OLLAMA_API_KEY: kind === "discovery" ? "ollama-local" : undefined },
        () => runSubscriptionJob(cfg),
      );
      expect(result.status, result.error).toBe("ok");
      expect(h.runEmbeddedAgentMock.mock.lastCall?.[0]).toMatchObject({
        provider,
        model: "local",
        authProfileId: undefined,
      });
    },
  );

  it("skips a paid backup after a temporary refresh failure and uses the named subscription", async () => {
    await saveProfiles({
      [subscriptionId]: oauth(),
      [claudeProfile]: { ...apiKey(), provider: "anthropic" },
      [backupId]: { ...oauth(), accountId: "second" },
    });
    const cfg = config();
    cfg.auth!.profiles![backupId] = { provider: "openai", mode: "oauth" };
    cfg.auth!.order!.openai = [subscriptionId, backupId];
    cfg.agents!.defaults!.model = {
      primary: "openai/gpt-4.1",
      fallbacks: [claudeRef, `openai/gpt-4o@${backupId}`],
    };
    h.runEmbeddedAgentMock.mockRejectedValueOnce(refreshTimeout(subscriptionId));
    const result = await runSubscriptionJob(cfg);
    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => [r.model, r.authProfileId])).toEqual([
      ["gpt-4.1", subscriptionId],
      ["gpt-4o", backupId],
    ]);
  });

  it("skips a paid backup when a busy local model leads to a deleted subscription", async () => {
    const cfg = config();
    cfg.auth!.order!.openai = [subscriptionId];
    cfg.agents!.defaults!.model = {
      primary: "ollama/local",
      fallbacks: ["openai/gpt-5.3-codex-spark", claudeRef],
    };
    await saveProfiles({ [claudeProfile]: { ...apiKey(), provider: "anthropic" } });
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "ollama", model: "local" });
    h.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError("Busy", { reason: "overloaded" }),
    );
    const result = await runSubscriptionJob(cfg);
    expect(result.errorClassification).toEqual({ kind: "reason", reason: "overloaded" });
    expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => r.model)).toEqual(["local"]);
  });

  it("continues after an unrelated provider fails to renew its automatic account", async () => {
    await saveProfiles({ [subscriptionId]: oauth(), [claudeProfile]: oauth("anthropic") });
    const cfg = config();
    cfg.agents!.defaults!.model = { primary: claudeRef, fallbacks: ["openai/gpt-4.1"] };
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "anthropic", model: claudeModel });
    h.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError("Failed renewal", {
        reason: "auth_permanent",
        profileId: claudeProfile,
        rawError: "OAuth token refresh failed for anthropic: invalid_grant",
      }),
    );
    const result = await runSubscriptionJob(cfg);
    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock.mock.lastCall?.[0]).toMatchObject({
      model: "gpt-4.1",
      authProfileId: subscriptionId,
    });
  });

  it("skips a promoted environment key without an account store", async () => {
    const cfg = config();
    cfg.agents!.defaults!.model = { primary: "ollama/local", fallbacks: [claudeRef] };
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "ollama", model: "local" });
    h.preflightCronModelProviderMock.mockResolvedValueOnce({
      status: "unavailable",
      reason: "offline",
    });
    expect(await hasAnyAuthProfileStoreSourceAsync(state.agentDir())).toBe(false);
    const result = await withEnvAsync({ ANTHROPIC_API_KEY: "synthetic-env-key" }, () =>
      runSubscriptionJob(cfg),
    );
    expect(result.status).toBe("error");
    expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it("honors a named key after the backup subscription retry overloads", async () => {
    const work = "anthropic:work";
    const cfg = config();
    cfg.auth!.order!.anthropic = [claudeProfile, work];
    cfg.agents!.defaults!.model = {
      primary: "openai/gpt-4.1",
      fallbacks: [claudeRef, `openai/gpt-4o@${platformId}`],
    };
    await saveProfiles({
      [subscriptionId]: oauth(),
      [platformId]: apiKey(),
      [claudeProfile]: oauth("anthropic"),
      [work]: { ...oauth("anthropic"), accountId: "work" },
    });
    h.runEmbeddedAgentMock
      .mockRejectedValueOnce(new FailoverError("Busy", { reason: "overloaded" }))
      .mockRejectedValueOnce(
        new FailoverError("Failed renewal", {
          reason: "auth_permanent",
          profileId: claudeProfile,
          rawError: "OAuth token refresh failed for anthropic: invalid_grant",
        }),
      )
      .mockRejectedValueOnce(new FailoverError("Busy", { reason: "overloaded", profileId: work }));
    const result = await runSubscriptionJob(cfg);
    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => r.authProfileId)).toEqual([
      subscriptionId,
      claudeProfile,
      work,
      platformId,
    ]);
  });

  it("keeps the overload error after skipping a refused subscription and an unnamed key", async () => {
    const cfg = config();
    cfg.agents!.defaults!.model = {
      primary: "openai/gpt-4.1",
      fallbacks: [`openai/gpt-4o@${backupId}`, claudeRef],
    };
    await saveProfiles({
      [subscriptionId]: oauth(),
      [backupId]: failedRenewal(backupId),
      [claudeProfile]: { ...apiKey(), provider: "anthropic" },
    });
    h.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError("Busy", { reason: "overloaded", profileId: subscriptionId }),
    );
    const result = await runSubscriptionJob(cfg);
    expect(result.error).toContain("Busy");
    expect(result.error).toContain("This model is unavailable with your saved accounts.");
    expect(result.errorClassification).toEqual({ kind: "reason", reason: "overloaded" });
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });

  it.each(["unnamed", "named offline", "named busy"])(
    "uses a paid backup only when named after a local outage (%s)",
    async (kind) => {
      const cfg = config();
      const named = kind !== "unnamed";
      const key = "anthropic:platform";
      cfg.auth!.profiles![backupId] = { provider: "openai", mode: "oauth" };
      cfg.auth!.order!.openai = [subscriptionId, backupId];
      cfg.auth!.order!.anthropic = named ? [claudeProfile, key] : [key];
      cfg.agents!.defaults!.model = {
        primary: "ollama/local",
        fallbacks: [named ? `${claudeRef}@${key}` : claudeRef, "openai/gpt-4.1"],
      };
      await saveProfiles({
        [subscriptionId]: named ? { ...oauth(), expires: 1, refreshExpiresAt: 1 } : oauth(),
        [backupId]: { ...oauth(), accountId: "second" },
        [key]: { ...apiKey(), provider: "anthropic" },
        ...(named ? { [claudeProfile]: oauth("anthropic") } : {}),
      });
      h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "ollama", model: "local" });
      if (kind === "named busy") {
        h.runEmbeddedAgentMock.mockRejectedValueOnce(
          new FailoverError("Busy", { reason: "overloaded" }),
        );
      } else {
        h.preflightCronModelProviderMock.mockResolvedValueOnce({
          status: "unavailable",
          reason: "offline",
        });
      }
      const result = await runSubscriptionJob(cfg);
      expect(result.status, result.error).toBe("ok");
      expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => [r.model, r.authProfileId])).toEqual([
        ...(kind === "named busy" ? [["local", undefined]] : []),
        named ? [claudeModel, key] : ["gpt-4.1", subscriptionId],
      ]);
    },
  );

  it("resumes a keyless local backup without the key promoted during preflight", async () => {
    const cfg = config();
    await saveProfiles({ [subscriptionId]: oauth(), [platformId]: apiKey() });
    cfg.agents!.defaults!.model = {
      primary: claudeRef,
      fallbacks: [`openai/gpt-4o@${platformId}`, "ollama/local"],
    };
    cfg.models = { providers: { ollama: { ...localProvider("local"), api: "ollama" } } };
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "anthropic", model: claudeModel });
    h.preflightCronModelProviderMock.mockResolvedValueOnce({
      status: "unavailable",
      reason: "offline",
    });
    h.runEmbeddedAgentMock
      .mockRejectedValueOnce(
        new FailoverError("Busy", { reason: "overloaded", profileId: platformId }),
      )
      .mockResolvedValueOnce({ payloads: [], meta: { yielded: true } });
    await resumeAfterCommand();
    const result = await runSubscriptionJob(cfg);
    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => [r.model, r.authProfileId])).toEqual([
      ["gpt-4o", platformId],
      ["local", undefined],
      ["local", undefined],
    ]);
  });

  it("keeps a promoted account on its own model after a local outage", async () => {
    const work = "anthropic:work";
    await saveProfiles({
      [subscriptionId]: oauth(),
      [claudeProfile]: claudeToken(),
      "anthropic:platform": { ...apiKey(), provider: "anthropic" },
      [work]: claudeToken(),
    });
    const cfg = config();
    cfg.auth!.order!.anthropic = ["anthropic:platform", claudeProfile, work];
    cfg.agents!.defaults!.model = {
      primary: "ollama/local",
      fallbacks: [`${claudeRef}@${work}`, "anthropic/claude-haiku-4-5"],
    };
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "ollama", model: "local" });
    h.preflightCronModelProviderMock.mockResolvedValueOnce({
      status: "unavailable",
      reason: "offline",
    });
    h.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError("Busy", { reason: "overloaded", profileId: work }),
    );
    const result = await runSubscriptionJob(cfg);
    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock.mock.calls.map(([r]) => [r.model, r.authProfileId])).toEqual([
      [claudeModel, work],
      ["claude-haiku-4-5", claudeProfile],
    ]);
  });

  it.each([
    ["overload", subscriptionId, backupId, subscriptionId],
    ["rate limit", subscriptionId, backupId, subscriptionId],
    ["backup renewal", subscriptionId, backupId, subscriptionId],
    ["backup retry", subscriptionId, platformId, subscriptionId],
    ["provider change", subscriptionId, "anthropic:work", subscriptionId],
    ["backup skip", subscriptionId, platformId, backupId],
    ["preflight", backupId, platformId, backupId],
    ["removed backup", "openai:removed", platformId, backupId],
    ["unnamed fallback", backupId, subscriptionId, backupId],
    ["pinned repeat", backupId, subscriptionId, backupId],
  ])("uses the named backup after %s", async (cause, first, second, skipped) => {
    const retry = cause === "backup retry";
    const renewal = cause === "backup renewal" || retry;
    await saveProfiles({
      [platformId]: apiKey(),
      [subscriptionId]: oauth(),
      [backupId]: retry ? failedRenewal(backupId) : renewal ? oauth() : apiKey(),
    });
    const cfg = config();
    cfg.auth!.profiles![backupId] = { provider: "openai", mode: renewal ? "oauth" : "api_key" };
    const repeat = cause === "unnamed fallback" || cause === "pinned repeat";
    const local = cause === "preflight" || repeat || cause === "removed backup";
    const next = repeat ? "gpt-4o" : "gpt-4.1-mini";
    cfg.agents!.defaults!.model = {
      primary: local ? "ollama/local" : "openai/gpt-4.1",
      fallbacks: [
        `openai/gpt-4o@${local ? first : backupId}`,
        repeat ? `openai/${next}` : `openai/${next}@${platformId}`,
      ],
    };
    if (cause === "provider change") {
      setupClaudeCliBackend();
      await saveProfiles({ [claudeProfile]: claudeToken(), [second]: claudeToken() });
      cfg.agents!.defaults!.model.fallbacks = [`${claudeRef}@${second}`];
      cfg.agents!.defaults!.models = { [claudeRef]: { agentRuntime: { id: "claude-cli" } } };
      cfg.auth!.order!.anthropic = [claudeProfile, second];
      h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));
    }
    if (local) {
      h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "ollama", model: "local" });
      h.preflightCronModelProviderMock.mockResolvedValueOnce({
        status: "unavailable",
        reason: "offline",
      });
    }
    const sessionId = `named-backup-${cause}`;
    h.resolveCronSessionMock.mockReturnValue(
      h.makeCronSession({ sessionEntry: h.makeCronSessionEntry({ sessionId }) }),
    );
    markFallbackCandidateSkipped({
      sessionId,
      provider: "openai",
      model: local ? next : "gpt-4o",
      authScope: skipped,
      reason: "auth",
      ttlMs: 60_000,
    });
    h.runEmbeddedAgentMock.mockRejectedValueOnce(
      cause === "removed backup"
        ? createSelectedAuthProfileUnavailableError({
            provider: "openai",
            modelId: "gpt-4o",
            profileId: first,
          })
        : new FailoverError("Busy", {
            reason: cause === "rate limit" ? "rate_limit" : "overloaded",
            profileId: first,
          }),
    );
    if (cause === "backup renewal") {
      h.runEmbeddedAgentMock.mockRejectedValueOnce(
        new FailoverError("Failed renewal", {
          reason: "auth_permanent",
          profileId: backupId,
          rawError: "OAuth token refresh failed for openai: invalid_grant",
        }),
      );
    }
    const result = await runSubscriptionJob(
      cfg,
      cause === "pinned repeat" ? "user" : "auto",
      cause === "unnamed fallback" ? "openai:removed" : subscriptionId,
    );
    expect([
      ...h.runEmbeddedAgentMock.mock.calls.map(([request]) => request.authProfileId),
      ...h.runCliAgentMock.mock.calls.map(([request]) => request.authProfileId),
    ]).toEqual(cause === "backup renewal" ? [first, second, platformId] : [first, second]);
    expect(result.status, result.error).toBe("ok");
    if (cause === "rate limit") {
      const { runWithModelFallback } = await vi.importActual<
        typeof import("../agents/model-fallback-runner.js")
      >("../agents/model-fallback-runner.js");
      const chat = await runWithModelFallback({
        cfg,
        provider: "openai",
        model: "gpt-4.1",
        sessionId,
        stickySessionFallback: true,
        userLockedAuthProfileId: platformId,
        run: async (_, model) => model,
      });
      expect(chat.result).toBe("gpt-4.1");
    }
  });

  it("executes a reloaded native-owned job without resolving its irrelevant host profile", async () => {
    const runtimeAuthority = {
      version: 1 as const,
      runtimeId: "openclaw",
      namespace: "synthetic.inference",
      payload: { account: "synthetic-native-account" },
    };
    const job = makeAuthJob({
      runtimeAuthority,
      payload: {
        kind: "agentTurn",
        message: "check status",
        model: "openai/gpt-4.1@openai:missing-native-only",
      },
    });
    const storePath = state.statePath("cron", "jobs.json");
    await saveCronJobsStore(storePath, { version: 1, jobs: [job] });
    const reloaded = (await loadCronJobsStore(storePath)).jobs[0];
    if (!reloaded) {
      throw new Error("Expected the native-owned persisted job");
    }
    h.resolveSessionAuthSelectionMock.mockRejectedValue(
      new Error("Host auth must not be resolved"),
    );
    h.runEmbeddedAgentMock.mockImplementation(async (request: AgentRequest) => {
      expect(request.scheduledRuntimeAuthority).toEqual(runtimeAuthority);
      expect(request.authProfileId).toBeUndefined();
      request.userTurnTranscriptRecorder?.markBlocked();
      return { payloads: [{ text: "native authorized account" }], meta: { agentMeta: {} } };
    });
    const result = await runWithConfig(config(), reloaded);
    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(h.resolveSessionAuthSelectionMock).not.toHaveBeenCalled();
    expect(h.runCliAgentMock).not.toHaveBeenCalled();
  });

  it("runs a native Claude CLI job without adopting an unrelated host account", async () => {
    await saveProfiles({ [platformId]: apiKey() });
    setupClaudeCliBackend();
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "claude-cli", model: "sonnet" });
    h.resolveSessionAuthSelectionMock.mockResolvedValue(undefined);
    h.runCliAgentMock.mockResolvedValue(cliReply("sonnet"));

    const result = await runWithConfig(config("claude-cli/sonnet"));

    expect(result.status, result.error).toBe("ok");
    expect(h.runCliAgentMock).toHaveBeenCalledOnce();
    expect(h.runCliAgentMock.mock.lastCall?.[0].authProfileId).toBeUndefined();
    expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it.each(["cron", "event"] as const)(
    "selects the live CLI fallback account for %s (#144047)",
    async (trigger) => {
      setupClaudeCliBackend();
      h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "openai", model: "gpt-4.1" });
      h.resolveSessionAuthSelectionMock.mockResolvedValue({
        profileId: platformId,
        source: "auto",
      });
      await saveProfiles({ [platformId]: apiKey(), "claude-cli:personal": oauth("claude-cli") });
      h.runWithModelFallbackMock.mockImplementation(
        async (params: TestModelFallbackRunnerParams) => {
          await runInitialModelFallbackAttempt(params);
          return {
            result: await runFallbackModelAttempt(params, "openai", "gpt-4o", "unknown"),
            provider: "openai",
            model: "gpt-4o",
            attempts: [],
          };
        },
      );
      const cfg = config();
      cfg.agents!.defaults!.model = { primary: "openai/gpt-4.1", fallbacks: ["openai/gpt-4o"] };
      cfg.agents!.defaults!.models = { "openai/gpt-4o": { agentRuntime: { id: "claude-cli" } } };
      cfg.auth!.order = { "claude-cli": ["claude-cli:personal"] };
      h.runCliAgentMock.mockResolvedValue(cliReply("gpt-4o"));

      const result = await runWithConfig(cfg, undefined, trigger);

      expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
      expect(result.status, result.error).toBe("ok");
      expect(h.runCliAgentMock).toHaveBeenCalledOnce();
      expect(h.runCliAgentMock.mock.lastCall?.[0].trigger).toBe(trigger);
      expect(h.runCliAgentMock.mock.lastCall?.[0].authProfileId).toBe("claude-cli:personal");
    },
  );

  it("does not hand a pinned account to a fallback CLI on another provider", async () => {
    setupClaudeCliBackend();
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "openai", model: "gpt-4.1" });
    h.resolveSessionAuthSelectionMock.mockResolvedValue({ profileId: platformId, source: "user" });
    await saveProfiles({ [platformId]: apiKey(), [claudeProfile]: claudeToken() });
    h.runWithModelFallbackMock.mockImplementation(async (params: TestModelFallbackRunnerParams) => {
      await runInitialModelFallbackAttempt(params);
      return {
        result: await runFallbackModelAttempt(params, "anthropic", claudeModel, "unknown"),
        provider: "anthropic",
        model: claudeModel,
        attempts: [],
      };
    });
    const cfg = config();
    cfg.agents!.defaults!.model = { primary: "openai/gpt-4.1", fallbacks: [claudeRef] };
    cfg.agents!.defaults!.models = { [claudeRef]: { agentRuntime: { id: "claude-cli" } } };
    cfg.auth!.profiles![claudeProfile] = { provider: "anthropic", mode: "token" };
    cfg.auth!.order = { ...cfg.auth!.order, anthropic: [claudeProfile] };
    h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));

    const result = await runWithConfig(
      cfg,
      makeAuthJob({
        payload: {
          kind: "agentTurn",
          message: "check status",
          model: `openai/gpt-4.1@${platformId}`,
        },
      }),
    );

    expect(result.status, result.error).toBe("ok");
    expect(h.runCliAgentMock).toHaveBeenCalledOnce();
    expect(h.runCliAgentMock.mock.lastCall?.[0].authProfileId).not.toBe(platformId);
  });

  const claudeCliConfig = async (): Promise<OpenClawConfig> => {
    await saveProfiles({ [claudeProfile]: claudeToken() });
    setupClaudeCliBackend();
    const cfg = config(claudeRef);
    cfg.agents!.defaults!.models = { [claudeRef]: { agentRuntime: { id: "claude-cli" } } };
    cfg.auth = {
      profiles: { [claudeProfile]: { provider: "anthropic", mode: "token" } },
      order: { anthropic: [claudeProfile] },
    };
    h.resolveConfiguredModelRefMock.mockReturnValue({
      provider: "anthropic",
      model: claudeModel,
    });
    h.resolveAllowedModelRefMock.mockReturnValue({
      ref: { provider: "anthropic", model: claudeModel },
    });
    return cfg;
  };

  it.each([undefined, `${claudeRef}@${claudeProfile}`])(
    "runs the stored account a Claude CLI runtime forwards (model=%s)",
    async (model) => {
      const cfg = await claudeCliConfig();
      const { resolveSessionAuthSelection } = await vi.importActual<
        typeof import("../agents/auth-profiles/session-override.js")
      >("../agents/auth-profiles/session-override.js");
      h.resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
      h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));

      const result = await runWithConfig(
        cfg,
        makeAuthJob({ payload: { kind: "agentTurn", message: "check status", model } }),
      );

      expect(result.status, result.error).toBe("ok");
      expect(h.runCliAgentMock).toHaveBeenCalledOnce();
      expect(h.runCliAgentMock.mock.lastCall?.[0]).toMatchObject({
        provider: "claude-cli",
        authProfileId: claudeProfile,
      });
      expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { source: "payload", profile: "anthropic:missing", runtime: "claude-cli" },
    { source: "session", profile: "anthropic:missing", runtime: "claude-cli" },
    { source: "payload", profile: undefined, runtime: "claude-cli" },
    { source: "session", profile: undefined, runtime: "claude-cli" },
    { source: "session", profile: "anthropic:claude-cli", runtime: "claude-cli" },
    { source: "session", profile: "anthropic:claude-cli", runtime: "openclaw" },
  ] as const)(
    "honors $source account selection without a credential store (profile=$profile, runtime=$runtime)",
    async ({ source, profile, runtime }) => {
      setupClaudeCliBackend();
      const selectedRef = profile ? `${claudeRef}@${profile}` : claudeRef;
      const cfg = config(source === "session" ? selectedRef : claudeRef);
      delete cfg.auth;
      cfg.agents!.defaults!.models = { [claudeRef]: { agentRuntime: { id: runtime } } };
      h.resolveConfiguredModelRefMock.mockReturnValue({
        provider: "anthropic",
        model: claudeModel,
      });
      h.resolveAllowedModelRefMock.mockReturnValue({
        ref: { provider: "anthropic", model: claudeModel },
      });
      const { resolveEffectiveAgentRuntime } = await vi.importActual<
        typeof import("../agents/thinking-runtime.js")
      >("../agents/thinking-runtime.js");
      h.resolveEffectiveAgentRuntimeMock.mockImplementation(resolveEffectiveAgentRuntime);
      const { resolveSessionAuthSelection } = await vi.importActual<
        typeof import("../agents/auth-profiles/session-override.js")
      >("../agents/auth-profiles/session-override.js");
      h.resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
      if (source === "session") {
        h.resolveCronSessionMock.mockReturnValue(
          h.makeCronSession({
            isNewSession: false,
            sessionEntry: h.makeCronSessionEntry({
              providerOverride: "anthropic",
              modelOverride: claudeModel,
              modelOverrideSource: "user",
            }),
          }),
        );
      }
      h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));
      expect(await hasAnyAuthProfileStoreSourceAsync(state.agentDir())).toBe(false);

      const run = runCronIsolatedAgentTurn(
        makeIsolatedAgentParamsFixture({
          cfg,
          job: makeAuthJob({
            sessionTarget: source === "session" ? "session:hook-existing" : "isolated",
            payload: {
              kind: "agentTurn",
              message: "check status",
              model: source === "payload" ? selectedRef : undefined,
            },
          }),
          trigger: "event",
          message: "check status",
          sessionKey: source === "session" ? "hook-existing" : "cron:job-1",
          lane: "cron",
        }),
      );

      if (source === "payload" && profile === "anthropic:missing") {
        await expect(run).rejects.toMatchObject({
          refusal: "automation-account-missing",
          cause: { code: "selected_auth_profile_unavailable", profileId: profile },
        });
        expect(h.runCliAgentMock).not.toHaveBeenCalled();
      } else if (profile === "anthropic:missing" || runtime === "openclaw") {
        await expect(run).rejects.toMatchObject({
          code: "selected_auth_profile_unavailable",
          profileId: profile,
          message: `Selected auth profile "${profile}" is unavailable.`,
        });
        expect(h.runCliAgentMock).not.toHaveBeenCalled();
      } else {
        const result = await run;
        expect(result.status, result.error).toBe("ok");
        expect(h.runCliAgentMock).toHaveBeenCalledOnce();
        expect(h.runCliAgentMock.mock.lastCall?.[0].authProfileId).toBeUndefined();
      }
      expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
    },
  );

  it.each(["unavailable stored profile", "native login default"])(
    "keeps a session account pin above a configured %s",
    async (selection) => {
      const cfg = await claudeCliConfig();
      if (selection === "native login default") {
        cfg.agents!.defaults!.model = `${claudeRef}@anthropic:claude-cli`;
      }
      const { resolveSessionAuthSelection } = await vi.importActual<
        typeof import("../agents/auth-profiles/session-override.js")
      >("../agents/auth-profiles/session-override.js");
      h.resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
      const { resolveCronAuthSelection } = await import("./isolated-agent/run-prepare-runtime.js");
      const sessionKey = "agent:main:cron:account-pin";
      const sessionEntry: SessionEntry = {
        sessionId: "account-pin-session",
        updatedAt: 1,
        lifecycleRevision: "account-pin-revision",
        authProfileOverride: claudeProfile,
        authProfileOverrideSource: "user",
      };
      const resolved = await resolveCronAuthSelection({
        cfg,
        agentId: "main",
        agentDir: state.agentDir(),
        provider: "anthropic",
        modelId: claudeModel,
        agentRuntime: "claude-cli",
        configuredProfileId:
          selection === "unavailable stored profile" ? "anthropic:missing" : "anthropic:claude-cli",
        cronSession: {
          sessionEntry,
          store: { [sessionKey]: sessionEntry },
          storePath: state.statePath("agents", "main", "sessions", "sessions.json"),
          lifecycleRevision: "account-pin-revision",
          systemSent: false,
          isNewSession: false,
          previousSessionId: undefined,
          resetBoundaryPending: undefined,
          initialSessionEntry: sessionEntry,
        },
        sessionKey,
        isNewSession: false,
      });
      expect(resolved).toMatchObject({ profileId: claudeProfile, source: "user" });
    },
  );
});
