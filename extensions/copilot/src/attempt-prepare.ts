import fsp from "node:fs/promises";
import type { SandboxContext } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  buildAgentHookContextChannelFields,
  buildEmbeddedForegroundPromptContext,
  isHostScopedAgentToolActive,
  resolveAgentDir,
  resolveSandboxContext,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveSessionAgentIdsStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import { readNonEmptyString, readResolvedAttemptPath, resolveModelRef } from "./attempt-config.js";
import type {
  AttemptParamsLike,
  CopilotAttemptDeps,
  CopilotAttemptParams,
} from "./attempt-types.js";
import { assertCopilotAttemptHostCapabilities } from "./attempt-types.js";
import { resolveCopilotReasoningEffort } from "./model-selection.js";

function prepareOrdinaryAttempt(input: AttemptParamsLike) {
  assertCopilotAttemptHostCapabilities(input);
  const reasoningEffort = resolveCopilotReasoningEffort(input.thinkLevel);
  if (
    input.reasoningEffort !== undefined ||
    !reasoningEffort ||
    input.model?.thinkingLevelMap?.[reasoningEffort] === null
  ) {
    return input;
  }
  const compat = input.model?.compat;
  const supports =
    compat && "supportsReasoningEffort" in compat ? compat.supportsReasoningEffort : undefined;
  const efforts =
    compat && "supportedReasoningEfforts" in compat ? compat.supportedReasoningEfforts : undefined;
  return supports !== false && (efforts?.includes(reasoningEffort) ?? supports)
    ? { ...input, reasoningEffort }
    : input;
}

export function prepareCopilotAttemptContext(
  params: CopilotAttemptParams,
  deps: CopilotAttemptDeps,
) {
  const settledToolFinalization = deps.operation === "settled-tool-finalization";
  const { hostCapabilities: _hostCapabilities, ...capabilityFreeParams } = params;
  const input = (
    settledToolFinalization
      ? {
          ...capabilityFreeParams,
          disableTools: true,
          userTurnTranscriptRecorder: undefined,
          images: [],
          imageOrder: [],
          extraSystemPrompt: undefined,
          onAgentEvent: undefined,
          onAgentToolResult: undefined,
          onAssistantDelta: undefined,
          onAssistantMessageStart: undefined,
          onBlockReply: undefined,
          onBlockReplyFlush: undefined,
          onPartialReply: undefined,
          onReasoningEnd: undefined,
          onReasoningStream: undefined,
          onToolResult: undefined,
          onToolStreamBoundary: undefined,
          operation: "settled-tool-finalization",
        }
      : prepareOrdinaryAttempt(params)
  ) as AttemptParamsLike;
  const hostSystemAgentActive = isHostScopedAgentToolActive("openclaw");
  const ringZeroSystemAgentRun =
    hostSystemAgentActive &&
    input.toolsAllow?.length === 1 &&
    input.toolsAllow[0]?.trim().toLowerCase() === "openclaw";
  const messages = [...(input.messages ?? [])];
  const modelRef = resolveModelRef(input);
  const resolvedWorkspaceForSandbox =
    readResolvedAttemptPath(input.workspaceDir) ?? readResolvedAttemptPath(input.cwd);
  const sandboxSessionKey =
    readNonEmptyString((input as { sandboxSessionKey?: unknown }).sandboxSessionKey) ??
    readNonEmptyString((input as { sessionKey?: unknown }).sessionKey) ??
    readNonEmptyString(input.sessionId);
  const { sessionAgentId } = resolveSessionAgentIdsStrict({
    sessionKey: readNonEmptyString((input as { sessionKey?: unknown }).sessionKey),
    config: input.config,
    agentId: readNonEmptyString(params.agentId),
  });
  const hookContextWindowFields = {
    ...(input.contextWindowInfo?.tokens
      ? { contextTokenBudget: input.contextWindowInfo.tokens }
      : input.contextTokenBudget
        ? { contextTokenBudget: input.contextTokenBudget }
        : {}),
    ...(input.contextWindowInfo?.source
      ? { contextWindowSource: input.contextWindowInfo.source }
      : {}),
    ...(input.contextWindowInfo?.referenceTokens
      ? { contextWindowReferenceTokens: input.contextWindowInfo.referenceTokens }
      : {}),
  };
  const hookContext = {
    runId: input.runId,
    historyTarget: input.sessionTarget,
    historySignal: input.abortSignal,
    jobId: input.jobId,
    agentId: sessionAgentId,
    sessionKey: readNonEmptyString(input.sessionKey) ?? sandboxSessionKey,
    sessionId: input.sessionId,
    workspaceDir: resolvedWorkspaceForSandbox,
    modelProviderId: modelRef.provider,
    modelId: modelRef.id,
    trigger: input.trigger,
    inputProvenance: input.inputProvenance,
    foregroundPromptContext: buildEmbeddedForegroundPromptContext(
      { ...input, agentId: sessionAgentId },
      input.agentDir ?? resolveAgentDir(input.config ?? {}, sessionAgentId),
    ),
    ...(input.config ? { config: input.config } : {}),
    ...hookContextWindowFields,
    ...buildAgentHookContextChannelFields(input),
  };
  return {
    settledToolFinalization,
    input,
    ringZeroSystemAgentRun,
    messages,
    modelRef,
    resolvedWorkspaceForSandbox,
    sandboxSessionKey,
    sessionAgentId,
    hookContextWindowFields,
    hookContext,
  };
}
export async function resolveCopilotAttemptSandbox(params: {
  input: AttemptParamsLike;
  resolvedWorkspaceForSandbox: string;
  sandboxSessionKey: string | undefined;
}): Promise<{ sandbox: SandboxContext | null; effectiveWorkspaceDir: string }> {
  const sandbox =
    params.input.sandbox !== undefined
      ? params.input.sandbox
      : await resolveSandboxContext({
          config: params.input.config,
          agentId: params.input.sandboxAgentId,
          sessionKey: params.sandboxSessionKey,
          workspaceDir: params.resolvedWorkspaceForSandbox,
        });
  const effectiveWorkspaceDir = sandbox?.enabled
    ? sandbox.workspaceAccess === "rw"
      ? params.resolvedWorkspaceForSandbox
      : sandbox.workspaceDir
    : params.resolvedWorkspaceForSandbox;
  if (sandbox?.enabled && effectiveWorkspaceDir !== params.resolvedWorkspaceForSandbox) {
    await fsp.mkdir(effectiveWorkspaceDir, { recursive: true });
  }
  return { sandbox, effectiveWorkspaceDir };
}
