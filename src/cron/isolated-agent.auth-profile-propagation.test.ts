import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/runtime-snapshots.js";
import { hasAnyAuthProfileStoreSourceAsync } from "../agents/auth-profiles/source-check.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import {
  createClaudeCliBackends,
  testing as cliBackendsTesting,
} from "../agents/cli-backends.test-support.js";
import type { RunEmbeddedAgentInternalParams as AgentRequest } from "../agents/embedded-agent-runner/run/internal-params.js";
import {
  fallbackModelAttemptOptions,
  runFallbackModelAttempt,
  runInitialModelFallbackAttempt,
  type TestModelFallbackRunnerParams,
} from "../agents/test-helpers/model-fallback-runner.test-support.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { connectUserModelAccount } from "../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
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
import { loadCronJobsStore, saveCronJobsStore } from "./store.js";
import type { CronStoredJob } from "./types.js";

const runCronIsolatedAgentTurn = await h.loadRunCronIsolatedAgentTurn();
const { resolveAgentDir } = await import("./isolated-agent/run.runtime.js");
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

function runWithConfig(
  cfg: OpenClawConfig,
  job = makeAuthJob(),
  trigger?: "cron" | "event",
  abortSignal?: AbortSignal,
) {
  return runCronIsolatedAgentTurn(
    makeIsolatedAgentParamsFixture({
      cfg,
      job,
      trigger,
      abortSignal,
      message: "check status",
      sessionKey: "cron:job-1",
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

const oauth = (provider = "openai", expires = Date.now() + 3_600_000): AuthProfileCredential => ({
  type: "oauth",
  provider,
  access: "synthetic-subscription-access",
  refresh: "synthetic-subscription-refresh",
  expires,
  accountId: "synthetic-account",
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
      prepareProfileCatalog: true,
      env: { OPENAI_API_KEY: undefined, OPENAI_OAUTH_TOKEN: undefined },
    });
    vi.mocked(resolveAgentDir).mockReturnValue(state.agentDir());
    h.loadModelCatalogOwnerMock.mockImplementation(async ({ config: cfg, agentId = "main" }) => ({
      agentId,
      agentDir: state.agentDir(),
      workspaceDir: state.workspaceDir,
      config: cfg,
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

  it("honors an explicit legacy account pin over changed defaults", async () => {
    await saveProfiles({ [platformId]: apiKey(), [subscriptionId]: oauth() });
    const owner = ensureProfileForEmail("recipient@example.test");
    connectUserModelAccount({
      ownerProfileId: owner.id,
      credential: apiKey(),
      assertCurrent() {},
    });
    const { resolveSessionAuthSelection } = await vi.importActual<
      typeof import("../agents/auth-profiles/session-override.js")
    >("../agents/auth-profiles/session-override.js");
    h.resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
    h.runEmbeddedAgentMock.mockImplementation(async (request: AgentRequest) => {
      expect(request).toMatchObject({
        authProfileId: platformId,
        authProfileIdSource: "user",
        allowAuthProfileFallback: false,
      });
      request.userTurnTranscriptRecorder?.markBlocked();
      return { payloads: [{ text: "pinned account" }], meta: { agentMeta: {} } };
    });

    const result = await runWithConfig(
      config(`openai/gpt-4.1@${subscriptionId}`),
      makeAuthJob({
        ownerProfileId: owner.id,
        accessSource: { kind: "gateway" },
        useTransferredOwnerAccount: true,
        inferenceBinding: { source: "user", provider: "openai", profileId: platformId },
      }),
    );
    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(h.runCliAgentMock).not.toHaveBeenCalled();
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

  const claudeCliConfig = async (profile = claudeToken(), cooldownModel?: string) => {
    await state.writeAuthProfiles({
      version: 1,
      profiles: { [claudeProfile]: profile },
      usageStats: cooldownModel
        ? {
            [claudeProfile]: {
              cooldownModel,
              cooldownReason: "timeout",
              cooldownUntil: Date.now() + 60_000,
            },
          }
        : undefined,
    });
    setupClaudeCliBackend();
    const cfg = config(claudeRef);
    cfg.agents!.defaults!.models = { [claudeRef]: { agentRuntime: { id: "claude-cli" } } };
    cfg.auth = {
      profiles: { [claudeProfile]: { provider: "anthropic", mode: profile.type } },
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

  it.each([
    "no binding",
    "saved",
    "pinned",
    "named backup",
    "renewed",
    "refused",
    "unavailable",
    "unavailable inline",
    "stopped",
    "other model cooldown",
    "same model cooldown",
  ])("upgrade account choice for Claude CLI forwarding (%s)", async (scenario) => {
    const key = "claude-cli:metered";
    const model = scenario === "pinned" ? `${claudeRef}@${claudeProfile}` : undefined;
    const stop = scenario === "stopped" ? new AbortController() : undefined;
    const renew = ["renewed", "refused", "stopped"].includes(scenario);
    const missing = scenario === "unavailable" || scenario === "unavailable inline";
    const unavailable: AuthProfileCredential =
      scenario === "unavailable inline"
        ? { type: "token", provider: "anthropic", token: "${MISSING_CLAUDE_TOKEN}" }
        : {
            type: "token",
            provider: "anthropic",
            tokenRef: { source: "env", provider: "default", id: "MISSING_CLAUDE_TOKEN" },
          };
    const sameModel = scenario === "same model cooldown";
    const otherModel = scenario === "other model cooldown";
    const cfg = await claudeCliConfig(
      missing ? unavailable : renew ? oauth("anthropic", 1) : claudeToken(),
      sameModel ? claudeModel : otherModel ? "claude-sonnet-4-6" : undefined,
    );
    if (scenario !== "no binding") {
      await saveProfiles({ [key]: { ...apiKey(), provider: "claude-cli" } });
    }
    const provider = await import("../agents/auth-profiles/oauth-provider-operations.js");
    using _ = vi.spyOn(provider, "canRefreshOAuthCredential").mockImplementation(async () => {
      stop?.abort("cron: job execution timed out");
      return true;
    });
    using refresh = vi.spyOn(provider, "refreshOAuthCredential");
    if (scenario === "refused") {
      refresh.mockRejectedValue(new Error("invalid_grant"));
    } else {
      refresh.mockResolvedValue({
        access: "renewed",
        refresh: "rotated",
        expires: Date.now() + 3_600_000,
      });
    }
    if (scenario === "named backup") {
      h.runWithModelFallbackMock.mockImplementation(
        async (params: TestModelFallbackRunnerParams) => ({
          result: await params.run("anthropic", claudeModel, {
            ...fallbackModelAttemptOptions(params, "unknown"),
            configuredFallbackProfileId: key,
          }),
          provider: "anthropic",
          model: claudeModel,
          attempts: [],
        }),
      );
    }
    const { resolveSessionAuthSelection } = await vi.importActual<
      typeof import("../agents/auth-profiles/session-override.js")
    >("../agents/auth-profiles/session-override.js");
    h.resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
    h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));

    const result = await runWithConfig(
      cfg,
      makeAuthJob({
        payload: { kind: "agentTurn", message: "check status", model },
        inferenceBinding:
          model || scenario === "no binding"
            ? undefined
            : {
                source: "auto",
                provider: "anthropic",
                profileId: claudeProfile,
                authRequirement: "subscription",
              },
      }),
      undefined,
      stop?.signal,
    );

    if (stop) {
      expect(stop.signal.aborted).toBe(true);
      expect(refresh).not.toHaveBeenCalled();
      expect(h.runCliAgentMock).not.toHaveBeenCalled();
      expect(result.status).toBe("error");
      return;
    }
    const keepKey = sameModel || missing || scenario === "refused" || scenario === "named backup";
    expect(result.status, result.error).toBe("ok");
    expect(h.runCliAgentMock).toHaveBeenCalledOnce();
    expect(h.runCliAgentMock.mock.lastCall?.[0]).toMatchObject({
      provider: "claude-cli",
      authProfileId: keepKey ? key : claudeProfile,
    });
    expect(refresh).toHaveBeenCalledTimes(renew ? 1 : 0);
    expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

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
