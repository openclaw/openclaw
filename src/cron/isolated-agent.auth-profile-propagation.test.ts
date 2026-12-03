import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProfileMigrationRequiredError } from "../agents/auth-profiles/legacy-source-diagnostic.js";
import { removeAuthProfilesAcrossOwnerStores } from "../agents/auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/runtime-snapshots.js";
import { hasAnyAuthProfileStoreSourceAsync } from "../agents/auth-profiles/source-check.js";
import { AuthProfileStoreUnreadableError } from "../agents/auth-profiles/store-unreadable-error.js";
import type { AuthProfileCredential, AuthProfileStore } from "../agents/auth-profiles/types.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import {
  createClaudeCliBackends,
  testing as cliBackendsTesting,
} from "../agents/cli-backends.test-support.js";
import { resolveCliExecutionAuthProfileId } from "../agents/cli-execution-auth.js";
import type { RunEmbeddedAgentInternalParams as AgentRequest } from "../agents/embedded-agent-runner/run/internal-params.js";
import {
  isRecordedModelFallbackStop,
  recordModelFallbackStop,
} from "../agents/model-fallback-stop.js";
import {
  runFallbackModelAttempt,
  runInitialModelFallbackAttempt,
  type TestModelFallbackRunnerParams,
} from "../agents/test-helpers/model-fallback-runner.test-support.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import {
  makeIsolatedAgentJobFixture,
  makeIsolatedAgentParamsFixture,
} from "./isolated-agent/job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./isolated-agent/run.suite-helpers.js";
import * as h from "./isolated-agent/run.test-harness.js";
import { resolveCarriedCronModelSelection } from "./isolated-agent/session-carried-model.js";
import { normalizeCronRunErrorText } from "./service/execution-errors.js";
import { loadCronJobsStore, saveCronJobsStore } from "./store.js";
import type { CronStoredJob } from "./types.js";

const runCronIsolatedAgentTurn = await h.loadRunCronIsolatedAgentTurn();
const { resolveAgentDir } = await import("./isolated-agent/run.runtime.js");
// Install the harness before capture loads the shared scheduled-model selector.
const { captureCronInferenceBinding } = await import("./inference-binding.runtime.js");
const { prepareCronRunInference } = await import("./run-inference.js");
const { captureCronUpdatedInferenceBinding } =
  await import("../gateway/server-methods/cron-inference-account.js");
const platformId = "openai:platform";
const subscriptionId = "openai:subscription";
const claudeProfile = "anthropic:default";
const claudeModel = "claude-opus-4-6";
const claudeRef = `anthropic/${claudeModel}`;
const capture = (cfg: OpenClawConfig, model?: string, sessionEntry?: SessionEntry) =>
  captureCronInferenceBinding({ cfg, agentId: "main", model, sessionEntry });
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

const oauth = (provider = "openai"): AuthProfileCredential => ({
  type: "oauth",
  provider,
  access: "synthetic-subscription-access",
  refresh: "synthetic-subscription-refresh",
  expires: Date.now() + 3_600_000,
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
      env: { OPENAI_API_KEY: undefined, OPENAI_OAUTH_TOKEN: undefined },
    });
    // The real credential owner resolves the canonical main directory, not a custom test root.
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

  it("leases the creator's account through settlement and releases it after the turn", async () => {
    const profileId = platformId;
    await saveProfiles({ [platformId]: apiKey(), [subscriptionId]: oauth() });
    const cfg = config();
    const creator: SessionEntry = {
      sessionId: "creator-session",
      updatedAt: 1,
      modelProvider: "openai",
      model: "gpt-4.1",
      authProfileOverride: profileId,
      authProfileOverrideSource: "auto",
    };
    const binding = await capture(cfg, undefined, creator);
    const other = subscriptionId;
    let assertLease: (() => void) | undefined;
    h.runEmbeddedAgentMock.mockImplementation(async (request: AgentRequest) => {
      expect(request).toMatchObject({
        authProfileId: profileId,
        authProfileIdSource: "auto",
        authProfileBinding: { profileId, authRequirement: "api-key" },
        allowAuthProfileFallback: false,
        authProfileFailurePolicy: "local_transient",
      });
      const { authProfileBinding, onSuccessfulAuthProfile } = request;
      if (!authProfileBinding || !onSuccessfulAuthProfile) {
        throw new Error("Expected live binding and account settlement guard");
      }
      const assertCurrent = () => authProfileBinding.assertCurrent();
      expect(() => assertCurrent()).not.toThrow();
      expect(() => onSuccessfulAuthProfile(profileId)).not.toThrow();
      expect(() => onSuccessfulAuthProfile(other)).toThrow(/inference account changed/i);
      assertLease = assertCurrent;
      request.userTurnTranscriptRecorder?.markBlocked();
      return { payloads: [{ text: "same authorized account" }], meta: { agentMeta: {} } };
    });

    // Persistence and changed defaults are covered through real HTTP in auth-continuity.integration.
    const result = await runWithConfig(
      config(`openai/gpt-4.1@${other}`),
      makeAuthJob({ inferenceBinding: binding }),
    );
    expect(result.status, result.error).toBe("ok");
    expect(h.resolveSessionAuthSelectionMock).not.toHaveBeenCalled();
    expect(assertLease).toBeTypeOf("function");
    expect(() => assertLease!()).toThrow(/disconnected|replaced/i);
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
      expect(request.authProfileBinding).toBeUndefined();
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
    "keeps %s CLI fallback on its account boundary (#144047)",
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
      if (trigger === "cron") {
        expect(result.status).toBe("error");
        expect(result.error).toContain("Automation has no recorded inference account");
        // The refusal names the runtime and account, and the exact command that records it.
        expect(result.error).toContain(
          "Runtime claude-cli would run openai/gpt-4o with stored account claude-cli:personal",
        );
        expect(result.error).toContain(
          "openclaw automations edit test-job --model openai/gpt-4o@claude-cli:personal",
        );
        expect(result.errorClassification).toEqual({ kind: "permanent" });
        expect(result.failureNotificationDetail).toEqual({ kind: "inference-account-unrecorded" });
        expect(h.runCliAgentMock).not.toHaveBeenCalled();
      } else {
        expect(result.status, result.error).toBe("ok");
        expect(h.runCliAgentMock).toHaveBeenCalledOnce();
        expect(h.runCliAgentMock.mock.lastCall?.[0].trigger).toBe("event");
        expect(h.runCliAgentMock.mock.lastCall?.[0].nativeAuthOnly).toBeUndefined();
        expect(h.runCliAgentMock.mock.lastCall?.[0].authProfileId).toBe("claude-cli:personal");
      }
    },
  );

  it.each([
    { trigger: "cron", cli: true },
    { trigger: "event", cli: true },
    { trigger: "cron", cli: false },
  ] as const)(
    "handles a legacy bound job whose default moves for $trigger with cli=$cli (#144047)",
    async ({ trigger, cli }) => {
      await saveProfiles({ "openai:work": apiKey(), "claude-cli:personal": oauth("claude-cli") });
      const cfg = config();
      const captured = await capture(cfg, "openai/gpt-4.1@openai:work");
      expect(captured).toMatchObject({ profileId: "openai:work", source: "user" });
      // Captured before bindings recorded their runtime, so the run derives one as before.
      const { runtime: _runtime, ...binding } = captured!;
      const storePath = state.statePath("cron", "jobs.json");
      await saveCronJobsStore(storePath, {
        version: 1,
        jobs: [makeAuthJob({ inferenceBinding: binding })],
      });
      setupClaudeCliBackend();
      const provider = cli ? "openai" : "anthropic";
      const model = cli ? "gpt-4o" : "claude-sonnet-4-5";
      h.resolveConfiguredModelRefMock.mockReturnValue({ provider, model });
      cfg.agents!.defaults!.model = `${provider}/${model}`;
      if (cli) {
        cfg.agents!.defaults!.models = { "openai/gpt-4o": { agentRuntime: { id: "claude-cli" } } };
      }
      cfg.auth!.order = { "claude-cli": ["claude-cli:personal"] };
      clearRuntimeAuthProfileStoreSnapshots();
      await cleanupSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
      const reloaded = (await loadCronJobsStore(storePath)).jobs[0];
      if (!reloaded) {
        throw new Error("Expected the persisted automation");
      }
      const result = await runWithConfig(cfg, reloaded, trigger);

      expect(reloaded.inferenceBinding).toEqual(binding);
      expect((await loadCronJobsStore(storePath)).jobs[0]?.inferenceBinding).toEqual(binding);
      if (!cli) {
        // Another provider records no account, so it selects credentials live, like an
        // interactive run, and never borrows the recorded openai account.
        expect(result.status, result.error).toBe("ok");
        expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
        const params = h.runEmbeddedAgentMock.mock.lastCall?.[0];
        expect(params?.scheduledLiveProviderAuth).toBe(true);
        expect(params?.authProfileBinding).toBeUndefined();
        expect(params?.authProfileId).not.toBe("openai:work");
        return;
      }
      // On the recorded provider, a CLI login still can't replace the recorded account.
      expect(result.status).toBe("error");
      expect(result.error).toContain("runs openai on account openai:work");
      expect(result.error).toContain("signs in through its own CLI login");
      expect(result.error).toContain(
        `openclaw automations edit ${reloaded.id} --model <provider/model>@<profileId>`,
      );
      expect(h.resolveSessionAuthSelectionMock).not.toHaveBeenCalled();
      expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(h.runCliAgentMock).not.toHaveBeenCalled();
    },
  );

  it("keeps a bound job on its recorded runtime when config moves its model to a CLI", async () => {
    await saveProfiles({ "openai:work": apiKey(), "claude-cli:personal": oauth("claude-cli") });
    const cfg = config();
    const binding = await capture(cfg, "openai/gpt-4.1@openai:work");
    expect(binding?.runtime).toBeTruthy();
    setupClaudeCliBackend();
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "openai", model: "gpt-4o" });
    cfg.agents!.defaults!.model = "openai/gpt-4o";
    cfg.agents!.defaults!.models = { "openai/gpt-4o": { agentRuntime: { id: "claude-cli" } } };
    h.runEmbeddedAgentMock.mockImplementation(async (request: AgentRequest) => {
      expect(request.authProfileBinding?.profileId).toBe("openai:work");
      expect(request.agentHarnessRuntimeOverride).toBe(binding?.runtime);
      request.userTurnTranscriptRecorder?.markBlocked();
      return { payloads: [{ text: "recorded runtime" }], meta: { agentMeta: {} } };
    });

    const result = await runWithConfig(cfg, makeAuthJob({ inferenceBinding: binding }));

    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(h.runCliAgentMock).not.toHaveBeenCalled();
  });

  // A job saved while its OpenAI route ran on Codex keeps `runtime: "codex"`. After operators
  // move the route to OpenClaw's own runtime (and remove the Codex plugin), its scheduled runs
  // still ask for Codex. Only an explicit rebind moves it; a plain account edit keeps Codex.
  it.each([
    { edit: "account edit", accountEdit: true, rebindRuntime: false, runtime: "codex" },
    {
      edit: "account edit with rebindRuntime",
      accountEdit: true,
      rebindRuntime: true,
      runtime: "openclaw",
    },
    { edit: "runtime-only rebind", accountEdit: false, rebindRuntime: true, runtime: "openclaw" },
  ])(
    "runs a Codex-recorded job on $runtime after an $edit once its route moved to openclaw",
    async ({ accountEdit, rebindRuntime, runtime }) => {
      await saveProfiles({ [subscriptionId]: oauth() });
      const cfg = config();
      const ref = "openai/gpt-4.1";
      cfg.agents!.defaults!.models = { [ref]: { agentRuntime: { id: "codex" } } };
      const payload = {
        kind: "agentTurn" as const,
        message: "check status",
        model: `${ref}@${subscriptionId}`,
      };
      const recorded = await capture(cfg, payload.model);
      expect(recorded).toMatchObject({
        provider: "openai",
        profileId: subscriptionId,
        runtime: "codex",
      });

      // The operator moves the route to OpenClaw's own runtime, then edits the job.
      cfg.agents!.defaults!.models = { [ref]: { agentRuntime: { id: "openclaw" } } };
      const job = makeAuthJob({ payload, inferenceBinding: recorded });
      const edited = await captureCronUpdatedInferenceBinding(
        job,
        accountEdit ? { payload } : {},
        cfg,
        {} as Parameters<typeof captureCronUpdatedInferenceBinding>[3],
        { rebindRuntime },
      );
      edited?.disposeInferenceAuthorization();
      expect(edited?.inferenceBinding).toMatchObject({
        provider: "openai",
        profileId: subscriptionId,
        source: "user",
        runtime,
      });
      expect(job.inferenceBinding).toBe(recorded);

      // The scheduled run asks for the runtime the edited binding records.
      const { resolveEffectiveAgentRuntime } = await vi.importActual<
        typeof import("../agents/thinking-runtime.js")
      >("../agents/thinking-runtime.js");
      h.resolveEffectiveAgentRuntimeMock.mockImplementation(resolveEffectiveAgentRuntime);
      h.runEmbeddedAgentMock.mockImplementation(async (request: AgentRequest) => {
        expect(request.authProfileBinding?.profileId).toBe(subscriptionId);
        expect(request.agentHarnessRuntimeOverride).toBe(runtime);
        request.userTurnTranscriptRecorder?.markBlocked();
        return { payloads: [{ text: "scheduled reply" }], meta: { agentMeta: {} } };
      });

      const result = await runWithConfig(
        cfg,
        makeAuthJob({ payload, inferenceBinding: edited?.inferenceBinding ?? undefined }),
      );

      expect(result.status, result.error).toBe("ok");
      expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    },
  );

  it("refuses a runtime rebind that would not record an account", async () => {
    await saveProfiles({ [subscriptionId]: oauth() });
    const cfg = config();
    const recorded = await capture(cfg, `openai/gpt-4.1@${subscriptionId}`);
    const payload = {
      kind: "agentTurn" as const,
      message: "check status",
      model: "openai/gpt-4.1",
    };
    const job = makeAuthJob({ payload, inferenceBinding: recorded });

    await expect(
      captureCronUpdatedInferenceBinding(
        job,
        { payload },
        cfg,
        {} as Parameters<typeof captureCronUpdatedInferenceBinding>[3],
        { rebindRuntime: true },
      ),
    ).rejects.toThrow(/--model <provider\/model>@<profileId>/);
    expect(job.inferenceBinding).toBe(recorded);
  });

  // Claude CLI forwards a stored Anthropic account the same way interactive chat does.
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

  it.each([
    { model: undefined, source: "auto" },
    { model: `${claudeRef}@${claudeProfile}`, source: "user" },
  ] as const)(
    "records and runs the stored account a Claude CLI runtime forwards (model=$model)",
    async ({ model, source }) => {
      const cfg = await claudeCliConfig();
      const binding = await capture(cfg, model);
      expect(binding).toMatchObject({
        provider: "anthropic",
        profileId: claudeProfile,
        authRequirement: "subscription",
        source,
      });
      let assertCurrent: (() => void) | undefined;
      h.runCliAgentMock.mockImplementation(async (request) => {
        assertCurrent = request.assertCurrent;
        expect(assertCurrent).toBeTypeOf("function");
        assertCurrent?.();
        return cliReply(claudeModel);
      });

      const result = await runWithConfig(cfg, makeAuthJob({ inferenceBinding: binding }));

      expect(result.status, result.error).toBe("ok");
      expect(h.runCliAgentMock).toHaveBeenCalledOnce();
      expect(h.runCliAgentMock.mock.lastCall?.[0]).toMatchObject({
        provider: "claude-cli",
        authProfileId: claudeProfile,
      });
      expect(h.runCliAgentMock.mock.lastCall?.[0].nativeAuthOnly).toBeUndefined();
      expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(() => assertCurrent?.()).toThrow(/disconnected|replaced|settlement/i);
    },
  );

  it.each(["migration", "unreadable", "abort", "terminal"] as const)(
    "preserves a CLI account %s failure after acquiring scheduled authorization",
    async (kind) => {
      const cfg = await claudeCliConfig();
      const binding = await capture(cfg);
      const inference = await prepareCronRunInference({
        job: { id: "job-cli-failure" },
        binding: binding ?? undefined,
        cfg,
        agentDir: state.agentDir(),
      });
      if (!inference) {
        throw new Error("Expected the captured account's run authorization");
      }
      const secret = "sk-abcdefghijklmnopqrstuv";
      const failure =
        kind === "migration"
          ? new AuthProfileMigrationRequiredError({ agentDir: state.agentDir(), sources: [] })
          : kind === "unreadable"
            ? new AuthProfileStoreUnreadableError(state.statePath("unreadable.sqlite"))
            : new Error(`Authorization: Bearer ${secret}`);
      if (kind === "abort") {
        failure.name = "AbortError";
      } else if (kind === "terminal") {
        recordModelFallbackStop(failure);
      }
      try {
        // Fail the resolver's second store read, after the saved account was admitted.
        // Failing initial authorization would never reach the compatibility wrapper.
        await expect(
          inference.resolveCliAuthProfile(
            binding!.provider,
            (selected) =>
              resolveCliExecutionAuthProfileId({
                cliExecutionProvider: "claude-cli",
                authProfileProvider: "anthropic",
                config: cfg,
                agentDir: state.agentDir(),
                selected,
                loadAuthProfileStoreForRuntimeAsync: async () => {
                  throw failure;
                },
              }),
            async () => undefined,
          ),
        ).rejects.toBe(failure);
        const message = normalizeCronRunErrorText(failure);
        expect(message).not.toContain(secret);
        expect(message).not.toContain("incompatible with its recorded inference account");
        if (
          failure instanceof AuthProfileMigrationRequiredError ||
          failure instanceof AuthProfileStoreUnreadableError
        ) {
          expect(message).toContain(failure.code);
          expect(message).toContain("openclaw doctor --fix");
        }
        expect(isRecordedModelFallbackStop(failure)).toBe(kind === "terminal");
      } finally {
        inference.dispose();
      }
    },
  );

  it.each(["missing", "incompatible"] as const)(
    "keeps account adoption advice for a %s CLI profile",
    async (kind) => {
      const cfg = await claudeCliConfig();
      const binding = await capture(cfg);
      const inference = await prepareCronRunInference({
        job: { id: "job-cli-failure" },
        binding: binding ?? undefined,
        cfg,
        agentDir: state.agentDir(),
      });
      if (!inference) {
        throw new Error("Expected the captured account's run authorization");
      }
      try {
        await expect(
          inference.resolveCliAuthProfile(
            binding!.provider,
            (selected) =>
              resolveCliExecutionAuthProfileId({
                cliExecutionProvider: "claude-cli",
                authProfileProvider: "anthropic",
                config: cfg,
                agentDir: state.agentDir(),
                selected,
                loadAuthProfileStoreForRuntimeAsync: async (): Promise<AuthProfileStore> => ({
                  version: 1,
                  profiles: kind === "missing" ? {} : { [claudeProfile]: apiKey() },
                }),
              }),
            async () => undefined,
          ),
        ).rejects.toMatchObject({
          message: expect.stringContaining("--model <provider/model>@<profileId>"),
          cause: expect.objectContaining({ name: "CliExecutionAuthProfileError" }),
        });
      } finally {
        inference.dispose();
      }
    },
  );

  it.each(["removed", "reconnected"] as const)(
    "rejects a %s account during CLI preparation before credential use",
    async (change) => {
      const cfg = await claudeCliConfig();
      const binding = await capture(cfg);
      const credentialUse = vi.fn();
      h.runCliAgentMock.mockImplementation(async (request) => {
        expect(request.assertCurrent).toBeTypeOf("function");
        request.assertCurrent?.();
        await removeAuthProfilesAcrossOwnerStores({
          profileIds: [claudeProfile],
          agentDir: state.agentDir(),
        });
        if (change === "reconnected") {
          await saveProfiles({ [claudeProfile]: claudeToken() });
        }
        request.assertCurrent?.();
        credentialUse();
        return { payloads: [{ text: "must not run" }], meta: {} };
      });
      const result = await runWithConfig(cfg, makeAuthJob({ inferenceBinding: binding }));
      expect(result.status).toBe("error");
      expect(result.error).toMatch(/disconnected|replaced/i);
      expect(credentialUse).not.toHaveBeenCalled();
    },
  );

  it("leaves a native Claude CLI login unbound and rejects a missing explicit account", async () => {
    const cfg = await claudeCliConfig();

    await expect(capture(cfg, `${claudeRef}@anthropic:claude-cli`)).resolves.toBeNull();
    await expect(capture(cfg, `${claudeRef}@anthropic:missing`)).rejects.toThrow(
      /No credentials found for profile "anthropic:missing"/,
    );
  });

  it("adopts a stored Claude account and explicitly switches to native-only CLI execution", async () => {
    const cfg = await claudeCliConfig();
    const { resolveEffectiveAgentRuntime } = await vi.importActual<
      typeof import("../agents/thinking-runtime.js")
    >("../agents/thinking-runtime.js");
    h.resolveEffectiveAgentRuntimeMock.mockImplementation(resolveEffectiveAgentRuntime);
    const update = async (model: string, inferenceBinding?: CronStoredJob["inferenceBinding"]) => {
      const payload = { kind: "agentTurn" as const, message: "check status", model };
      return await captureCronUpdatedInferenceBinding(
        makeAuthJob({ payload, inferenceBinding }),
        { payload },
        cfg,
        {} as Parameters<typeof captureCronUpdatedInferenceBinding>[3],
      );
    };

    const selected = await update(`${claudeRef}@${claudeProfile}`);
    try {
      expect(selected?.inferenceBinding).toMatchObject({
        provider: "anthropic",
        profileId: claudeProfile,
        authRequirement: "subscription",
        source: "user",
      });
    } finally {
      selected?.disposeInferenceAuthorization?.();
    }
    const model = `${claudeRef}@anthropic:claude-cli`;
    const adopted = await update(model, selected?.inferenceBinding ?? undefined);
    expect(adopted?.inferenceBinding).toBeNull();
    const { resolveSessionAuthSelection } = await vi.importActual<
      typeof import("../agents/auth-profiles/session-override.js")
    >("../agents/auth-profiles/session-override.js");
    h.resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
    h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));
    const result = await runWithConfig(
      cfg,
      makeAuthJob({
        inferenceBinding: adopted?.inferenceBinding,
        payload: { kind: "agentTurn", message: "check status", model, toolsAllow: ["read"] },
      }),
    );
    expect(result.status, result.error).toBe("ok");
    expect(h.runCliAgentMock.mock.lastCall?.[0]).toMatchObject({
      provider: "claude-cli",
      model: claudeModel,
      nativeAuthOnly: true,
      toolsAllow: ["read"],
    });
    expect(h.runCliAgentMock.mock.lastCall?.[0].authProfileId).toBeUndefined();
    expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  // Hook events use this runner without cron.add capturing an inference account.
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
        // The same-model session preference must retain the configured account choice.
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

      if (profile === "anthropic:missing" || runtime === "openclaw") {
        // Hook and scheduler callers own reporting of preparation rejections.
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

  it("keeps the recorded runtime when an edit selects a different account", async () => {
    const cfg = await embeddedAnthropicConfig({
      type: "api_key",
      provider: "anthropic",
      key: "synthetic-anthropic-key",
    });
    const recorded = await captureFromCreator(cfg, claudeCliCreator());
    expect(recorded?.runtime).toBe("claude-cli");
    const payload = {
      kind: "agentTurn" as const,
      message: "check status",
      model: `${claudeRef}@${claudeProfile}`,
    };

    // Config alone would pick the embedded runtime; the job keeps the one it runs on.
    const edited = await captureCronUpdatedInferenceBinding(
      makeAuthJob({ payload, inferenceBinding: recorded }),
      { payload },
      cfg,
      {} as Parameters<typeof captureCronUpdatedInferenceBinding>[3],
    );
    try {
      expect(edited?.inferenceBinding).toMatchObject({
        profileId: claudeProfile,
        source: "user",
        runtime: "claude-cli",
      });
    } finally {
      edited?.disposeInferenceAuthorization?.();
    }
  });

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

  it("rejects an account edit that would move the job off its unavailable recorded runtime", async () => {
    const cfg = await embeddedAnthropicConfig({
      type: "api_key",
      provider: "anthropic",
      key: "synthetic-anthropic-key",
    });
    const recorded = await captureFromCreator(cfg, claudeCliCreator());
    expect(recorded?.runtime).toBe("claude-cli");
    // claude-cli stops being a CLI backend for this config after capture.
    h.isCliProviderMock.mockImplementation(() => false);
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => [],
      resolvePluginSetupCliBackend: () => undefined,
    });
    const payload = {
      kind: "agentTurn" as const,
      message: "check status",
      model: `${claudeRef}@${claudeProfile}`,
    };
    const job = makeAuthJob({ payload, inferenceBinding: recorded });

    await expect(
      captureCronUpdatedInferenceBinding(
        job,
        { payload },
        cfg,
        {} as Parameters<typeof captureCronUpdatedInferenceBinding>[3],
      ),
    ).rejects.toThrow(/runs on runtime claude-cli, which is unavailable/);
    expect(job.inferenceBinding).toBe(recorded);
  });
  // The Oct 20 shape: a `current` job created from a conversation that runs Claude through
  // claude-cli, on an Anthropic model the config alone would run embedded, with a stored
  // Anthropic key. The run copies the conversation's runtime, so capture must resolve it too.
  const claudeCliCreator = (): SessionEntry => ({
    sessionId: "creator-session",
    updatedAt: 1,
    modelOverride: claudeModel,
    providerOverride: "anthropic",
    modelOverrideSource: "user",
    agentRuntimeOverride: "claude-cli",
  });
  const embeddedAnthropicConfig = async (credential: AuthProfileCredential) => {
    await saveProfiles({ [claudeProfile]: credential });
    setupClaudeCliBackend();
    const cfg = config(claudeRef);
    cfg.auth = {
      profiles: {
        [claudeProfile]: {
          provider: "anthropic",
          mode: credential.type === "api_key" ? "api_key" : "token",
        },
      },
      order: { anthropic: [claudeProfile] },
    };
    h.resolveConfiguredModelRefMock.mockReturnValue({ provider: "anthropic", model: claudeModel });
    h.resolveAllowedModelRefMock.mockReturnValue({
      ref: { provider: "anthropic", model: claudeModel },
    });
    return cfg;
  };
  // Same inputs as cron.add for a `current` job: the creator's auth, its carried runtime.
  const captureFromCreator = (cfg: OpenClawConfig, creatorEntry: SessionEntry) =>
    captureCronInferenceBinding({
      cfg,
      agentId: "main",
      sessionEntry: creatorEntry,
      runtimeSessionEntry: resolveCarriedCronModelSelection(creatorEntry),
    });
  const runCopyingCreator = (cfg: OpenClawConfig, job: CronStoredJob) => {
    // The run's cron session carries the creator's model and runtime, as session.ts copies them.
    h.resolveCronSessionMock.mockResolvedValue(
      h.makeCronSession({
        sessionEntry: h.makeCronSessionEntry(resolveCarriedCronModelSelection(claudeCliCreator())),
      }),
    );
    return runWithConfig(cfg, job);
  };

  it("binds the account a claude-cli creator's job always paid with and records claude-cli", async () => {
    const cfg = await embeddedAnthropicConfig({
      type: "api_key",
      provider: "anthropic",
      key: "synthetic-anthropic-key",
    });
    const binding = await captureFromCreator(cfg, claudeCliCreator());
    // The account is the one capture bound before runtimes were recorded; only the runtime is new.
    expect(binding).toMatchObject({
      provider: "anthropic",
      profileId: claudeProfile,
      authRequirement: "api-key",
      runtime: "claude-cli",
    });
    h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));

    const result = await runCopyingCreator(cfg, makeAuthJob({ inferenceBinding: binding }));

    // claude-cli runs with the recorded key, as the job did before.
    expect(result.status, result.error).toBe("ok");
    expect(h.runCliAgentMock.mock.lastCall?.[0]).toMatchObject({
      provider: "claude-cli",
      authProfileId: claudeProfile,
    });
    expect(h.runCliAgentMock.mock.lastCall?.[0].nativeAuthOnly).toBeUndefined();
    expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it("resolves a binding recorded without a runtime exactly as before", async () => {
    const cfg = await embeddedAnthropicConfig({
      type: "api_key",
      provider: "anthropic",
      key: "synthetic-anthropic-key",
    });
    const { runtime: _runtime, ...legacy } = (await capture(cfg))!;
    h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));

    // The cron session's copied claude-cli override still selects the runtime.
    const result = await runCopyingCreator(cfg, makeAuthJob({ inferenceBinding: legacy }));

    expect(result.status, result.error).toBe("ok");
    expect(h.runCliAgentMock.mock.lastCall?.[0]).toMatchObject({
      provider: "claude-cli",
      authProfileId: claudeProfile,
    });
    expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it("records the forwarded account with its claude-cli runtime and runs on that runtime", async () => {
    const cfg = await embeddedAnthropicConfig(claudeToken());
    const binding = await captureFromCreator(cfg, claudeCliCreator());
    expect(binding).toMatchObject({
      provider: "anthropic",
      profileId: claudeProfile,
      runtime: "claude-cli",
    });
    h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));

    const result = await runCopyingCreator(cfg, makeAuthJob({ inferenceBinding: binding }));

    expect(result.status, result.error).toBe("ok");
    expect(h.runCliAgentMock.mock.lastCall?.[0]).toMatchObject({
      provider: "claude-cli",
      authProfileId: claudeProfile,
    });
    expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it("runs a bound job on its captured runtime, not the runtime its cron session copied", async () => {
    const cfg = await embeddedAnthropicConfig(claudeToken());
    const binding = await capture(cfg);
    expect(binding?.runtime).toBeTruthy();
    expect(binding?.runtime).not.toBe("claude-cli");
    h.runEmbeddedAgentMock.mockImplementation(async (request: AgentRequest) => {
      expect(request.authProfileBinding?.profileId).toBe(claudeProfile);
      request.userTurnTranscriptRecorder?.markBlocked();
      return { payloads: [{ text: "captured runtime" }], meta: { agentMeta: {} } };
    });

    const result = await runCopyingCreator(cfg, makeAuthJob({ inferenceBinding: binding }));

    expect(result.status, result.error).toBe("ok");
    expect(h.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(h.runCliAgentMock).not.toHaveBeenCalled();
  });

  it("refuses a bound job whose captured runtime the config no longer allows", async () => {
    const cfg = await embeddedAnthropicConfig(claudeToken());
    const binding = await captureFromCreator(cfg, claudeCliCreator());
    expect(binding?.runtime).toBe("claude-cli");
    // claude-cli stops being a CLI backend for this config after capture.
    h.isCliProviderMock.mockImplementation(() => false);
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => [],
      resolvePluginSetupCliBackend: () => undefined,
    });

    const result = await runCopyingCreator(cfg, makeAuthJob({ inferenceBinding: binding }));

    expect(result.status).toBe("error");
    expect(result.error).toContain(`account ${claudeProfile} on runtime claude-cli`);
    expect(result.error).toContain("recorded for runtime claude-cli");
    expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
    expect(h.runCliAgentMock).not.toHaveBeenCalled();
  });

  it.each([
    { name: "another model", provider: "anthropic", model: "claude-sonnet-4-6" },
    { name: "another provider", provider: "openai", model: "gpt-4.1" },
  ])(
    "keeps a current job on its captured model and runtime after its conversation switches to $name",
    async (next) => {
      const cfg = await embeddedAnthropicConfig(claudeToken());
      const binding = await captureFromCreator(cfg, claudeCliCreator());
      expect(binding?.runtime).toBe("claude-cli");
      // Model refs resolve as written, so a copied conversation model would be selected.
      h.resolveAllowedModelRefMock.mockImplementation(({ raw }: { raw: string }) => {
        const [provider = "", ...model] = raw.split("/");
        return { ref: { provider, model: model.join("/") } };
      });
      const parentKey = "agent:main:dashboard:creator";
      // After creation, the conversation moves to another model and runtime.
      const switched: SessionEntry = {
        sessionId: "creator-session",
        updatedAt: 1,
        modelOverride: next.model,
        providerOverride: next.provider,
        modelOverrideSource: "user",
        agentRuntimeOverride: "openclaw",
      };
      const { resolveCronSession } = await vi.importActual<
        typeof import("./isolated-agent/session.js")
      >("./isolated-agent/session.js");
      h.resolveCronSessionMock.mockImplementation(
        async (params: Parameters<typeof resolveCronSession>[0]) =>
          resolveCronSession({
            ...params,
            store: { [parentKey]: switched },
            lifecycleTimestamps: {},
          }),
      );
      h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));
      const job = makeAuthJob({
        sessionTarget: "current",
        sessionKey: parentKey,
        inferenceBinding: binding,
      });

      const result = await runWithConfig(cfg, job);

      // The run keeps the runtime, provider, model and account the job was created with.
      expect(result.status, result.error).toBe("ok");
      expect(h.runCliAgentMock.mock.lastCall?.[0]).toMatchObject({
        provider: "claude-cli",
        model: claudeModel,
        authProfileId: claudeProfile,
      });
      expect(h.runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(job.inferenceBinding).toBe(binding);
    },
  );

  it.each(["embedded", "cli"] as const)(
    "runs a %s job whose recorded account was removed on the account a chat turn selects",
    async (route) => {
      const cfg =
        route === "cli" ? await claudeCliConfig() : await embeddedAnthropicConfig(claudeToken());
      const binding = await capture(cfg);
      await removeAuthProfilesAcrossOwnerStores({
        profileIds: [claudeProfile],
        agentDir: state.agentDir(),
      });
      clearRuntimeAuthProfileStoreSnapshots();
      h.runEmbeddedAgentMock.mockResolvedValue({
        payloads: [{ text: "ok" }],
        meta: { agentMeta: {} },
      });
      h.runCliAgentMock.mockResolvedValue(cliReply(claudeModel));

      const result = await runWithConfig(cfg, makeAuthJob({ inferenceBinding: binding }));

      expect(result.status, result.error).toBe("ok");
      const run = route === "cli" ? h.runCliAgentMock : h.runEmbeddedAgentMock;
      expect(run.mock.calls[0]?.[0]).not.toHaveProperty("authProfileBinding");
    },
  );
});
