import { randomUUID } from "node:crypto";
import { resolveSessionFilePathCore, resolveSessionFilePathOptions } from "../config/sessions.js";
import {
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../plugins/provider-auth-authority.js";
import { resolveSessionPinnedHarnessId } from "../sessions/agent-harness-session-key.js";
import { isModelSelectionLocked } from "../sessions/model-overrides.js";
import {
  assertOperatorModelAllowed,
  prepareSystemAgentRunAdmission,
} from "./admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "./agent-scope.js";
import { isStoredCredentialCompatibleWithAuthProvider } from "./auth-profiles/order.js";
import { resolveSessionAuthSelection } from "./auth-profiles/session-override.js";
import { ensureAuthProfileStoreAsync } from "./auth-profiles/store-runtime.js";
import { CLI_FORK_HISTORY_REFUSAL } from "./cli-runner/history-boundary.js";
import { resolveCliBackendForDispatch } from "./embedded-agent-runner/cli-backend-dispatch-eligibility.js";
import { resolveRunEntryCliRuntime } from "./embedded-agent-runner/run-entry-runtime.js";
import { getActiveEmbeddedRunPrompt } from "./embedded-agent-runner/runs.js";
import { AgentHarnessPreflightError } from "./harness/errors.js";
import { resolveAgentHarnessOwnerPluginId } from "./harness/registry.js";
import { ensureSelectedAgentHarnessPlugin } from "./harness/runtime-plugin.js";
import type { AgentHarnessPreparedModelProvider } from "./harness/selection-decision.js";
import {
  selectAgentHarness,
  selectAgentHarnessForPreparedModelProviders,
} from "./harness/selection.js";
import {
  resolveAgentHarnessPreparedAuthSupport,
  resolveAgentHarnessPreparedRouteSupport,
} from "./harness/support.js";
import type {
  AgentHarness,
  AgentHarnessImplementation,
  AgentHarnessSideQuestionParamsV2,
} from "./harness/types.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "./model-selection-config.js";
import { preparedModelRuntimeConfigsMatch } from "./prepared-model-runtime.js";
import { unwrapSecretSentinelsForProviderEgress } from "./provider-secret-egress.js";
import { scopeAuthProfileStoreToPreparedPlan } from "./runtime-plan/resolve-auth.js";
import { resolveSandboxContext } from "./sandbox/context.js";
import { resolveSandboxRuntimeStatusAsync } from "./sandbox/runtime-status.js";
import { SessionForkContextLimitError } from "./session-fork-result.js";
import {
  forkSessionLatestTurn,
  resolveSessionForkExecutionWorkspace,
  SessionForkNoContextError,
} from "./session-fork-run.js";
import { resolveSessionModelRef } from "./session-model-ref.js";
import { prepareSessionPlacementSandbox } from "./session-placement-admission.js";
import { resolveSessionRuntimeOverrideForProvider } from "./session-runtime-compat.js";
import { createSideForkBlockDelivery } from "./session-side-fork-blocks.js";
import {
  prepareSideForkHarnessToolPolicies,
  prepareSideForkRuntimeAuth,
  recordSideForkUsage,
  resolveRuntimeModel,
  resolveSideForkPreparedRuntimeAuth,
  withSideForkPreparedRuntime,
  type SessionSideForkParams,
} from "./session-side-fork-runtime.js";
import { resolveAgentTimeoutMs } from "./timeout.js";
import type { NormalizedUsage } from "./usage.js";

export type { SessionSideForkParams } from "./session-side-fork-runtime.js";

type SessionSideForkResult = {
  text: string;
  usage?: NormalizedUsage;
  /** The answer streamed to the channel as blocks; do not send `text` again. */
  deliveredAsBlocks?: true;
  /** Blocks that were not sent; send only these. */
  undeliveredText?: string;
};

const SIDE_FORK_EMPTY_ANSWER = "The side question produced no answer. Try asking again.";

/** A side question this chat cannot answer; the /btw message tells the user what to do. */
export class SideQuestionUnavailableError extends Error {
  override name = "SideQuestionUnavailableError";
  constructor(
    readonly reason:
      | "no-context"
      | "context-limit"
      | "tool-policy"
      | "runtime-unsupported"
      | "empty-answer",
    message: string,
  ) {
    super(message);
  }
}

const SIDE_QUESTION_NO_TASK =
  "Do not continue, resume, or complete any unfinished task from the conversation.";

/** Appended to the refusal a side-question fork model reads when it calls a tool that changes state. */
const SIDE_QUESTION_TOOL_REFUSAL_NOTE = `This is a read-only side question. ${SIDE_QUESTION_NO_TASK}`;

function buildSideQuestionForkPrompt(question: string, inProgressPrompt?: string): string {
  const inProgress = inProgressPrompt?.trim();
  return [
    "Side question from the user about this conversation. Answer it directly and briefly.",
    `${SIDE_QUESTION_NO_TASK} Only read-only tools run here; tools that change files or state are refused.`,
    ...(inProgress
      ? [
          "",
          "The main agent is working on this request right now. Its steps so far are not visible to you. Reference only:",
          "<in_progress_request>",
          inProgress,
          "</in_progress_request>",
        ]
      : []),
    "",
    question.trim(),
  ].join("\n");
}

/**
 * Answers a question about a session as a fork of that session: the session's own model, history,
 * system prompt and tool definitions, with the question appended. The fork never writes to the
 * parent transcript. Harnesses that declare a native side-question hook run their own fork; every other
 * session runs the OpenClaw session fork.
 */
export async function runSessionSideFork(
  paramsInput: SessionSideForkParams,
): Promise<SessionSideForkResult> {
  let params = {
    ...paramsInput,
    sessionEntry: { ...paramsInput.sessionEntry },
    authorityRunId: paramsInput.authorityRunId ?? `side-fork-${randomUUID()}`,
  };
  if (params.sessionStore && params.sessionKey) {
    params.sessionStore[params.sessionKey] = params.sessionEntry;
  }
  const sessionId = params.sessionEntry.sessionId?.trim();
  if (!sessionId) {
    throw new Error("No active session context.");
  }
  const sessionFile = resolveSessionFilePathCore(
    sessionId,
    params.sessionEntry,
    resolveSessionFilePathOptions({ agentId: params.agentId, storePath: params.storePath }),
  );
  const timeoutMs = resolveAgentTimeoutMs({
    cfg: params.cfg,
    overrideSeconds: params.opts?.timeoutOverrideSeconds,
    overrideMs: params.opts?.timeoutOverrideMs,
  });
  const fork = async (
    auth?: { profileId?: string; source?: "auto" | "user" },
    cliBackend?: string,
  ): Promise<SessionSideForkResult> => {
    const { sessionKey, storePath } = params;
    if (!sessionKey || !storePath) {
      throw new Error("No active session transcript.");
    }
    const abortSignal = params.opts?.abortSignal ?? new AbortController().signal;
    const blocks = createSideForkBlockDelivery(params);
    const sideQuestion = typeof params.prompt !== "string";
    const prompt =
      typeof params.prompt === "string"
        ? params.prompt
        : buildSideQuestionForkPrompt(
            params.prompt.sideQuestion,
            getActiveEmbeddedRunPrompt(sessionKey),
          );
    const forked = await forkSessionLatestTurn({
      cfg: params.cfg,
      agentId: params.agentId,
      owner: params.owner,
      session: { key: sessionKey, storePath, sessionId, entry: params.sessionEntry },
      prompt,
      sideForkHistory: params.sideForkHistory ?? (sideQuestion ? "full" : undefined),
      toolRefusalNote: sideQuestion ? SIDE_QUESTION_TOOL_REFUSAL_NOTE : undefined,
      images: params.images,
      ...blocks.runInput,
      tools: params.tools,
      ...(params.forkModel === "latest-turn"
        ? {}
        : {
            currentModel: { provider: params.provider, model: params.model, auth, cliBackend },
          }),
      optionalTools: params.optionalTools,
      concurrentOwner: params.concurrentOwner,
      // Side chat answers about the selected session; its history tools read only that session.
      ...(params.readOnly ? { readOnly: true, sourceReadsOnly: true } : {}),
      requester: params.requester,
      operatorAuthority: params.operatorAuthority,
      runId: params.authorityRunId,
      timeoutMs,
      abortSignal,
      assertCurrent: () => {
        params.assertCurrent?.();
        abortSignal.throwIfAborted();
      },
      run: (work) => work(),
      onSettled: async (outcome, usage) => {
        if (!outcome.ok) {
          throw outcome.error;
        }
        const text = outcome.text?.trim();
        if (!text) {
          throw new SideQuestionUnavailableError("empty-answer", SIDE_FORK_EMPTY_ANSWER);
        }
        return {
          text,
          ...(usage ? { usage } : {}),
          ...(await blocks.settle()),
        };
      },
    }).catch((error: unknown) => {
      if (sideQuestion && error instanceof Error && error.message === CLI_FORK_HISTORY_REFUSAL) {
        throw new AgentHarnessPreflightError(error.message, {
          cause: error,
          userMessage:
            "Your current Claude account cannot use this chat's earlier messages. Start a new chat and share the messages you need. Learn more: https://docs.openclaw.ai/gateway/cli-backends#history-account-boundaries",
        });
      }
      if (sideQuestion && error instanceof SessionForkContextLimitError) {
        throw new SideQuestionUnavailableError(
          "context-limit",
          "This chat is too large for the side question. Run /compact in the source chat, then ask again.",
        );
      }
      throw error instanceof SessionForkNoContextError
        ? new SideQuestionUnavailableError(
            "no-context",
            "/btw can't answer yet: nothing in this chat is saved. Wait until your first message is saved, then ask again.",
          )
        : error;
    });
    if (forked.status !== "settled") {
      throw new SideQuestionUnavailableError(
        "tool-policy",
        "/btw can't answer in this chat: its tool policy does not allow a session fork. Ask your question in the chat without /btw.",
      );
    }
    await recordSideForkUsage(
      params,
      {
        model: { provider: params.provider, id: params.model },
        agentId: params.agentId,
        sessionId,
        diagnostics: false,
      },
      forked.value.usage,
    );
    return forked.value;
  };

  const requestedWorkspaceDir = resolveAgentWorkspaceDir(params.cfg, params.agentId);
  const runtimeInput = {
    config: params.cfg,
    agentId: params.agentId,
    agentDir: params.agentDir,
    workspaceDir: requestedWorkspaceDir,
    ...(params.allowGatewaySubagentBinding ? { allowGatewaySubagentBinding: true as const } : {}),
  };
  return await withSideForkPreparedRuntime(runtimeInput, async (preparedModelRuntime) => {
    const sessionAgentId = preparedModelRuntime.agentId ?? params.agentId;
    const workspaceDir =
      preparedModelRuntime.workspaceDir ??
      resolveAgentWorkspaceDir(preparedModelRuntime.config, sessionAgentId);
    const preparedModelRef = preparedModelRuntimeConfigsMatch(
      preparedModelRuntime.config,
      params.cfg,
    )
      ? { provider: params.provider, model: params.model }
      : resolveSessionModelRef(preparedModelRuntime.config, params.sessionEntry, sessionAgentId);
    if (!preparedModelRef) {
      throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
    }
    params = {
      ...params,
      cfg: preparedModelRuntime.config,
      agentDir: preparedModelRuntime.agentDir,
      provider: preparedModelRef.provider,
      model: preparedModelRef.model,
    };
    let authSelection =
      typeof params.prompt === "string"
        ? undefined
        : await resolveSessionAuthSelection({
            cfg: params.cfg,
            provider: params.provider,
            modelId: params.model,
            agentId: sessionAgentId,
            agentDir: params.agentDir,
            sessionEntry: params.sessionEntry,
            sessionKey: params.sessionKey,
            isNewSession: params.isNewSession,
          });
    if (authSelection && authSelection.profileId === params.sessionEntry.authProfileOverride) {
      const store = await ensureAuthProfileStoreAsync(params.agentDir, {
        allowKeychainPrompt: false,
        profileId: authSelection.profileId,
      });
      const profile =
        store.profiles[authSelection.profileId] ??
        params.cfg.auth?.profiles?.[authSelection.profileId];
      if (
        profile &&
        !isStoredCredentialCompatibleWithAuthProvider({
          cfg: params.cfg,
          provider: params.provider,
          credential: profile,
        })
      ) {
        authSelection = undefined;
      }
    }
    const sourceModel = params.explicitModel
      ? resolveSessionModelRef(params.cfg, params.sessionEntry, sessionAgentId)
      : undefined;
    const followsSourceModel =
      !params.explicitModel ||
      (sourceModel?.provider === params.provider && sourceModel.model === params.model);
    const cliRuntime = resolveRunEntryCliRuntime({
      config: params.cfg,
      provider: params.provider,
      model: params.model,
      agentId: sessionAgentId,
      authProfileId: authSelection?.profileId,
      sessionRuntimeOverride: followsSourceModel
        ? resolveSessionRuntimeOverrideForProvider({
            provider: params.provider,
            entry: params.sessionEntry,
            cfg: params.cfg,
          })
        : undefined,
      pinnedHarnessId: resolveSessionPinnedHarnessId(params.sessionEntry),
    });
    const cliBackend =
      typeof params.prompt !== "string" && cliRuntime.useCliExecution
        ? resolveCliBackendForDispatch({ provider: cliRuntime.cliExecutionProvider })
        : undefined;
    const undeclaredCliBackend = !cliBackend?.subscriptionAuthDispatch ? cliBackend?.id : undefined;
    if (undeclaredCliBackend) {
      throw new SideQuestionUnavailableError(
        "runtime-unsupported",
        `/btw can't answer in this chat: its model runs on the ${undeclaredCliBackend} CLI backend, which doesn't declare support for forking a chat. Ask your question in the chat without /btw, or switch this chat to a model whose runtime supports /btw.`,
      );
    }
    const preparedHarnesses = new Map<string, AgentHarnessImplementation>();
    const prepareHarness = async (
      provider: string,
      modelId: string,
      modelProvider?: AgentHarnessPreparedModelProvider,
    ): Promise<AgentHarnessImplementation> => {
      const agentHarnessId = isModelSelectionLocked(params.sessionEntry)
        ? params.sessionEntry.agentHarnessId
        : undefined;
      const agentHarnessRuntimeOverride = agentHarnessId
        ? undefined
        : resolveSessionRuntimeOverrideForProvider({
            provider,
            entry: params.sessionEntry,
            cfg: params.cfg,
          });
      const selectedHarnessId = agentHarnessId ?? agentHarnessRuntimeOverride ?? "configured";
      const key = [
        `${provider}/${modelId}/${selectedHarnessId}`,
        modelProvider?.api ?? "",
        modelProvider?.baseUrl ?? "",
        modelProvider?.requestTransportOverrides ?? "",
        modelProvider?.runtimePolicy?.compatibleIds.join(",") ?? "",
        modelProvider?.preparedAuth?.source ?? "",
        modelProvider?.preparedAuth?.mode ?? "",
        modelProvider?.preparedAuth?.requirement ?? "",
      ].join("\0");
      const cached = preparedHarnesses.get(key);
      if (cached) {
        return cached;
      }
      const selectionParams = {
        provider,
        modelId,
        config: params.cfg,
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
        ...(agentHarnessId ? { agentHarnessId } : {}),
        ...(agentHarnessRuntimeOverride ? { agentHarnessRuntimeOverride } : {}),
      };
      await ensureSelectedAgentHarnessPlugin({
        ...selectionParams,
        workspaceDir,
        pluginRegistry: preparedModelRuntime.pluginRegistry!,
      });
      const harness = modelProvider
        ? selectAgentHarnessForPreparedModelProviders({
            ...selectionParams,
            modelProviders: [modelProvider],
          })
        : selectAgentHarness(selectionParams);
      preparedHarnesses.set(key, harness);
      return harness;
    };
    const harness = await prepareHarness(params.provider, params.model);
    if (cliBackend?.subscriptionAuthDispatch && !harness.runSideQuestion) {
      return await fork(
        {
          profileId: authSelection?.profileId,
          source: authSelection?.source,
        },
        cliBackend.provider,
      );
    }
    const runHarnessSideFork = async (
      selectedHarness: AgentHarnessImplementation,
      runtime: Awaited<ReturnType<typeof resolveRuntimeModel>>,
      routeFinalized = false,
    ): Promise<SessionSideForkResult> => {
      const authPreparation =
        selectedHarness.id === harness.id
          ? undefined
          : await prepareSideForkRuntimeAuth({
              cfg: params.cfg,
              model: runtime.model,
              agentId: sessionAgentId,
              agentDir: params.agentDir,
              workspaceDir,
              authProfileId: runtime.authProfileId,
              authProfileIdSource: runtime.authProfileIdSource,
              harnessId: selectedHarness.id,
              harnessAuthBootstrap: selectedHarness.authBootstrap,
              inheritedAuthDir: preparedModelRuntime.inheritedAuthDir,
            });
      const runtimeAuthPreparation = authPreparation?.preparation ?? runtime.runtimeAuthPreparation;
      const selectedAuthProfileStore = authPreparation?.store ?? runtime.authProfileStore;
      const nativeAuth = runtime.nativeOwnership?.auth === "native";
      const firstAuthAttempt = runtimeAuthPreparation.attempts[0];
      const implicitHarnessAuthPlan =
        runtimeAuthPreparation.attempts.length === 1 &&
        firstAuthAttempt?.kind === "implicit" &&
        (nativeAuth ||
          (selectedHarness.authBootstrap === "harness" &&
            firstAuthAttempt.plan.harnessAuthProvider))
          ? firstAuthAttempt.plan
          : undefined;
      const resolvedAttempt = implicitHarnessAuthPlan
        ? { plan: implicitHarnessAuthPlan, model: runtime.model }
        : await resolveSideForkPreparedRuntimeAuth({
            abortSignal: params.opts?.abortSignal,
            preparation: runtimeAuthPreparation,
            model: runtime.model,
            provider: runtime.model.provider,
            modelId: runtime.model.id,
            preparedModelRuntime,
            authStorage: runtime.authStorage,
            modelRegistry: runtime.modelRegistry,
            authProfileStore: selectedAuthProfileStore,
          });
      const runtimeAuthPlan = resolvedAttempt.plan;
      const runtimeModel = attachProviderAuthAuthority(
        resolvedAttempt.model,
        getProviderAuthAuthority("auth" in resolvedAttempt ? resolvedAttempt.auth : undefined),
      );
      const finalizedHarness = nativeAuth
        ? selectedHarness
        : await prepareHarness(runtimeModel.provider, runtimeModel.id, {
            api: runtimeModel.api,
            baseUrl: runtimeModel.baseUrl,
            ...resolveAgentHarnessPreparedRouteSupport(runtimeAuthPlan),
            preparedAuth: resolveAgentHarnessPreparedAuthSupport({ plan: runtimeAuthPlan }),
          });
      if (finalizedHarness.id !== selectedHarness.id) {
        if (routeFinalized) {
          throw new Error("Agent harness selection changed after route materialization.");
        }
        return runHarnessSideFork(
          finalizedHarness,
          {
            ...runtime,
            model: runtimeModel,
            runtimeAuthPreparation,
            authProfileStore: selectedAuthProfileStore,
          },
          true,
        );
      }
      const forkAuth = {
        profileId: runtimeAuthPlan.forwardedAuthProfileId,
        source: runtimeAuthPlan.forwardedAuthProfileSource,
      };
      if (!selectedHarness.runSideQuestion) {
        return await fork(forkAuth);
      }
      const resolvedApiKey =
        runtimeAuthPlan.modelRoute?.authRequirement === "api-key" && "auth" in resolvedAttempt
          ? resolvedAttempt.auth.apiKey?.trim()
          : undefined;
      const sideRunId = params.authorityRunId;
      const sandboxSessionKey = params.sandboxSessionKey ?? params.sessionKey ?? sessionId;
      const executionWorkspaceDir = resolveSessionForkExecutionWorkspace({
        config: params.cfg,
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
        entry: sandboxSessionKey === params.sessionKey ? params.sessionEntry : undefined,
        workspaceDir,
      });
      using placement = await prepareSessionPlacementSandbox({
        agentId: sessionAgentId,
        config: params.cfg,
        sessionId,
        sessionKey: params.sessionKey,
        workspaceDir: executionWorkspaceDir,
      });
      placement.assertCurrent();
      const sandbox =
        placement.sandbox ??
        (await resolveSandboxContext({
          config: params.cfg,
          agentId:
            !params.sandboxSessionKey || params.sandboxSessionKey === params.sessionKey
              ? sessionAgentId
              : undefined,
          sessionKey: sandboxSessionKey,
          workspaceDir: executionWorkspaceDir,
          preparedRuntimeStatus: await resolveSandboxRuntimeStatusAsync({
            cfg: params.cfg,
            agentId: sessionAgentId,
            sessionKey: params.sessionKey ?? sessionId,
            classificationSessionKey: sandboxSessionKey,
          }),
        }));
      using sandboxLifetime = {
        [Symbol.dispose]: () => {
          if (!placement.sandbox) {
            sandbox?.[Symbol.dispose]?.();
          }
        },
      };
      void sandboxLifetime;
      const { toolsAllow, webSearchPolicy } = await prepareSideForkHarnessToolPolicies({
        ...params,
        agentId: sessionAgentId,
        sessionId,
        runtimeModel,
        nativeOwnership: runtime.nativeOwnership,
        sandbox,
      });
      const { createAgentHarnessHostCapabilities } = await import("./harness/host-capability.js");
      const preparedRunAdmission = prepareSystemAgentRunAdmission(
        params.cfg,
        sideRunId,
        sessionAgentId,
        "session.side-fork",
        params.assertCurrent,
        params.operatorAuthority,
      );
      try {
        const admittedRunContext = await preparedRunAdmission.admit("plugin-harness");
        const {
          model: _sideModel,
          authorityRunId: _authorityRunId,
          owner: _owner,
          prompt,
          tools: _tools,
          optionalTools: _optionalTools,
          forkModel: _forkModel,
          concurrentOwner: _concurrentOwner,
          requester: _requester,
          readOnly: _readOnly,
          explicitModel: _explicitModel,
          ...hostAttempt
        } = params;
        // Native tools cannot be narrowed to a limited policy, so such a chat gets a tool-free answer.
        const toolCalls =
          params.readOnly ||
          params.sessionEntry.privateSession ||
          toolsAllow?.length === 0 ||
          (params.tools.length === 0 && !params.optionalTools?.length)
            ? ("deny" as const)
            : undefined;
        const host = createAgentHarnessHostCapabilities({
          attempt: {
            ...hostAttempt,
            admittedRunContext,
            config: params.cfg,
            agentId: sessionAgentId,
            sessionId,
            sessionKey: params.sessionKey,
            sandbox,
            workspaceDir,
            runId: sideRunId,
            currentMessagingTarget: params.messageTo,
            currentThreadTs:
              params.messageThreadId === undefined ? undefined : String(params.messageThreadId),
          },
          pluginId: resolveAgentHarnessOwnerPluginId(selectedHarness),
          nativeModelPolicySupport: selectedHarness.nativeModelPolicySupport,
          toolCalls,
        });
        const assertSideQuestionCurrent = () => {
          host.capabilities.assertActive();
          placement.assertCurrent();
          params.assertCurrent?.();
          params.opts?.abortSignal?.throwIfAborted();
          assertOperatorModelAllowed(params.operatorAuthority, {
            provider: runtimeModel.provider,
            model: runtimeModel.id,
          });
          getProviderAuthAuthority(runtimeModel)?.();
        };
        let handledByFork = false;
        let forkResultPromise: Promise<SessionSideForkResult> | undefined;
        const sideParams = {
          ...hostAttempt,
          ...(typeof prompt === "string" ? {} : { question: prompt.sideQuestion }),
          ...(toolCalls ? { toolCalls } : {}),
          hostCapabilities: host.capabilities,
          sandbox,
          provider: runtimeModel.provider,
          model: runtimeModel.id,
          runtimeModel,
          prepareIsolatedSideQuestion: async () => {
            assertSideQuestionCurrent();
            const result = await (forkResultPromise ??= fork(forkAuth));
            assertSideQuestionCurrent();
            handledByFork = true;
            return { kind: "handled" as const, result };
          },
          preparedModelRuntime,
          expectedSessionRuntimeOwnership: runtime.nativeOwnership,
          preparedWebSearchPolicy: webSearchPolicy,
          preparedRuntimeAuth: {
            plan: runtimeAuthPlan,
            authProfileStore: scopeAuthProfileStoreToPreparedPlan(
              selectedAuthProfileStore,
              runtimeAuthPlan,
            ),
            authStorage: runtime.authStorage,
            modelRegistry: runtime.modelRegistry,
            ...(resolvedApiKey
              ? {
                  resolvedApiKey: unwrapSecretSentinelsForProviderEgress(
                    resolvedApiKey,
                    "side fork harness handoff",
                  ),
                }
              : {}),
          },
          sessionId,
          sessionFile,
          agentId: sessionAgentId,
          workspaceDir,
          ...(toolsAllow ? { toolsAllow } : {}),
          authProfileId:
            runtimeAuthPlan.modelRoute?.authRequirement === "api-key"
              ? undefined
              : runtimeAuthPlan.forwardedAuthProfileId,
          opts: { ...params.opts, runId: sideRunId },
          authProfileIdSource:
            runtimeAuthPlan.modelRoute?.authRequirement === "api-key"
              ? undefined
              : runtimeAuthPlan.forwardedAuthProfileSource,
        } satisfies AgentHarnessSideQuestionParamsV2;
        let result: Awaited<ReturnType<NonNullable<AgentHarness["runSideQuestion"]>>>;
        try {
          assertSideQuestionCurrent();
          result = await selectedHarness.runSideQuestion(sideParams);
        } finally {
          host.close();
        }
        if (!handledByFork) {
          await recordSideForkUsage(
            params,
            { model: runtimeModel, agentId: sessionAgentId, sessionId },
            result.usage,
          );
        }
        placement.assertCurrent();
        params.assertCurrent?.();
        params.opts?.abortSignal?.throwIfAborted();
        assertOperatorModelAllowed(params.operatorAuthority, {
          provider: runtimeModel.provider,
          model: runtimeModel.id,
        });
        const forkResult = handledByFork ? await forkResultPromise : undefined;
        if (forkResult) {
          return forkResult;
        }
        const text = result.text.trim();
        if (!text) {
          throw new SideQuestionUnavailableError("empty-answer", SIDE_FORK_EMPTY_ANSWER);
        }
        return { text, ...(result.usage ? { usage: result.usage } : {}) };
      } finally {
        preparedRunAdmission.close();
      }
    };
    const selection = await resolveRuntimeModel({
      ...params,
      abortSignal: params.opts?.abortSignal,
      agentId: sessionAgentId,
      harnessId: harness.id,
      harnessAuthBootstrap: harness.authBootstrap,
      preparedModelRuntime,
    });
    const nativeModel = selection.nativeOwnership?.modelRef;
    if (
      params.explicitModel &&
      nativeModel &&
      (nativeModel.provider !== params.provider || nativeModel.model !== params.model)
    ) {
      throw new SideQuestionUnavailableError(
        "runtime-unsupported",
        "This chat's runtime keeps its own model, so a side question can't switch models. Choose Default in the model picker.",
      );
    }
    if (harness.runSideQuestion) {
      return await runHarnessSideFork(harness, selection);
    }
    const runtimeHarness = await prepareHarness(selection.model.provider, selection.model.id);
    if (runtimeHarness.runSideQuestion) {
      return await runHarnessSideFork(runtimeHarness, selection);
    }
    return await fork({
      profileId: selection.authProfileId,
      source: selection.authProfileIdSource,
    });
  });
}
