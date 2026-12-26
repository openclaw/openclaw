import { ensureSystemPromptCacheBoundary } from "@openclaw/ai/internal/shared";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { filterHeartbeatTranscriptArtifacts } from "../../../auto-reply/heartbeat-filter.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { createRuntimeConfigReader } from "../../../config/runtime-snapshot.js";
import type { SessionSystemPromptReport } from "../../../config/sessions/types.js";
import { logDecisionToolPrefilter } from "../../../decisions/diagnostics.js";
import {
  type DiagnosticTraceContext,
  freezeDiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { scheduledNoticePrompt } from "../../../infra/scheduled-notice.js";
import type { PluginHookToolRoute } from "../../../plugins/hook-agent-context.types.js";
import type { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import { ProjectMemoryBudget } from "../../../plugins/project-memory-budget.js";
import {
  buildInterSessionPromptContext,
  readInterSessionPromptEnvelope,
} from "../../../sessions/input-provenance.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import {
  isDispatchedUserTurnFallback,
  readRecordingDestination,
} from "../../../sessions/user-turn-transcript-admission.js";
import { joinPresentTextSegments } from "../../../shared/text/join-segments.js";
import { resolveAdmittedRunActiveAssertion } from "../../admitted-run-context.js";
import type { McpToolCatalogDiagnostic } from "../../agent-bundle-mcp-catalog.types.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../defaults.js";
import {
  buildAgentInternalEventContext,
  resolveInternalEventPromptBody,
} from "../../internal-events.js";
import type { RuntimeContextFragment } from "../../internal-runtime-context.js";
import { buildRuntimeFactsContext, omitCarriedSnapshots } from "../../runtime-facts-prompt.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { AgentSession, SessionManager } from "../../sessions/index.js";
import {
  appendModelIdentitySystemPrompt,
  buildModelIdentityPromptLine,
} from "../../system-prompt-model-identity.js";
import { log } from "../logger.js";
import { normalizeAssistantReplayContent } from "../replay-history.js";
import {
  composeSessionPermissionNotice,
  createToolResultPromptProjectionState,
  type ToolResultPromptProjectionState,
} from "../session-prompt-state.js";
import {
  resolveLiveToolResultAggregateMaxChars,
  resolveLiveToolResultMaxChars,
  reconcileToolResultPromptProjectionState,
  truncateOversizedToolResultsInMessages,
} from "../tool-result-truncation.js";
import { buildEmbeddedAgentHookContext } from "./agent-hook-context.js";
import type { DecisionPrefilterResult } from "./attempt-decision-prefilter-policy.js";
import { evaluateAttemptDecisionToolPrefilter } from "./attempt-decision-prefilter.js";
import {
  normalizeCurrentPromptTextForLlmBoundary,
  usesEscapedRuntimeContext,
  normalizeMessagesForCurrentPromptBoundary,
} from "./attempt-llm-boundary.js";
import type { resolveOrphanRepairPlan } from "./attempt-orphan-repair.js";
import {
  mergeOrphanedTrailingUserPrompt,
  resolvePromptBuildHookResult,
  shouldWarnOnOrphanedUserRepair,
} from "./attempt-prompt-helpers.js";
import { applyResolvedToolPromptFinalizer } from "./attempt-prompt-support.js";
import { composeSystemPromptWithHookContext } from "./attempt-thread-helpers.js";
import { buildMcpDiagnosticPromptFragments } from "./mcp-diagnostic-prompt.js";
import {
  buildRuntimeContextCustomMessage,
  buildSystemUpdateMessage,
  resolveRuntimeContextPromptParts,
} from "./runtime-context-prompt.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type HookRunner = ReturnType<typeof getGlobalHookRunner>;
type OrphanRepairPlan = ReturnType<typeof resolveOrphanRepairPlan>;

function extractUserTurnMessageText(
  content: PersistedUserTurnMessage["content"],
): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function resolvePromptBuildCurrentUserMessage(params: {
  attempt: Pick<
    EmbeddedRunAttemptParams,
    | "trigger"
    | "internalEvents"
    | "isTurnTainted"
    | "inputProvenance"
    | "skipPreparedUserTurnMessage"
    | "replayCurrentTranscript"
    | "userTurnTranscriptRecorder"
    | "pluginRuntimeRefreshUserPrompt"
    | "transcriptPrompt"
  >;
  preserveExactPrompt: boolean;
  preparedUserTurnMessage?: PersistedUserTurnMessage;
  relayedPrompt: string;
}): { currentUserMessage?: string; currentUserMessageId?: string } {
  const { attempt, preserveExactPrompt, preparedUserTurnMessage, relayedPrompt } = params;
  if (
    preserveExactPrompt ||
    attempt.trigger !== "user" ||
    attempt.internalEvents?.length ||
    attempt.isTurnTainted?.() ||
    (attempt.inputProvenance && attempt.inputProvenance.kind !== "external_user")
  ) {
    return {};
  }

  const persistedUserTurnMessage = attempt.userTurnTranscriptRecorder?.getPersistedMessage?.();
  const userTurnMessage = attempt.skipPreparedUserTurnMessage
    ? attempt.pluginRuntimeRefreshUserPrompt !== undefined
      ? persistedUserTurnMessage
      : undefined
    : attempt.replayCurrentTranscript
      ? persistedUserTurnMessage
      : (persistedUserTurnMessage ??
        preparedUserTurnMessage ??
        attempt.userTurnTranscriptRecorder?.message);

  if (userTurnMessage) {
    if (
      userTurnMessage.excludeFromContext ||
      (userTurnMessage.provenance && userTurnMessage.provenance.kind !== "external_user")
    ) {
      return {};
    }
    const currentUserMessage = extractUserTurnMessageText(userTurnMessage.content);
    const currentUserMessageId = userTurnMessage.idempotencyKey;
    return {
      ...(currentUserMessage !== undefined ? { currentUserMessage } : {}),
      ...(currentUserMessageId !== undefined ? { currentUserMessageId } : {}),
    };
  }

  if (attempt.pluginRuntimeRefreshUserPrompt !== undefined) {
    return { currentUserMessage: attempt.pluginRuntimeRefreshUserPrompt };
  }

  if (attempt.replayCurrentTranscript && attempt.userTurnTranscriptRecorder) {
    return {};
  }

  if (!attempt.skipPreparedUserTurnMessage) {
    return {
      currentUserMessage: attempt.transcriptPrompt?.trim()
        ? attempt.transcriptPrompt
        : relayedPrompt,
    };
  }

  return {};
}

export async function prepareEmbeddedAttemptPromptAssembly(input: {
  attempt: Omit<
    EmbeddedRunAttemptParams,
    | "authStorage"
    | "authProfileStore"
    | "modelRegistry"
    | "sessionFile"
    | "thinkLevel"
    | "timeoutMs"
    | "modelId"
    | "fastMode"
  >;
  activeSession: Pick<AgentSession, "messages">;
  sessionManager: Pick<SessionManager, "getLeafId">;
  hookRunner: HookRunner;
  hookAgentId: string;
  diagnosticTrace: DiagnosticTraceContext;
  isRawModelRun: boolean;
  orphanRepair?: OrphanRepairPlan;
  preparedUserTurnMessage?: PersistedUserTurnMessage;
  sessionAgentId: string;
  runtimeModel?: string;
  systemPromptText: string;
  permissionNotice?: string;
  pinnedSystemPrompt?: string;
  runAbortSignal?: AbortSignal;
  getPluginToolRoutes?: () => ReadonlyMap<string, PluginHookToolRoute> | undefined;
  workspaceMemoryPath?: string;
  projectMemoryBudget?: ProjectMemoryBudget;
  hasBaselineTools: () => boolean;
  applyPromptBuildToolsAllow: (
    toolsAllow: string[] | undefined,
    pruneForDecision?: boolean,
  ) => string[];
  registerSystemPromptTransform?: (
    transform: (prompt: string) => string,
    options: { replacesBase: boolean },
  ) => void;
  prepareSystemPrompt?: (currentSystemPrompt: string) => Promise<string>;
  setActiveSessionSystemPrompt: (systemPrompt: string) => void;
}) {
  const { attempt } = input;
  const projectMemoryBudget = input.projectMemoryBudget ?? new ProjectMemoryBudget();
  const readConfig = createRuntimeConfigReader(attempt.config ?? getRuntimeConfig());
  const attemptAbortSignal = attempt.abortSignal;
  const runAbortSignal = input.runAbortSignal;
  const activeAbortSignal =
    attemptAbortSignal && runAbortSignal
      ? AbortSignal.any([attemptAbortSignal, runAbortSignal])
      : (attemptAbortSignal ?? runAbortSignal);
  activeAbortSignal?.throwIfAborted();

  const isSettledTurnFinalization = attempt.operation === "settled-tool-finalization";
  const preserveExactPrompt = input.isRawModelRun || isSettledTurnFinalization;
  let systemPromptText = input.systemPromptText;
  const setSystemPrompt = (next: string) => {
    systemPromptText = next;
    input.setActiveSessionSystemPrompt(next);
  };
  let effectivePrompt = preserveExactPrompt
    ? attempt.prompt
    : resolveInternalEventPromptBody(
        attempt.prompt,
        attempt.internalEvents,
        attempt.inputProvenance,
      );
  const interSession = attempt.inputProvenance?.kind === "inter_session";
  const envelope = interSession ? readInterSessionPromptEnvelope(effectivePrompt) : undefined;
  const relayedPrompt = effectivePrompt.slice(envelope?.length ?? 0);
  const originContext =
    !preserveExactPrompt && interSession && !envelope
      ? buildInterSessionPromptContext(attempt.inputProvenance)
      : undefined;
  const hookCtx = {
    ...buildEmbeddedAgentHookContext(
      attempt,
      input.hookAgentId,
      freezeDiagnosticTraceContext(input.diagnosticTrace),
    ),
    activeProjectKeys: [...(attempt.preparedModelRuntime?.activeProjectKeys ?? [])],
    modelProviderId: attempt.model.provider,
    modelId: attempt.model.id,
    contextTokenBudget: attempt.contextTokenBudget ?? attempt.model.contextWindow,
    inputProvenance: attempt.inputProvenance,
  };
  const promptBuildMessages = input.activeSession.messages;
  const { currentUserMessage, currentUserMessageId } = resolvePromptBuildCurrentUserMessage({
    attempt,
    preserveExactPrompt,
    preparedUserTurnMessage: input.preparedUserTurnMessage,
    relayedPrompt,
  });
  const promptEvent = {
    prompt: attempt.pluginRuntimeRefreshUserPrompt ?? relayedPrompt,
    ...(currentUserMessage !== undefined ? { currentUserMessage } : {}),
    ...(currentUserMessageId !== undefined ? { currentUserMessageId } : {}),
    messages: promptBuildMessages,
  };
  const refreshContinuation = attempt.pluginRuntimeRefreshUserPrompt !== undefined;
  const beforePrompt = scheduledNoticePrompt(attempt.runId);
  const beforePromptHooks =
    !preserveExactPrompt &&
    (input.hookRunner?.hasBeforePromptBuildHooks(hookCtx) ||
      (!refreshContinuation && input.hookRunner?.hasHooks("agent_turn_prepare", hookCtx)))
      ? beforePrompt
      : undefined;
  if (refreshContinuation) {
    await beforePromptHooks?.();
  }
  const hookResult = preserveExactPrompt
    ? undefined
    : await resolvePromptBuildHookResult({
        config: attempt.config ?? getRuntimeConfig(),
        prompt: promptEvent.prompt,
        ...(currentUserMessage !== undefined ? { currentUserMessage } : {}),
        ...(currentUserMessageId !== undefined ? { currentUserMessageId } : {}),
        messages: promptBuildMessages,
        hookCtx,
        hookRunner: input.hookRunner,
        projectMemoryBudget,
        refreshContinuation,
        beforePromptHooks,
      });

  const assertHostActive = resolveAdmittedRunActiveAssertion(
    attempt.admittedRunContext,
    activeAbortSignal,
  );
  assertHostActive?.();
  const hasAuthorizedHooks = input.hookRunner?.hasAuthorizedPromptBuildHooks(hookCtx);
  const hasPendingActionInstructions = Boolean(
    input.hookRunner?.hasAuthorizedPromptBuildHooks(hookCtx, "required-actions") ||
    hookResult?.hasPendingNonPromptBuildContext ||
    input.orphanRepair?.messageEntry,
  );

  const effectiveToolsAllow = hookResult?.toolsAllow;
  const skipDecisionPrefilter =
    preserveExactPrompt ||
    !assertHostActive ||
    !activeAbortSignal ||
    attempt.supportsTurnScopedToolRestrictions !== true ||
    attempt.fallbackActive ||
    attempt.skipPreparedUserTurnMessage ||
    attempt.trigger !== "user" ||
    attempt.internalEvents?.length ||
    attempt.disableTools ||
    effectiveToolsAllow !== undefined ||
    hasPendingActionInstructions ||
    !input.hasBaselineTools();
  let decisionPrefilter: DecisionPrefilterResult = {
    shouldPruneTools: false,
    status: "skipped",
  };
  if (!skipDecisionPrefilter && assertHostActive && activeAbortSignal) {
    decisionPrefilter = await evaluateAttemptDecisionToolPrefilter({
      config: readConfig(),
      agentId: input.sessionAgentId,
      userMessage: relayedPrompt,
      messages: promptBuildMessages,
      promptBuildFields: hookResult?.decisionPromptBuildFields,
      currentInputExcluded: Boolean(
        attempt.images?.length ||
        attempt.media?.length ||
        attempt.inputAttachmentMedia?.length ||
        (attempt.inputProvenance && attempt.inputProvenance.kind !== "external_user") ||
        attempt.userTurnTranscriptRecorder?.message?.excludeFromContext ||
        attempt.isTurnTainted?.(),
      ),
      signal: activeAbortSignal,
      assertActive: assertHostActive,
      supportsTurnScopedToolRestrictions: attempt.supportsTurnScopedToolRestrictions,
    });
  }
  activeAbortSignal?.throwIfAborted();
  assertHostActive?.();
  logDecisionToolPrefilter({ effect: decisionPrefilter.status });
  const callableToolNames = input.applyPromptBuildToolsAllow(
    effectiveToolsAllow,
    decisionPrefilter.shouldPruneTools,
  );
  if (input.prepareSystemPrompt) {
    const preparedSystemPrompt = await input.prepareSystemPrompt(systemPromptText);
    if (preparedSystemPrompt !== systemPromptText) {
      setSystemPrompt(preparedSystemPrompt);
    }
  }
  const hookRunner = input.hookRunner;
  if (
    !preserveExactPrompt &&
    hasAuthorizedHooks &&
    attempt.toolAuthorityFingerprint &&
    assertHostActive
  ) {
    await beforePrompt?.();
  }
  const authorizedHookResult =
    preserveExactPrompt || !hookRunner || !attempt.toolAuthorityFingerprint || !assertHostActive
      ? undefined
      : await hookRunner.runAuthorizedPromptBuild(
          {
            ...promptEvent,
            continuity:
              promptBuildMessages.length > 0
                ? { state: "resumed", history: "included" }
                : { state: "fresh", history: "none" },
          },
          {
            ...hookCtx,
            workspaceMemoryPath: hookResult?.systemPrompt?.trim()
              ? undefined
              : input.workspaceMemoryPath,
          },
          {
            toolAuthorityFingerprint: attempt.toolAuthorityFingerprint,
            activeToolNames: callableToolNames,
            pluginToolRoutes: hasAuthorizedHooks ? input.getPluginToolRoutes?.() : undefined,
            assertHostActive,
            projectMemoryBudget,
          },
        );
  const promptBeforeResolvedToolFinalization = effectivePrompt;
  effectivePrompt = applyResolvedToolPromptFinalizer({
    prompt: effectivePrompt,
    activeToolNames: callableToolNames,
    finalize: attempt.finalizePromptForResolvedTools,
  });
  let effectiveTranscriptPrompt = attempt.transcriptPrompt ?? promptBeforeResolvedToolFinalization;
  if (attempt.suppressNextUserMessagePersistence && !effectiveTranscriptPrompt.trim()) {
    effectiveTranscriptPrompt = promptBeforeResolvedToolFinalization;
  }
  const joinHookContext = (...values: Array<string | undefined>) =>
    values.filter((value): value is string => Boolean(value?.trim())).join("\n\n") || undefined;
  const promptBuildPrependContext = joinHookContext(
    hookResult?.prependContext,
    authorizedHookResult?.prependContext,
  );
  const promptBuildAppendContext = joinHookContext(
    hookResult?.appendContext,
    authorizedHookResult?.appendContext,
  );

  if (promptBuildPrependContext) {
    effectivePrompt = `${promptBuildPrependContext}\n\n${effectivePrompt}`;
  }
  if (promptBuildAppendContext) {
    effectivePrompt = `${effectivePrompt}\n\n${promptBuildAppendContext}`;
  }
  const legacySystemPrompt = normalizeOptionalString(hookResult?.systemPrompt) ?? "";
  const { prependSystemContext, appendSystemContext } = hookResult ?? {};
  const model = input.runtimeModel;
  const compose = (prompt: string) => {
    const baseSystemPrompt = legacySystemPrompt || prompt;
    const composed =
      composeSystemPromptWithHookContext({
        baseSystemPrompt,
        prependSystemContext,
        appendSystemContext,
      }) ?? baseSystemPrompt;
    return isSettledTurnFinalization
      ? composed
      : appendModelIdentitySystemPrompt({
          systemPrompt:
            buildModelIdentityPromptLine(model) && composed.trim().length > 0
              ? ensureSystemPromptCacheBoundary(composed)
              : composed,
          model,
        });
  };
  if (input.pinnedSystemPrompt === undefined) {
    input.registerSystemPromptTransform?.(compose, { replacesBase: Boolean(legacySystemPrompt) });
  }
  const composedSystemPrompt =
    input.pinnedSystemPrompt ??
    composeSessionPermissionNotice(
      compose(systemPromptText),
      preserveExactPrompt ? undefined : input.permissionNotice,
    );
  if (composedSystemPrompt !== systemPromptText) {
    setSystemPrompt(composedSystemPrompt);
  }

  const leafEntry = input.orphanRepair?.messageEntry;
  if (leafEntry && input.orphanRepair) {
    const orphanPromptMerge = mergeOrphanedTrailingUserPrompt({
      prompt: effectivePrompt,
      leafMessage: leafEntry.message,
    });
    const transcriptPromptMerge = mergeOrphanedTrailingUserPrompt({
      prompt: effectiveTranscriptPrompt,
      leafMessage: leafEntry.message,
    });
    effectivePrompt = orphanPromptMerge.prompt;
    effectiveTranscriptPrompt = transcriptPromptMerge.prompt;
    const action = input.orphanRepair.removeLeaf
      ? orphanPromptMerge.merged
        ? "Merged and removed"
        : "Removed already-queued"
      : "Preserved";
    const message =
      `${action} orphaned user message` +
      (input.orphanRepair.removeLeaf
        ? " to prevent consecutive user turns. "
        : " without removing the active session leaf. ") +
      `runId=${attempt.runId} sessionId=${attempt.sessionId} trigger=${attempt.trigger}`;
    log[shouldWarnOnOrphanedUserRepair(attempt.trigger) ? "warn" : "debug"](message);
  }

  const currentUserAdmission =
    !preserveExactPrompt && !attempt.skipPreparedUserTurnMessage
      ? attempt.userTurnTranscriptRecorder?.getAdmissionReceipt()
      : undefined;
  const transcriptLeafId = currentUserAdmission
    ? currentUserAdmission.effectiveParentId
    : input.sessionManager.getLeafId();

  return {
    assertHostActive,
    hookCtx,
    ...(legacySystemPrompt || prependSystemContext?.trim() || appendSystemContext?.trim()
      ? { hasSystemPromptHook: true as const }
      : {}),
    effectivePrompt,
    promptBuildPrependContext,
    promptBuildAppendContext,
    effectiveTranscriptPrompt,
    originContext,
    transcriptLeafId,
  };
}

type PromptContextAttempt = Pick<
  EmbeddedRunAttemptParams,
  | "bashElevated"
  | "config"
  | "contextTokenBudget"
  | "currentInboundContext"
  | "currentInboundEventKind"
  | "execOverrides"
  | "internalEvents"
  | "fallbackActive"
  | "runtimeContextFragments"
  | "sessionForkRequest"
  | "sessionId"
  | "sessionKey"
  | "sessionTarget"
  | "suppressNextUserMessagePersistence"
  | "skipPreparedUserTurnMessage"
  | "userTurnTranscriptRecorder"
  | "operation"
> & { runId?: string };

type PromptAssemblyContext = {
  promptBuildPrependContext?: string;
  promptBuildAppendContext?: string;
  effectivePrompt: string;
  effectiveTranscriptPrompt: string;
  originContext?: ReturnType<typeof buildInterSessionPromptContext>;
};

export async function prepareEmbeddedAttemptPromptContext(input: {
  supportsTurnInstructionReferences?: boolean;
  sessionVersion?: number;
  executionHost?: boolean;
  sandboxAvailable?: boolean;
  attempt: PromptContextAttempt;
  capabilityToolNames: ReadonlySet<string>;
  boundaryTimezone?: string;
  includeBoundaryTimestamp: boolean;
  isRawModelRun: boolean;
  messages: AgentMessage[];
  /** The messages are a model-switch view, not the session's history. */
  projectedHistory?: boolean;
  preparedUserTurnMessage?: AgentMessage;
  prompt: PromptAssemblyContext;
  replaceSessionMessages: (messages: AgentMessage[]) => void;
  sessionAgentId: string;
  systemPromptRuntimeContextFragments?: readonly RuntimeContextFragment[];
  mcpDiagnostics?: readonly McpToolCatalogDiagnostic[];
  systemPromptReport?: SessionSystemPromptReport;
  systemPromptText: string;
  toolResultPromptProjectionState: ToolResultPromptProjectionState;
}) {
  const { attempt } = input;
  const isDispatchedCanonicalFallback =
    !input.isRawModelRun &&
    !attempt.skipPreparedUserTurnMessage &&
    isDispatchedUserTurnFallback(attempt);
  const preparedUserTurnTimestamp = (
    input.preparedUserTurnMessage as { timestamp?: unknown } | undefined
  )?.timestamp;
  const heartbeatFiltered = filterHeartbeatTranscriptArtifacts(input.messages);
  let sessionMessages = normalizeAssistantReplayContent(
    heartbeatFiltered,
    input.isRawModelRun ? undefined : input.preparedUserTurnMessage,
  );
  if (sessionMessages !== heartbeatFiltered || sessionMessages.length < input.messages.length) {
    input.replaceSessionMessages(sessionMessages);
  } else {
    sessionMessages = input.messages;
  }
  if (!input.isRawModelRun && !input.projectedHistory) {
    reconcileToolResultPromptProjectionState(
      sessionMessages,
      input.toolResultPromptProjectionState,
    );
  }
  const prePromptMessageCount = sessionMessages.length;
  const contextTokenBudget = attempt.contextTokenBudget ?? DEFAULT_CONTEXT_TOKENS;
  const promptToolResultMaxChars = resolveLiveToolResultMaxChars({
    contextWindowTokens: contextTokenBudget,
  });
  const promptToolResultAggregateMaxChars = resolveLiveToolResultAggregateMaxChars({
    contextWindowTokens: contextTokenBudget,
    perResultMaxChars: promptToolResultMaxChars,
  });
  const promptToolResultTruncation = truncateOversizedToolResultsInMessages(
    sessionMessages,
    contextTokenBudget,
    promptToolResultMaxChars,
    promptToolResultAggregateMaxChars,
    createToolResultPromptProjectionState(input.toolResultPromptProjectionState),
    true,
  );
  const { aggregatePressureEngaged } = promptToolResultTruncation;
  sessionMessages = promptToolResultTruncation.messages;
  if (promptToolResultTruncation.truncatedCount > 0) {
    const sessionLogKey = attempt.sessionKey ?? attempt.sessionId ?? "unknown";
    const truncationLog =
      `[tool-result-truncation] Truncated ${promptToolResultTruncation.truncatedCount} ` +
      `tool result(s) for prompt history ` +
      `(maxChars=${promptToolResultMaxChars} ` +
      `aggregateBudgetChars=${promptToolResultAggregateMaxChars} ` +
      `aggregate=${promptToolResultTruncation.aggregateTruncatedCount}) ` +
      `sessionKey=${sessionLogKey}`;
    log.info(truncationLog);
  }

  const escapedProjection = !input.isRawModelRun && usesEscapedRuntimeContext(input.sessionVersion);
  const omitCarried = omitCarriedSnapshots(sessionMessages);
  const beforeSystem = buildAgentInternalEventContext(
    attempt.internalEvents,
    attempt.runtimeContextFragments,
  );
  const systemFragments = input.systemPromptRuntimeContextFragments ?? [];
  const afterSystem: RuntimeContextFragment[] = [
    ...buildMcpDiagnosticPromptFragments(input.mcpDiagnostics ?? []),
    ...(input.prompt.originContext
      ? escapedProjection
        ? input.prompt.originContext.fragments
        : [{ kind: "conversation-data" as const, text: input.prompt.originContext.text }]
      : []),
  ];
  const eventFragmentsFor = (omit: typeof omitCarried) => [
    ...beforeSystem,
    ...omit(systemFragments),
    ...afterSystem,
  ];
  const eventFragments = eventFragmentsFor(omitCarried);
  const promptSubmission = resolveRuntimeContextPromptParts({
    effectivePrompt: input.prompt.effectivePrompt,
    transcriptPrompt: input.prompt.effectiveTranscriptPrompt,
    fragments: eventFragments,
    allowRuntimeOnly:
      !attempt.suppressNextUserMessagePersistence &&
      (attempt.skipPreparedUserTurnMessage ||
        !readRecordingDestination(attempt.userTurnTranscriptRecorder)),
  });
  const promptForSession = promptSubmission.prompt;
  const promptForModel = isDispatchedCanonicalFallback
    ? promptForSession
    : (promptSubmission.modelPrompt ?? promptSubmission.prompt);
  const inboundFragments: readonly RuntimeContextFragment[] =
    (escapedProjection ? attempt.currentInboundContext?.fragments : undefined) ??
    (attempt.currentInboundContext?.text
      ? [{ kind: "conversation-data" as const, text: attempt.currentInboundContext.text }]
      : []);
  const currentUserTimestampOverride =
    !input.isRawModelRun && typeof preparedUserTurnTimestamp === "number"
      ? {
          timestamp: preparedUserTurnTimestamp,
          text: promptForSession,
          ...(promptForModel !== promptForSession ? { alternateText: promptForModel } : {}),
        }
      : undefined;
  const systemPromptForHook = input.systemPromptText;
  const runtimeFacts =
    input.isRawModelRun ||
    attempt.operation === "settled-tool-finalization" ||
    attempt.sessionForkRequest?.cachedReply
      ? []
      : await buildRuntimeFactsContext({
          capabilityToolNames: input.capabilityToolNames,
          executionHost: input.executionHost,
          sandboxAvailable: input.sandboxAvailable,
          cfg: attempt.config ?? {},
          execOverrides: attempt.execOverrides,
          bashElevated: attempt.bashElevated,
          userMessage: attempt.skipPreparedUserTurnMessage
            ? undefined
            : attempt.userTurnTranscriptRecorder?.message,
          sessionKey: attempt.sessionKey,
          sessionId: attempt.sessionId,
          sessionTarget: attempt.sessionTarget,
          runId: attempt.runId,
          agentId: input.sessionAgentId,
        });
  const fallbackHookFragments: RuntimeContextFragment[] = isDispatchedCanonicalFallback
    ? [input.prompt.promptBuildPrependContext, input.prompt.promptBuildAppendContext]
        .filter((text): text is string => Boolean(text?.trim()))
        .map((text) => ({ kind: "runtime-instruction", text }))
    : [];
  const contextFragmentsFor = (omit: typeof omitCarried, events = eventFragmentsFor(omit)) => [
    ...inboundFragments,
    ...events,
    ...omit(runtimeFacts),
    ...fallbackHookFragments,
  ];
  const contextFragments = contextFragmentsFor(omitCarried, eventFragments);
  const runtimeContextForHook = joinPresentTextSegments(
    contextFragments.map((fragment) => fragment.text),
  );
  const runtimeContextMessageForCurrentTurn =
    isDispatchedCanonicalFallback && runtimeContextForHook
      ? buildSystemUpdateMessage(
          runtimeContextForHook,
          "runtime-context",
          false,
          "append",
          escapedProjection ? contextFragments : undefined,
        )
      : buildRuntimeContextCustomMessage(runtimeContextForHook, contextFragments);
  const messagesForCurrentPrompt = runtimeContextMessageForCurrentTurn
    ? [...sessionMessages, runtimeContextMessageForCurrentTurn]
    : sessionMessages;
  const boundaryInput = {
    supportsTurnInstructionReferences: input.supportsTurnInstructionReferences,
    sessionVersion: input.isRawModelRun ? undefined : input.sessionVersion,
    prompt: promptForModel,
    ...(input.boundaryTimezone ? { timezone: input.boundaryTimezone } : {}),
    ...(input.includeBoundaryTimestamp ? {} : { includeTimestamp: false }),
    ...(typeof preparedUserTurnTimestamp === "number"
      ? { currentUserTimestamp: preparedUserTurnTimestamp }
      : {}),
  };
  const projectHistoryForCurrentPrompt = (messages: AgentMessage[]) =>
    normalizeMessagesForCurrentPromptBoundary({
      ...boundaryInput,
      messages,
    });
  const hookMessagesForCurrentPrompt = projectHistoryForCurrentPrompt(messagesForCurrentPrompt);
  if (input.systemPromptReport) {
    input.systemPromptReport.currentTurn = {
      ...(attempt.currentInboundEventKind ? { kind: attempt.currentInboundEventKind } : {}),
      promptChars: promptForModel.length,
      runtimeContextChars: runtimeContextForHook?.length ?? 0,
      modelOnlyPromptChars: Math.max(0, promptForModel.length - promptForSession.length),
    };
  }
  const llmBoundaryPromptForPrecheck = normalizeCurrentPromptTextForLlmBoundary({
    ...boundaryInput,
    ...(!input.isRawModelRun && input.preparedUserTurnMessage
      ? { currentUserTranscriptMessage: input.preparedUserTurnMessage }
      : {}),
  });

  return {
    aggregatePressureEngaged,
    contextTokenBudget,
    ...(currentUserTimestampOverride ? { currentUserTimestampOverride } : {}),
    effectivePrompt: input.prompt.effectivePrompt,
    hookMessagesForCurrentPrompt,
    isDispatchedCanonicalFallback,
    llmBoundaryPromptForPrecheck,
    prePromptMessageCount,
    promptForModel,
    promptForSession,
    projectHistoryForCurrentPrompt,
    promptSubmission,
    promptToolResultAggregateMaxChars,
    promptToolResultMaxChars,
    ...(runtimeContextMessageForCurrentTurn ? { runtimeContextMessageForCurrentTurn } : {}),
    runtimeContextFragments: contextFragments,
    systemPromptForHook,
  };
}
