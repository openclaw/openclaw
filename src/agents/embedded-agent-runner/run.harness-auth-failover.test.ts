import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createApiKeyCredential } from "../auth-profiles/credential-fixtures.test-support.js";
import { prepareSharedAuthStoreOwnershipForNative } from "../auth-profiles/path-resolve.native.js";
import type { AgentHarness } from "../harness/types.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedAcquireAgentRunPreparedModelRuntime,
  mockedBuildEmbeddedRunPayloads,
  mockedEnsureAuthProfileStore,
  mockedGetApiKeyForModel,
  mockedMarkAuthProfileFailure,
  mockedResolveAuthProfileOrder,
  mockedRunEmbeddedAttempt,
  createOverflowRunParams,
  resetSharedRunIntegrationHarnessMocks,
} from "./run.overflow-compaction.harness.js";
import { guardRunWorkspaceOwnership } from "./run.workspace-ownership.test-support.js";

let runHarness: Awaited<ReturnType<typeof loadRunOverflowCompactionHarness>>;
let runtimeConfig: typeof import("../../config/runtime-snapshot.js");
let replaceSessionEntry: typeof import("../../config/sessions/session-accessor.js").replaceSessionEntry;
beforeAll(async () => {
  runHarness = await loadRunOverflowCompactionHarness();
  runtimeConfig = await import("../../config/runtime-snapshot.js");
  ({ replaceSessionEntry } = await import("../../config/sessions/session-accessor.js"));
});

const failedProfile = "openai:failed";
const backupProfile = "openai:backup";

function permanentAuthFailure(): Error {
  return Object.assign(new Error("API key has been revoked"), {
    name: "ProviderAuthError",
    provider: "openai",
    profileId: failedProfile,
  });
}

function prepareAuthFailoverRun(
  nativeModelOwned = false,
  options: {
    nativeModelRef?: () => { provider: string; model: string } | undefined;
    rejectAuthoredRequests?: boolean;
  } = {},
) {
  const { registerPreparedAgentHarness, runEmbeddedAgent } = runHarness;
  registerPreparedAgentHarness({
    id: "codex",
    label: "Codex",
    authBootstrap: "harness",
    supports: ({ provider, modelProvider }) => {
      if (
        options.rejectAuthoredRequests &&
        modelProvider?.requestTransportOverrides === "present"
      ) {
        return {
          supported: false,
          reason: "native transport cannot reproduce authored requests",
          fallbackRuntime: "openclaw",
        };
      }
      return provider === "openai" ? { supported: true, priority: 100 } : { supported: false };
    },
    ...(nativeModelOwned
      ? {
          resolveSessionRuntimeOwnership: ({
            assertCurrent,
          }: Parameters<NonNullable<AgentHarness["resolveSessionRuntimeOwnership"]>>[0]) => {
            assertCurrent();
            const modelRef = options.nativeModelRef?.();
            return { model: "native", auth: "host", ...(modelRef ? { modelRef } : {}) } as const;
          },
        }
      : {}),
    runAttempt: async (params) => await mockedRunEmbeddedAttempt(params),
  });
  mockedEnsureAuthProfileStore.mockReturnValue({
    version: 1,
    profiles: {
      [failedProfile]: createApiKeyCredential("openai", "failed-api-key"),
      [backupProfile]: createApiKeyCredential("openai", "backup-api-key"),
    },
    order: { openai: [failedProfile, backupProfile] },
  });
  mockedResolveAuthProfileOrder.mockReturnValue([failedProfile, backupProfile]);
  mockedGetApiKeyForModel.mockImplementation(async (params = {}) => {
    const { profileId } = params;
    return {
      apiKey: profileId === backupProfile ? "backup-api-key" : "failed-api-key",
      profileId: profileId ?? failedProfile,
      source: "test",
      mode: "api-key",
    };
  });
  return (params: Parameters<typeof runEmbeddedAgent>[0]) => {
    runtimeConfig.setRuntimeConfigSnapshot(params.config ?? {});
    return runEmbeddedAgent(params);
  };
}

describe("native harness auth failover", () => {
  let state: OpenClawTestState;
  let guard: Awaited<ReturnType<typeof guardRunWorkspaceOwnership>>;
  beforeEach(async () => {
    resetSharedRunIntegrationHarnessMocks();
    const { createOpenClawTestState } = await import("../../test-utils/openclaw-test-state.js");
    state = await createOpenClawTestState({ label: "harness-auth-failover" });
    prepareSharedAuthStoreOwnershipForNative(state.env);
    guard = await guardRunWorkspaceOwnership(state);
    mockedBuildEmbeddedRunPayloads.mockReturnValue([{ text: "OK" }]);
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult({ assistantTexts: ["OK"] }));
  });
  afterEach(async () => {
    try {
      guard?.verifyAndRestore();
    } finally {
      await state?.cleanup();
    }
  });
  function createCodexAuthRunParams(): Parameters<typeof runHarness.runEmbeddedAgent>[0] {
    return {
      ...createOverflowRunParams(state),
      provider: "openai",
      model: "gpt-5.6-sol",
      agentHarnessId: "codex",
      authProfileId: failedProfile,
      authProfileIdSource: "auto",
    };
  }

  async function createNativeHostRunParams() {
    const params = {
      ...createOverflowRunParams(state),
      provider: "openai",
      model: "gpt-5.6-sol",
      agentHarnessId: "codex",
      agentHarnessRuntimeOverride: "codex",
      modelSelectionLocked: true,
      authProfileId: failedProfile,
      authProfileIdSource: "auto" as const,
    };
    runtimeConfig.setRuntimeConfigSnapshot({});
    await replaceSessionEntry(
      { agentId: "main", sessionKey: params.sessionKey },
      {
        sessionId: params.sessionId,
        updatedAt: 1,
        agentHarnessId: "codex",
        modelSelectionLocked: true,
      },
    );
    return params;
  }

  it.each(["auto", "user"] as const)(
    "plans divergent native host-auth model selection while retaining %s profile strictness",
    async (authProfileIdSource) => {
      const modelRef = { provider: "openai", model: "gpt-5.6-luna" };
      const runEmbeddedAgent = prepareAuthFailoverRun(true, { nativeModelRef: () => modelRef });
      const params = await createNativeHostRunParams();
      const failure = permanentAuthFailure();
      mockedRunEmbeddedAttempt
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(makeAttemptResult({ assistantTexts: ["OK"] }));
      const run = runEmbeddedAgent({
        ...params,
        provider: "anthropic",
        model: "outer-model",
        authProfileIdSource,
      });
      if (authProfileIdSource === "user") {
        await expect(run).rejects.toBe(failure);
      } else {
        await expect(run).resolves.toMatchObject({ payloads: [{ text: "OK" }] });
        expect(mockedMarkAuthProfileFailure).toHaveBeenCalledWith(
          expect.objectContaining({ profileId: failedProfile, reason: "auth_permanent" }),
        );
      }
      expect(mockedAcquireAgentRunPreparedModelRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          agentDir: state.agentDir(),
          inheritedAuthDir: state.agentDir(),
          workspaceDir: state.workspaceDir,
        }),
        expect.objectContaining({ retainIdleRunOwner: true }),
      );
      const attempts = mockedRunEmbeddedAttempt.mock.calls.map(([attempt]) => attempt);
      expect(attempts.map((attempt) => attempt.authProfileId)).toEqual(
        authProfileIdSource === "user" ? [failedProfile] : [failedProfile, backupProfile],
      );
      for (const attempt of attempts) {
        expect(attempt).toMatchObject({
          provider: modelRef.provider,
          modelId: modelRef.model,
          expectedSessionRuntimeOwnership: { model: "native", auth: "host", modelRef },
        });
      }
      expect(mockedGetApiKeyForModel.mock.calls[0]?.[0]?.model).toMatchObject({
        provider: modelRef.provider,
        id: modelRef.model,
      });
    },
  );

  it.each(["outer-model", "actual-model"] as const)(
    "enforces native host-auth request controls from %s without changing runtime ownership",
    async (source) => {
      const modelRef = { provider: "openai", model: "gpt-5.6-luna" };
      const runEmbeddedAgent = prepareAuthFailoverRun(true, {
        nativeModelRef: () => modelRef,
        rejectAuthoredRequests: true,
      });
      const params = await createNativeHostRunParams();
      const configuredModel =
        source === "outer-model" ? "openai/gpt-5.6-sol" : "openai/gpt-5.6-luna";
      const runParams = {
        ...params,
        config: {
          agents: {
            defaults: {
              models: { [configuredModel]: { params: { store: false } } },
            },
          },
        },
      };
      if (source === "outer-model") {
        await expect(runEmbeddedAgent(runParams)).resolves.toMatchObject({
          payloads: [{ text: "OK" }],
        });
        expect(mockedRunEmbeddedAttempt.mock.calls[0]?.[0]).toMatchObject({
          provider: "openai",
          modelId: "gpt-5.6-luna",
        });
      } else {
        await expect(runEmbeddedAgent(runParams)).rejects.toMatchObject({
          name: "AgentHarnessPreflightError",
        });
        expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
      }
    },
  );

  it("rejects native host-auth ownership without a model tuple instead of borrowing the outer model", async () => {
    const runEmbeddedAgent = prepareAuthFailoverRun(true, { nativeModelRef: () => undefined });
    const params = await createNativeHostRunParams();
    mockedRunEmbeddedAttempt.mockResolvedValue(
      makeAttemptResult({ assistantTexts: ["must not infer"] }),
    );
    await expect(runEmbeddedAgent(params)).rejects.toMatchObject({
      name: "AgentHarnessPreflightError",
    });
    expect(mockedGetApiKeyForModel).not.toHaveBeenCalled();
    expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
  });

  it.each(["model", "provider"] as const)(
    "rejects a native host-auth %s change after host credential preparation",
    async (field) => {
      let modelRef = { provider: "openai", model: "gpt-5.6-luna" };
      const runEmbeddedAgent = prepareAuthFailoverRun(true, { nativeModelRef: () => modelRef });
      const params = await createNativeHostRunParams();
      mockedGetApiKeyForModel.mockImplementation(async (authParams = {}) => {
        const { profileId } = authParams;
        modelRef = {
          ...modelRef,
          [field]: field === "model" ? "gpt-5.6-sol" : "different-native-provider",
        };
        return {
          apiKey: "prepared-key",
          profileId: profileId ?? failedProfile,
          source: "test",
          mode: "api-key",
        };
      });
      mockedRunEmbeddedAttempt.mockResolvedValue(
        makeAttemptResult({ assistantTexts: ["must not infer"] }),
      );
      await expect(runEmbeddedAgent(params)).rejects.toMatchObject({
        name: "AgentHarnessPreflightError",
      });
      expect(mockedGetApiKeyForModel).toHaveBeenCalled();
      expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
      expect(mockedMarkAuthProfileFailure).not.toHaveBeenCalled();
    },
  );

  it("ignores a plugin result's retry window and recovers from an overload", async () => {
    const runEmbeddedAgent = prepareAuthFailoverRun();
    mockedResolveAuthProfileOrder.mockReturnValue([failedProfile]);
    const onAgentEvent = vi.fn();
    const overload = {
      ...makeAttemptResult({
        terminal: { kind: "failed", source: "prompt", error: new Error("503 Service Unavailable") },
        assistantTexts: [],
      }),
      providerRetryMaxWindowMs: 1,
    };
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(overload);
    await expect(
      runEmbeddedAgent({ ...createCodexAuthRunParams(), onAgentEvent }),
    ).resolves.toMatchObject({
      payloads: [{ text: "OK" }],
    });
    expect(mockedRunEmbeddedAttempt.mock.calls.map(([attempt]) => attempt.authProfileId)).toEqual([
      failedProfile,
      failedProfile,
    ]);
    expect(onAgentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: "run_status",
        data: expect.objectContaining({ phase: "retrying" }),
      }),
    );
    expect(mockedMarkAuthProfileFailure).not.toHaveBeenCalled();
  });

  it("does not rotate or mark profiles for a preflight harness failure", async () => {
    const runEmbeddedAgent = prepareAuthFailoverRun();
    const { AgentHarnessPreflightError } = await import("../harness/errors.js");
    const failure = new AgentHarnessPreflightError("handoff refused; reconnect before continuing", {
      cause: permanentAuthFailure(),
    });
    mockedRunEmbeddedAttempt.mockRejectedValueOnce(failure);
    await expect(
      runEmbeddedAgent({
        ...createOverflowRunParams(state),
        provider: "openai",
        model: "gpt-5.6-luna",
        runId: "run-native-harness-non-auth-failure",
      }),
    ).rejects.toBe(failure);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
    expect(mockedMarkAuthProfileFailure).not.toHaveBeenCalled();
  });

  it.each(["thrown", "returned"])(
    "does not rotate or mark profiles for a %s local context timeout",
    async (surface) => {
      const runEmbeddedAgent = prepareAuthFailoverRun();
      const { WorkerTaskError } = await import("@openclaw/worker-runtime");
      const { ContextPreparationTimeoutError } =
        await import("../failover/local-preparation-error.js");
      const failure = new ContextPreparationTimeoutError(
        new WorkerTaskError("worker task timed out", "timeout"),
      );
      if (surface === "thrown") {
        mockedRunEmbeddedAttempt.mockRejectedValueOnce(failure);
      } else {
        mockedRunEmbeddedAttempt.mockResolvedValueOnce(
          makeAttemptResult({ promptError: failure, promptErrorSource: "precheck" }),
        );
      }
      await expect(runEmbeddedAgent(createCodexAuthRunParams())).rejects.toBe(failure);
      expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
      expect(mockedMarkAuthProfileFailure).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "CODEX_NODE_EXEC_APPROVAL_EXPIRED",
      "Codex node execution approval expired before a decision. Retry the action and approve the new request.",
    ],
  ])("preserves %s without rotating or failing healthy profiles", async (code, message) => {
    const runEmbeddedAgent = prepareAuthFailoverRun();
    const { GatewayClientRequestError } =
      await import("../../../packages/gateway-client/src/request-error.js");
    const { resolveModelFallbackError } = await import("../failover-error.js");
    const { buildExternalRunFailureReply } =
      await import("../../auto-reply/reply/agent-runner-failure-reply.js");
    const failure = new GatewayClientRequestError({
      code: "INVALID_REQUEST",
      message,
      details: { code },
    });
    mockedRunEmbeddedAttempt.mockRejectedValueOnce(failure);

    await expect(runEmbeddedAgent(createCodexAuthRunParams())).rejects.toBe(failure);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
    expect(mockedMarkAuthProfileFailure).not.toHaveBeenCalled();
    expect(resolveModelFallbackError(failure)).toEqual({ kind: "coordination", error: failure });
    expect(
      buildExternalRunFailureReply({ error: failure, message: `${message} | INVALID_REQUEST` }),
    ).toEqual({
      text: `⚠️ ${message}`,
      isGenericRunnerFailure: false,
    });
  });

  it("keeps AgentHarnessModelRequestPolicyError out of profile cooldown, rotation, and model fallback while allowing a sibling run", async () => {
    const runEmbeddedAgent = prepareAuthFailoverRun();
    const { AgentHarnessModelRequestPolicyError, MODEL_REQUEST_POLICY_DENIED_TEXT } =
      await import("../harness/errors.js");
    const { resolveModelFallbackError } = await import("../failover-error.js");
    const { buildExternalRunFailureReply } =
      await import("../../auto-reply/reply/agent-runner-failure-reply.js");
    const denial = new AgentHarnessModelRequestPolicyError();
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(
        makeAttemptResult({ promptError: denial, promptErrorSource: "prompt" }),
      )
      .mockResolvedValueOnce(makeAttemptResult());

    await expect(runEmbeddedAgent(createCodexAuthRunParams())).rejects.toBe(denial);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
    expect(mockedMarkAuthProfileFailure).not.toHaveBeenCalled();
    expect(resolveModelFallbackError(denial)).toEqual({ kind: "terminal", error: denial });
    expect(buildExternalRunFailureReply({ error: denial, message: denial.message }).text).toBe(
      MODEL_REQUEST_POLICY_DENIED_TEXT,
    );

    // A subsequent authorized sibling run reuses the same healthy profile and succeeds.
    const sibling = await runEmbeddedAgent(createCodexAuthRunParams());
    expect(sibling.meta.error).toBeUndefined();
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(mockedMarkAuthProfileFailure).not.toHaveBeenCalled();
  });

  it.each(["401 Unauthorized", "403 Forbidden"])(
    "still records genuine harness auth failure and shows sign-in guidance: %s",
    async (message) => {
      const runEmbeddedAgent = prepareAuthFailoverRun();
      mockedResolveAuthProfileOrder.mockReturnValue([failedProfile]);
      const { buildExternalRunFailureReply } =
        await import("../../auto-reply/reply/agent-runner-failure-reply.js");
      const failure = new Error(message);
      mockedRunEmbeddedAttempt.mockRejectedValueOnce(failure);

      await expect(runEmbeddedAgent(createCodexAuthRunParams())).rejects.toBe(failure);
      expect(mockedMarkAuthProfileFailure).toHaveBeenCalledWith(
        expect.objectContaining({ profileId: failedProfile, reason: "auth" }),
      );
      expect(buildExternalRunFailureReply({ error: failure, message }).text).toBe(
        "⚠️ Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
      );
    },
  );
});
