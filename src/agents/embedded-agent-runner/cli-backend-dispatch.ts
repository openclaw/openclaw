import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isKnownCliHistoryBoundary,
  forkCliHistoryBoundary,
} from "../../config/sessions/cli-history-boundary.js";
import {
  getCliSessionBinding,
  resolveCliTranscriptEndCheckpoint,
} from "../../config/sessions/cli-session-binding.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { onAgentEventForRun } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { exactToolGrant, toolGrantNames, isExactToolGrant } from "../../shared/tool-grant.js";
import { resolvePreparedRunAdmission } from "../admitted-run-context.js";
import { resolveAgentRunCwd } from "../agent-scope.js";
import { CLI_AUTH_EPOCH_VERSION, resolveCliAuthEpoch } from "../cli-auth-epoch.js";
import {
  cliBackendSupportsSessionFork,
  resolveCliRuntimeCanonicalProvider,
} from "../cli-backends.js";
import { isNativeCliLoginAttestationEnabled } from "../cli-credentials.js";
import { resolveCliSessionAuthMismatch } from "../cli-session.js";
import { claudeCliSessionTranscriptHasContent } from "../command/attempt-execution.helpers.js";
import { findModelInCatalog } from "../model-catalog-lookup.js";
import { resolveThinkingSelection } from "../model-thinking-default.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { createRuntimeToolMatcher } from "../tool-policy-match.js";
import { normalizeToolPolicyName } from "../tool-policy.js";
import { isToolResultError } from "../tool-result-error.js";
import { resolveEmbeddedCliBackendDispatchEligibilityAsync } from "./cli-backend-dispatch-eligibility.js";
import { createCliDispatchTranscriptRecorder } from "./cli-backend-dispatch-transcript.js";
import type { RunEmbeddedAgentInternalParams } from "./run/internal-params.js";
import type { EmbeddedAgentRunResult } from "./types.js";

const log = createSubsystemLogger("agents/embedded-cli-dispatch");

async function resolveForkThinkLevel(params: CliBackendDispatchParams, agentRuntime: string) {
  const ref = params.sessionForkRequest?.modelRef;
  if (!ref) {
    return params.thinkLevel;
  }
  const turn = { ...ref, agentId: params.agentId, agentRuntime };
  const cfg = params.config ?? {};
  const { loadProviderScopedThinkingCatalog } = await import("../model-catalog.runtime.js");
  const catalog = await loadProviderScopedThinkingCatalog({ ...turn, config: cfg });
  const listed = findModelInCatalog(catalog, ref.provider, ref.model);
  return resolveThinkingSelection({
    ...turn,
    cfg,
    level: params.thinkLevel,
    catalog: listed && catalog,
  }).level;
}

type CliBackendDispatchParams = RunEmbeddedAgentInternalParams & {
  sessionTarget: SessionTranscriptRuntimeTarget;
};

export async function runEmbeddedAgentViaCliBackendIfEligible(
  params: CliBackendDispatchParams,
): Promise<EmbeddedAgentRunResult | undefined> {
  if (params.cliBackendDispatch !== "subscription-auth") {
    return undefined;
  }
  if (params.sourceReplyDeliveryMode === "message_tool_only") {
    return undefined;
  }
  const sessionFile =
    params.sessionFile?.trim() ||
    (params.sessionManager ? `in-memory:${params.sessionManager.getSessionId()}` : undefined);
  if (!sessionFile) {
    return undefined;
  }
  if (
    params.disableTools ||
    params.modelRun ||
    params.runtimePluginToolGrant?.toolNames.length ||
    params.streamParams?.maxTokens !== undefined
  ) {
    return undefined;
  }
  const cap = params.toolsAllow;
  const exact = isExactToolGrant(cap);
  const runNames = toolGrantNames(cap);
  const matches = exact
    ? createRuntimeToolMatcher(cap)
    : (name: string) => !runNames || runNames.includes(name);
  const allowed = params.toolExecutionAllow?.filter(matches) ?? runNames;
  if (!allowed) {
    return undefined;
  }
  const names = exact
    ? allowed.map((name) => name.trim().toLowerCase())
    : allowed.map(normalizeToolPolicyName);
  if (names.some((name) => !name || name.includes("*"))) {
    return undefined;
  }
  const toolsAllow = [...new Set(names)];
  const eligibility = params.selectedCliBackend
    ? { provider: params.selectedCliBackend }
    : await resolveEmbeddedCliBackendDispatchEligibilityAsync(params);
  if (!eligibility) {
    return undefined;
  }
  const { runCliAgent } = await import("../cli-runner.runtime.js");
  const { cliBackendAcceptsAuthProfileForwarding, resolveCliExecutionAuthProfileId } =
    await import("../cli-execution-auth.js");
  const thinkLevel = await resolveForkThinkLevel(params, eligibility.provider);
  const { config, agentDir } = params;
  const { storePath, expectedLifecycleRevision, expectedWriterRunId } = params.sessionTarget;
  const policySessionKey =
    params.sandboxSessionKey && params.sandboxSessionKey !== params.sessionKey
      ? params.sandboxSessionKey
      : undefined;
  const policySessionEntry = policySessionKey
    ? await readSessionEntryReadOnlyInWorker({
        agentId: params.agentId,
        sessionKey: policySessionKey,
        storePath,
      })
    : undefined;
  const sourceBinding =
    params.toolExecutionAllow &&
    params.sessionManager &&
    cliBackendSupportsSessionFork(eligibility.provider, config)
      ? getCliSessionBinding(policySessionEntry, eligibility.provider)
      : undefined;
  const resumeAt =
    sourceBinding &&
    resolveCliTranscriptEndCheckpoint(params.sessionManager!.getBranch(), sourceBinding);
  const sourceCwd =
    policySessionEntry?.spawnedCwd?.trim() ||
    (config && params.agentId ? resolveAgentRunCwd(config, params.agentId) : undefined);
  let nativeFork =
    sourceBinding &&
    resumeAt &&
    (await claudeCliSessionTranscriptHasContent({
      sessionId: sourceBinding.sessionId,
      workspaceDir: sourceCwd ?? params.workspaceDir,
    }))
      ? { binding: sourceBinding, resumeAt }
      : undefined;
  const authProfileId =
    config &&
    agentDir &&
    cliBackendAcceptsAuthProfileForwarding({
      provider: eligibility.provider,
      config,
      agentId: params.agentId,
    })
      ? await resolveCliExecutionAuthProfileId({
          cliExecutionProvider: eligibility.provider,
          authProfileProvider: params.provider ?? eligibility.provider,
          config,
          agentDir,
          selected: {
            authProfileId: params.authProfileId,
            ...(params.selectedCliBackend
              ? { authProfileIdSource: params.authProfileIdSource }
              : {}),
          },
          ...(params.selectedCliBackend
            ? { sessionBinding: sourceBinding }
            : nativeFork
              ? { sessionBinding: nativeFork.binding }
              : {}),
        })
      : params.authProfileId;
  const nativeHistoryOwner = policySessionEntry
    ? forkCliHistoryBoundary(policySessionEntry, policySessionEntry.sessionId)
    : undefined;
  if (
    params.selectedCliBackend &&
    nativeFork &&
    (resolveCliSessionAuthMismatch({
      binding: nativeFork.binding,
      authProfileId,
      authEpoch: await resolveCliAuthEpoch({
        provider: eligibility.provider,
        agentDir,
        authProfileId,
      }),
      authEpochVersion: CLI_AUTH_EPOCH_VERSION,
    }) ||
      (!authProfileId &&
        isNativeCliLoginAttestationEnabled(eligibility.provider, config) &&
        !isKnownCliHistoryBoundary(nativeHistoryOwner)))
  ) {
    nativeFork = undefined;
  }
  const admittedRunContext = await resolvePreparedRunAdmission({
    runId: params.runId,
    runtimeKind: "embedded",
    admittedRunContext: params.admittedRunContext,
    preparedRunAdmission: params.preparedRunAdmission,
  });
  const toolSurface = nativeFork
    ? {
        controlOperation: "fork" as const,
        cliSessionId: nativeFork.binding.sessionId,
        cliSessionBinding: nativeFork.binding,
        forkCliSessionOnResume: true,
        cliSessionResumeAt: nativeFork.resumeAt,
        toolExecutionAllow: toolsAllow,
        ...(exact && { toolsAllow: exactToolGrant(toolsAllow) }),
        cwd: sourceCwd,
      }
    : {
        ...(exact
          ? { toolsAllow: exactToolGrant(toolsAllow) }
          : { cliToolAvailability: { native: [], openClaw: toolsAllow } }),
        requireExplicitMessageTarget: true,
      };
  const onAgentToolResult = params.onAgentToolResult;
  const transcript =
    params.sessionManager || params.sessionPersistence === "detached"
      ? undefined
      : createCliDispatchTranscriptRecorder({
          ...params,
          storePath,
          sessionFile,
          provider: eligibility.provider,
          cwd: params.cwd ?? params.workspaceDir,
          expectedLifecycleRevision,
          expectedWriterRunId,
        });
  const unsubscribe = onAgentEventForRun(params.runId, (evt) => {
    if (evt.stream === "assistant" && typeof evt.data.text === "string") {
      transcript?.noteAssistantText(evt.data.text);
      return;
    }
    if (evt.stream !== "tool") {
      return;
    }
    const phase = evt.data.phase;
    if (phase !== "start" && phase !== "result") {
      return;
    }
    const rawName = typeof evt.data.name === "string" ? evt.data.name : "";
    if (!rawName) {
      return;
    }
    const toolName = normalizeToolPolicyName(stripOpenClawMcpToolPrefix(rawName));
    const toolCallId = typeof evt.data.toolCallId === "string" ? evt.data.toolCallId : undefined;
    if (phase === "start") {
      transcript?.noteToolEvent({
        phase,
        toolName,
        toolCallId,
        args: isRecord(evt.data.args) ? evt.data.args : undefined,
      });
      return;
    }
    const isError = evt.data.isError === true || isToolResultError(evt.data.result);
    const { resultContentSource } = evt.data;
    transcript?.noteToolEvent({
      phase,
      toolName,
      toolCallId,
      result: evt.data.result,
      isError,
      ...(resultContentSource === "network" || resultContentSource === "untrusted-memory"
        ? { resultContentSource }
        : {}),
    });
    onAgentToolResult?.({
      toolName,
      result: evt.data.result,
      isError,
    });
  });
  const flushOnAbort = () => transcript?.flushAssistantSnapshot();
  params.abortSignal?.addEventListener("abort", flushOnAbort, { once: true });
  log.info(
    `dispatching embedded run through CLI backend: runId=${params.runId} provider=${eligibility.provider} model=${params.model ?? ""} nativeFork=${nativeFork !== undefined}`,
  );
  let finalAssistantText: string | undefined;
  try {
    await params.onExecutionStarted?.(
      params.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: params.lifecycleGeneration }
        : undefined,
    );
    const result = await runCliAgent({
      admittedRunContext,
      sessionManager: params.sessionManager,
      sessionReadScopeKey: params.sessionReadScopeKey,
      cliForkHistorySource: params.sessionForkRequest?.cliHistorySource,
      disableTrajectory: params.disableTrajectory,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionTarget: params.sessionTarget,
      expectedLifecycleRevision,
      expectedWriterRunId,
      chatType: params.chatType,
      agentId: params.agentId,
      storePath,
      trigger: params.trigger,
      sessionFile,
      workspaceDir: params.workspaceDir,
      agentDir: params.agentDir,
      config: params.config,
      prompt: params.prompt,
      imagePrompt: params.prompt,
      images: params.images,
      imageOrder: params.imageOrder,
      media: params.media,
      provider: eligibility.provider,
      model: params.model,
      ...(Object.hasOwn(params, "preparedModelProfile")
        ? { preparedModelProfile: params.preparedModelProfile }
        : {}),
      ...(params.requestedRouteResolution === "resolved" && params.provider && params.model
        ? {
            requesterModel: {
              provider:
                resolveCliRuntimeCanonicalProvider({ runtime: params.provider, config }) ??
                params.provider,
              model: params.model,
            },
          }
        : {}),
      authProfileId,
      modelHasVision: params.modelHasVision,
      contextWindow: params.contextWindow,
      thinkLevel,
      fastMode: params.fastMode,
      fastModeStartedAtMs: params.fastModeStartedAtMs,
      fastModeAutoOnSeconds: params.fastModeAutoOnSeconds,
      timeoutMs: params.timeoutMs,
      runTimeoutOverrideMs: params.runTimeoutOverrideMs ?? params.timeoutMs,
      runId: params.runId,
      lifecycleGeneration: params.lifecycleGeneration,
      lane: params.lane,
      extraSystemPrompt: params.extraSystemPrompt,
      messageChannel: params.messageChannel,
      messageProvider: params.messageProvider,
      ...(policySessionKey ? { runtimePolicySessionKey: policySessionKey } : {}),
      ...(policySessionEntry ? { sessionEntry: policySessionEntry } : {}),
      agentAccountId: params.agentAccountId,
      groupId: params.groupId,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
      spawnedBy: params.spawnedBy,
      toolPolicyCeilingOrigin: params.toolPolicyCeilingOrigin,
      senderId: params.senderId,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
      senderIsOwner: params.senderIsOwner,
      inputProvenance: params.inputProvenance,
      bootstrapContextMode: params.bootstrapContextMode,
      bootstrapContextRunKind: params.bootstrapContextRunKind,
      abortSignal: params.abortSignal,
      onBlockReply: params.onBlockReply,
      onPartialReply: params.onPartialReply,
      onExecutionPhase: params.onExecutionPhase,
      onToolResultTaint: transcript?.noteToolResultTaint,
      ...toolSurface,
      disableCliLiveSession: true,
      cleanupCliLiveSessionOnRunEnd: true,
      runtimeFactsInTurn: true,
      cleanupBundleMcpOnRunEnd: params.cleanupBundleMcpOnRunEnd,
    });
    finalAssistantText = result.payloads?.find(
      (payload) => payload.isReasoning !== true && typeof payload.text === "string",
    )?.text;
    const agentMeta = result.meta.agentMeta;
    if (!agentMeta?.cliSessionBinding && agentMeta?.clearCliSessionBinding !== true) {
      return result;
    }
    return {
      ...result,
      meta: {
        ...result.meta,
        agentMeta: {
          ...agentMeta,
          cliSessionBinding: undefined,
          clearCliSessionBinding: undefined,
        },
      },
    };
  } finally {
    params.abortSignal?.removeEventListener("abort", flushOnAbort);
    unsubscribe();
    await transcript?.finalize(finalAssistantText);
  }
}
