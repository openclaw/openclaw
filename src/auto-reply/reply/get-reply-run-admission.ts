import crypto from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { clearAutoFallbackPrimaryProbeSelection } from "../../agents/agent-scope.js";
import { resolveSessionAuthSelection } from "../../agents/auth-profiles/session-override.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { hasResolvedThinkingCatalogEntry } from "../../agents/thinking-runtime.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { formatSqliteSessionFileMarker } from "../../config/sessions/legacy-sqlite-marker.js";
import {
  resolveSessionFilePathCore,
  resolveSessionFilePathOptions,
  resolveSessionStorePathCore,
} from "../../config/sessions/paths.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  isMissingCronPinnedProfile,
  resolveCronLegacyPinnedProfileId,
} from "../../cron/inference-binding.js";
import { transferredCronAuthContext } from "../../cron/owner-transfer-account.js";
import { refuseMissingCronPinnedAccount } from "../../gateway/operator-refusal.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { isFastTestRuntimeEnv } from "../../infra/env.js";
import { logWarn } from "../../logger.js";
import { replyRunInterruptTargetOperation } from "../../sessions/session-controller.contracts.js";
import {
  REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS,
  getSessionControllerOperation,
  interruptReplyRunTarget,
  waitForReplyOperationOwnerSettlement,
} from "../../sessions/session-controller.js";
import { interruptSessionControllerEffects } from "../../sessions/session-controller.lifecycle.js";
import {
  updateSessionControllerSourcePolicy,
  bindSessionControllerSource,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { waitForCapturedSessionNativeAttemptEnd } from "../../sessions/session-controller.native-runtime.js";
import {
  getReplyOperationSessionReader,
  getSessionControllerEntryForOperation,
} from "../../sessions/session-controller.state.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { readSessionInputProfileId } from "../../sessions/session-participant-input.js";
import {
  formatThinkingLevels,
  isThinkingLevelSupported,
  normalizeThinkLevel,
  resolveThinkingSelectionForModel,
} from "../thinking.js";
import { removeDirectiveSpan } from "./directive-parsing.js";
import type { PreparedReplyRunContext } from "./get-reply-run-context.js";
import {
  finishReplyPreparation,
  loadAgentRunnerRuntime,
  loadEmbeddedAgentRuntime,
  loadSessionUpdatesRuntime,
  routeThreadIdsMatch,
} from "./get-reply-run-helpers.js";
import { waitForPreparedReplyQueue } from "./get-reply-run-queue.js";
import { prepareManagedDeliveryTurn } from "./managed-delivery-turn-lifecycle.js";
import { resolveActiveRunQueueAction } from "./queue-policy.js";
import { resolveQueueSettings } from "./queue/settings-runtime.js";
import { hasPendingFollowupQueueWork } from "./queue/state.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import {
  isSlackDirectRoutedThreadTurn,
  resolveRoutedDeliveryThreadId,
} from "./routed-delivery-thread.js";
import {
  adoptPreparedSystemEvents,
  type PreparedManagedSystemEventDelivery,
} from "./session-system-event-adoption.js";
import { prepareFormattedSystemEvents } from "./session-system-events.js";
import { getReplySystemEventContext } from "./system-event-session-key.js";

export async function prepareReplyRunAdmission(context: PreparedReplyRunContext) {
  const {
    params,
    traceRunPhase,
    inboundEventKind,
    useFastReplyRuntime,
    thinkingRuntime,
    isFirstTurnInSession,
    isMainSession,
    effectiveQueueMode,
    effectiveResetTriggered,
    explicitThinkingLevelOverride,
    refreshInboundContextAfterAdmissionWait,
  } = context;
  const {
    ctx,
    sessionCtx,
    cfg,
    agentId,
    agentDir,
    directives,
    modelState,
    provider,
    model,
    perMessageQueueOptions,
    typing,
    opts,
    isNewSession,
    sessionKey,
    sessionId,
    storePath,
    sessionEntryHandle,
    sessionStore,
  } = params;
  const assertPreparationActive = composeSessionSourceAssertion(
    [opts?.internalEventExecution?.assertCurrent, opts?.scheduledAutomation?.assertCurrent],
    (assertSourceCurrent) => {
      opts?.abortSignal?.throwIfAborted();
      opts?.replyOperation?.abortSignal.throwIfAborted();
      assertSourceCurrent();
      if (opts?.replyOperation?.result) {
        throw new Error("Reply operation ended during preparation");
      }
    },
  );
  let { sessionEntry, prefixedBodyBase } = context;
  const isRoomEvent = inboundEventKind === "room_event";
  const sourceInput = readReplySourceInput(opts);
  const target =
    !sourceInput && sessionKey
      ? captureSessionTarget({
          storeScope: storePath ?? resolveSessionStorePathCore(cfg.session?.store, { agentId }),
          sessionKey,
          agentId,
        })
      : undefined;
  const resolveControllerOwner = () => {
    if (sourceInput) {
      return sourceInput.mailbox.owner;
    }
    const operation = sessionKey ? getSessionControllerOperation(sessionKey, target) : undefined;
    return operation ? getSessionControllerEntryForOperation(operation) : undefined;
  };
  const resolvedQueue =
    sourceInput?.policy ??
    (useFastReplyRuntime
      ? { mode: "collect" as const, debounceMs: 0, cap: 1, dropPolicy: "summarize" as const }
      : resolveQueueSettings({
          cfg,
          channel: sessionCtx.Provider,
          chatType: sessionCtx.ChatType,
          sessionEntry,
          inlineMode: effectiveQueueMode,
          inlineOptions: perMessageQueueOptions,
        }));
  const activeRunQueueMode = effectiveResetTriggered ? "interrupt" : resolvedQueue.mode;
  const prioritySource =
    activeRunQueueMode === "interrupt" && !isRoomEvent ? sourceInput : undefined;
  // Priority precedes runtime loading and every abort/settlement await. It is
  // the same source captured at ingress, never a second interrupt-only input.
  if (sourceInput) {
    updateSessionControllerSourcePolicy(sourceInput, {
      ...resolvedQueue,
      mode: isRoomEvent ? "followup" : activeRunQueueMode,
    });
  }
  // Keep the physical owner through preparation; IDs can overlap across stores.
  const capturedOwner = resolveControllerOwner();
  const capturedInterruptOperation = capturedOwner?.active;
  const activeRunInterruptTarget =
    activeRunQueueMode === "interrupt" &&
    !isRoomEvent &&
    capturedInterruptOperation &&
    capturedInterruptOperation !== opts?.replyOperation
      ? { [replyRunInterruptTargetOperation]: capturedInterruptOperation }
      : undefined;
  let { resolvedThinkLevel } = params;
  let thinkLevelOverride =
    explicitThinkingLevelOverride ??
    directives.thinkLevel ??
    (directives.clearThinkLevel ? ("default" as const) : undefined);

  // Extract first-token think hint from the user body BEFORE prepending system events.
  // If done after, the System: prefix becomes the first token and silently shadows any
  // low|medium|high shorthand the user typed.
  if (!resolvedThinkLevel && prefixedBodyBase) {
    const firstToken = prefixedBodyBase.split(/\s+/, 1)[0] ?? "";
    const maybeLevel = normalizeThinkLevel(firstToken);
    const thinkingCatalog = maybeLevel
      ? await traceRunPhase("reply.resolve_thinking_catalog_for_hint", () =>
          modelState.resolveThinkingCatalog({ provider, model }),
        )
      : undefined;
    if (
      maybeLevel &&
      isThinkingLevelSupported({
        provider,
        model,
        level: maybeLevel,
        catalog: thinkingCatalog,
        agentRuntime: thinkingRuntime,
      })
    ) {
      resolvedThinkLevel = maybeLevel;
      thinkLevelOverride = maybeLevel;
      prefixedBodyBase = removeDirectiveSpan(prefixedBodyBase, 0, firstToken.length);
    }
  }
  const threadStarterBody = normalizeOptionalString(ctx.ThreadStarterBody);
  const threadHistoryBody = normalizeOptionalString(ctx.ThreadHistoryBody);
  const threadContextNote = threadHistoryBody
    ? `[Thread history - for context]\n${threadHistoryBody}`
    : !isNewSession && threadStarterBody
      ? `[Thread starter - for context]\n${threadStarterBody}`
      : undefined;
  // A yielded tool's result continues the session's own work, so it drains passive notices
  // like an ordinary turn. Other producer-owned turns (automations, hooks, explicit wakes)
  // consume only their captured occurrence and leave unrelated notices queued.
  const producerOwnedSelection =
    opts?.internalEventExecution !== undefined &&
    !(
      ctx.InputProvenance?.kind === "internal_system" &&
      ctx.InputProvenance.sourceTool === "tool_handoff"
    );
  const drainedSystemEventBlocks: Array<{ key?: string; text: string }> = [];
  const seenSystemEventBlockKeys = new Set<string>();
  const managedSystemEventDeliveries = new Map<string, PreparedManagedSystemEventDelivery>();
  const drainSystemEventBlocks = async () => {
    if (useFastReplyRuntime) {
      return;
    }
    const eventContext = getReplySystemEventContext(opts);
    const routeSystemEventSessionKey = normalizeOptionalString(eventContext?.sessionKey);
    const systemEventSessionKeys =
      routeSystemEventSessionKey && routeSystemEventSessionKey !== sessionKey
        ? [routeSystemEventSessionKey, sessionKey]
        : [sessionKey];
    for (const systemEventSessionKey of systemEventSessionKeys) {
      if (systemEventSessionKey === undefined) {
        continue;
      }
      const isCurrentSession = systemEventSessionKey === sessionKey;
      // The staged prepare (adopted later) still runs only while preparation is live.
      assertPreparationActive();
      const prepared = await prepareFormattedSystemEvents({
        cfg,
        agentId,
        sessionKey: systemEventSessionKey,
        isMainSession: isCurrentSession && isMainSession,
        isNewSession: isCurrentSession && isNewSession,
        // Ordinary drains still skip turn-owned and delivery-held entries.
        events: producerOwnedSelection ? (eventContext?.events ?? []) : eventContext?.events,
      });
      await adoptPreparedSystemEvents({
        prepared,
        recorder: opts?.userTurnTranscriptRecorder,
        managedDeliveries: managedSystemEventDeliveries,
        seenBlockKeys: seenSystemEventBlockKeys,
        blocks: drainedSystemEventBlocks,
      });
    }
  };
  const rebuildPromptBodies = () =>
    traceRunPhase("reply.build_prompt_bodies", () =>
      context.buildPromptBodies({
        prefixedBody: prefixedBodyBase,
        threadContextNote,
        systemEventBlocks: drainedSystemEventBlocks.map((block) => block.text),
        media: opts?.media,
      }),
    );
  const skillResult = isFastTestRuntimeEnv()
    ? {
        sessionEntry,
        skillsSnapshot: sessionEntry?.skillsSnapshot,
      }
    : await traceRunPhase("reply.ensure_skill_snapshot", async () => {
        const { ensureSkillSnapshot } = await loadSessionUpdatesRuntime();
        return await ensureSkillSnapshot({
          agentId,
          // Command continuations prepare the target before adopting its run slot below.
          reader:
            opts?.replyOperation && opts.replyOperation.key === sessionKey
              ? getReplyOperationSessionReader(opts.replyOperation)
              : undefined,
          sessionEntry,
          sessionEntryHandle,
          sessionStore,
          sessionKey,
          storePath,
          sessionId,
          isFirstTurnInSession,
          workspaceDir: context.skillsWorkspaceDir,
          executionWorkspaceDir: context.workspaceDir,
          cfg,
          execOverrides: params.execOverrides,
          skillFilter: opts?.skillFilter,
          skillOverrides: opts?.skillOverrides,
          assertCurrent: assertPreparationActive,
        });
      });
  sessionEntry = skillResult.sessionEntry;
  if (sessionEntry) {
    sessionEntryHandle?.replaceCurrent(sessionEntry);
  }
  const skillsSnapshot = skillResult.skillsSnapshot;
  let preparedModelProfile = params.preparedModelProfile;
  const initialThinkingCatalog =
    params.preparedThinkingCatalog ?? modelState.allowedModelCatalog ?? [];
  let thinkingCatalog = initialThinkingCatalog.length > 0 ? initialThinkingCatalog : undefined;
  if (!resolvedThinkLevel) {
    const selection = { provider, model, agentRuntime: thinkingRuntime };
    const profile = preparedModelProfile;
    if (profile) {
      const preparedDefault = await traceRunPhase("reply.resolve_default_thinking", () =>
        modelState.resolvePreparedThinkingDefault(selection, profile),
      );
      resolvedThinkLevel = preparedDefault.level;
      preparedModelProfile = preparedDefault.preparedModelProfile;
      thinkingCatalog = preparedDefault.preparedThinkingCatalog ?? thinkingCatalog;
    } else {
      resolvedThinkLevel = await traceRunPhase("reply.resolve_default_thinking", () =>
        modelState.resolveDefaultThinkingLevel(selection),
      );
    }
  }
  const resolveCurrentThinkingSelection = () =>
    resolveThinkingSelectionForModel({
      provider,
      model,
      level: resolvedThinkLevel,
      catalog: thinkingCatalog,
      agentRuntime: thinkingRuntime,
    });
  let thinkingSelection = resolveCurrentThinkingSelection();
  const shouldHydrateThinkingCatalog =
    !thinkingSelection.supported ||
    (resolvedThinkLevel !== "off" &&
      !hasResolvedThinkingCatalogEntry({ catalog: thinkingCatalog, provider, model }));
  if (shouldHydrateThinkingCatalog) {
    // Hydrate the runtime model catalog only when the lightweight catalog cannot
    // prove support or lacks reasoning metadata for the selected model. The full
    // catalog load was a 14s+ reply-blocking cost for known Codex models that
    // already publish authoritative thinking metadata.
    thinkingCatalog = await traceRunPhase("reply.resolve_thinking_catalog", () =>
      modelState.resolveThinkingCatalog({ provider, model }),
    );
    thinkingSelection = resolveCurrentThinkingSelection();
  }
  if (!thinkingSelection.supported) {
    const explicitThink =
      (directives.hasThinkDirective && directives.thinkLevel !== undefined) ||
      explicitThinkingLevelOverride !== undefined;
    if (explicitThink && !opts?.normalizeThinkingLevelOverride) {
      const text = `Thinking level "${resolvedThinkLevel}" is not supported for ${provider}/${model}. Use one of: ${formatThinkingLevels(provider, model, ", ", thinkingCatalog, thinkingRuntime)}.`;
      // Session events settle before a model run starts here. Give their owner the
      // same actionable reason the interactive caller receives.
      opts?.internalEventExecution?.onFailed?.(text);
      return finishReplyPreparation(typing, () => ({ text }));
    }
  }

  if (opts?.normalizeThinkingLevelOverride && explicitThinkingLevelOverride !== undefined) {
    resolvedThinkLevel = thinkingSelection.level;
  }

  const providedReplyOperation = opts?.replyOperation;
  const isProvidedOperationQueued = () =>
    providedReplyOperation?.result === null && providedReplyOperation.phase === "queued";
  // Command continuations move their unclaimed source before context preparation.
  const rebindProvidedReplyOperation = (nextSessionId: string) => {
    if (
      providedReplyOperation !== undefined &&
      isProvidedOperationQueued() &&
      nextSessionId !== providedReplyOperation.sessionId
    ) {
      // Dispatch can reserve a queued operation before session init discovers the
      // authoritative row. Keep steer/abort and durable admission on that session.
      providedReplyOperation.updateSessionId(nextSessionId);
    }
  };
  const sessionIdFinal = sessionId ?? providedReplyOperation?.sessionId ?? crypto.randomUUID();
  const sessionFilePathOptions = resolveSessionFilePathOptions({ agentId, storePath });
  const resolvePreparedSessionState = (): {
    sessionEntry: SessionEntry | undefined;
    sessionId: string;
    sessionFile: string;
  } => {
    // Admission and in-process publications own this turn’s working entry.
    const latestSessionEntry =
      sessionStore && sessionKey ? (sessionStore[sessionKey] ?? sessionEntry) : sessionEntry;
    const latestSessionId = latestSessionEntry?.sessionId ?? sessionIdFinal;
    rebindProvidedReplyOperation(latestSessionId);
    opts?.onSessionPrepared?.({
      sessionKey,
      sessionId: latestSessionId,
      lifecycleRevision: latestSessionEntry?.lifecycleRevision,
      storePath,
    });
    // Queued admission uses the scoped key too. A legacy marker for the same
    // transcript would make unchanged tool authority fail the steering check.
    const sessionFile =
      normalizeOptionalString(sessionKey) ??
      (storePath
        ? formatSqliteSessionFileMarker({ agentId, sessionId: latestSessionId, storePath })
        : resolveSessionFilePathCore(latestSessionId, latestSessionEntry, sessionFilePathOptions));
    return { sessionEntry: latestSessionEntry, sessionId: latestSessionId, sessionFile };
  };
  let preparedSessionState = resolvePreparedSessionState();
  const queueKey = sessionKey ?? sessionIdFinal;
  const embeddedAgentRuntime = useFastReplyRuntime
    ? null
    : await traceRunPhase("reply.load_embedded_agent_runtime", () => loadEmbeddedAgentRuntime());
  const resolveSessionlessNativeAttachment = () =>
    !sourceInput && !sessionKey
      ? embeddedAgentRuntime?.resolveActiveEmbeddedRunBySessionFile(
          preparedSessionState.sessionFile,
        )
      : undefined;
  const resolveRuntimeAuthProfile = async () => {
    const job = opts?.scheduledAutomation?.job;
    const payloadModel = job?.payload.kind === "agentTurn" ? job.payload.model : undefined;
    const payloadPin = payloadModel ? splitTrailingAuthProfile(payloadModel).profile : undefined;
    // The job's own pin (`model@profile`, or an older explicit selection) outranks a configured
    // default account, as in an isolated run.
    const jobPin = payloadPin === params.configuredProfileId ? payloadPin : undefined;
    const legacyProfileId = jobPin ? undefined : resolveCronLegacyPinnedProfileId(job, provider);
    const configuredProfileId = jobPin ?? legacyProfileId ?? params.configuredProfileId;
    if (
      useFastReplyRuntime &&
      !configuredProfileId &&
      !modelState.operatorModelOverride &&
      !opts?.scheduledAutomation
    ) {
      return {
        authProfileId: preparedSessionState.sessionEntry?.authProfileOverride,
        authProfileIdSource: resolveCollapsedSessionAuthPinSource(
          preparedSessionState.sessionEntry,
        ),
      };
    }
    const shouldUseEphemeralSession =
      params.autoFallbackPrimaryProbe !== undefined ||
      configuredProfileId !== undefined ||
      opts?.scheduledAutomation !== undefined ||
      modelState.operatorModelOverride === true;
    const authSessionKey = shouldUseEphemeralSession ? (sessionKey ?? sessionIdFinal) : sessionKey;
    const authSessionEntry = preparedSessionState.sessionEntry
      ? { ...preparedSessionState.sessionEntry }
      : undefined;
    if (params.autoFallbackPrimaryProbe && authSessionEntry) {
      clearAutoFallbackPrimaryProbeSelection(authSessionEntry);
    }
    const authSessionStore =
      shouldUseEphemeralSession && authSessionEntry && authSessionKey !== undefined
        ? { [authSessionKey]: authSessionEntry }
        : sessionStore;
    if (authSessionStore && authSessionEntry && authSessionKey !== undefined) {
      authSessionStore[authSessionKey] = authSessionEntry;
    }
    const selectAuth = (selectedProfileId: string | undefined) =>
      resolveSessionAuthSelection({
        cfg,
        provider,
        modelId: model,
        agentId,
        configuredProfileId: selectedProfileId,
        agentDir,
        reader:
          providedReplyOperation?.key === authSessionKey
            ? getReplyOperationSessionReader(providedReplyOperation)
            : undefined,
        sessionEntry: authSessionEntry,
        sessionStore: authSessionStore,
        sessionKey: authSessionKey,
        storePath: shouldUseEphemeralSession ? undefined : storePath,
        isNewSession,
        assertCommitAllowed: assertPreparationActive,
        // Only an authenticated Gateway profile establishes a person-linked pin;
        // channel senders read as observations and resolve to undefined here.
        requesterProfileId: readSessionInputProfileId(ctx),
        ...transferredCronAuthContext(
          job,
          opts?.operatorAuthority,
          preparedSessionState.sessionEntry,
          authSessionKey,
          selectedProfileId,
        ),
      });
    // A missing `model@profile` profile refuses once. A missing profile that an older release
    // recorded is dropped for this run, which then selects its account like a chat turn.
    const selection = await selectAuth(configuredProfileId).catch((error: unknown) => {
      if (isMissingCronPinnedProfile(error, legacyProfileId)) {
        logWarn(
          `[cron:${job?.id}] Recorded inference account ${legacyProfileId} no longer exists; selecting the account like a chat turn.`,
        );
        return selectAuth(params.configuredProfileId);
      }
      throw isMissingCronPinnedProfile(error, jobPin)
        ? refuseMissingCronPinnedAccount(error)
        : error;
    });
    return {
      authProfileId: selection?.profileId,
      authProfileIdSource: selection?.source,
    };
  };
  let { authProfileId, authProfileIdSource } = await traceRunPhase(
    "reply.resolve_auth_profile",
    () => resolveRuntimeAuthProfile(),
  );
  const { runReplyAgent } = await traceRunPhase("reply.load_agent_runner_runtime", () =>
    loadAgentRunnerRuntime(),
  );

  preparedSessionState = resolvePreparedSessionState();
  const currentRouteThreadId = resolveRoutedDeliveryThreadId({ ctx, sessionKey });
  const applySlackRouteThreadSteeringGuard = isSlackDirectRoutedThreadTurn(ctx);
  const resolveQueueBusyState = () => {
    const owner = resolveControllerOwner();
    const activeOperation = owner?.active;
    const attachment = owner?.attachment;
    const nativeAttachment =
      activeOperation &&
      attachment &&
      "handle" in attachment &&
      attachment.operation === activeOperation
        ? attachment
        : resolveSessionlessNativeAttachment();
    const activeSessionId = activeOperation?.sessionId ?? nativeAttachment?.sessionId;
    const isOwnPreDispatchOperation =
      activeOperation !== undefined &&
      activeOperation === providedReplyOperation &&
      isProvidedOperationQueued();
    return {
      activeSessionId,
      activeOperation,
      isActive: !isOwnPreDispatchOperation && Boolean(activeOperation || nativeAttachment),
      nativeAttachment,
      terminalProducerBlocked: activeOperation?.terminalProducerBlocked,
    };
  };
  const { activeSessionId, activeOperation, isActive, nativeAttachment } = resolveQueueBusyState();
  const hasQueuedFollowups =
    sourceInput?.claim?.operation === providedReplyOperation && providedReplyOperation
      ? false
      : sourceInput
        ? sourceInput.mailbox.entries.some(
            (entry) => entry !== sourceInput && entry.phase !== "consumed",
          ) || sourceInput.mailbox.droppedCount > 0
        : hasPendingFollowupQueueWork([queueKey], target);
  const activeRunAcceptsCurrentThread =
    !isActive ||
    !sessionKey ||
    !applySlackRouteThreadSteeringGuard ||
    routeThreadIdsMatch(activeOperation?.routeThreadId, currentRouteThreadId);

  const shouldSteer =
    !isRoomEvent &&
    activeRunAcceptsCurrentThread &&
    !effectiveResetTriggered &&
    resolvedQueue.mode === "steer";
  const shouldFollowup =
    !effectiveResetTriggered &&
    ((isRoomEvent && isActive) ||
      resolvedQueue.mode === "steer" ||
      resolvedQueue.mode === "followup" ||
      resolvedQueue.mode === "collect");
  const activeRunQueueAction = resolveActiveRunQueueAction({
    hasQueuedFollowups,
    interrupt: activeRunQueueMode === "interrupt" && !isRoomEvent,
    isActive,
    shouldFollowup,
    resetTriggered: effectiveResetTriggered,
  });
  // Continuation (karmaterminal): a continue_work wake runs its own turn now or is refused (RFC
  // §5.4.2). Queued or steered, its driver cannot see it run and runs it again; it never interrupts
  // an active turn either. Refusing before the system-event drain consumes nothing.
  if (
    opts?.continuationTrigger === "work-wake" &&
    (isActive || activeRunQueueAction === "enqueue-followup")
  ) {
    opts.onWorkWakeRefused?.();
    return finishReplyPreparation(typing);
  }
  if (isActive && activeRunQueueAction === "run-now") {
    const queueReply = await waitForPreparedReplyQueue({
      activeSessionId: activeSessionId ?? preparedSessionState.sessionId,
      queueMode: activeRunQueueMode,
      interruptActiveRun: async () => {
        assertPreparationActive();
        if (activeRunInterruptTarget) {
          const captured = activeRunInterruptTarget[replyRunInterruptTargetOperation];
          const outcome = await interruptReplyRunTarget(
            activeRunInterruptTarget,
            REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS,
          );
          if (!outcome.aborted && !outcome.settled) {
            // Finishing cannot be aborted. Keep the reserved newest successor until
            // this exact owner settles, rather than letting older backlog leapfrog.
            await racePromiseWithAbortSignal(captured.ownerSettlement, opts?.abortSignal);
            return true;
          }
          return outcome.settled;
        }
        // A source captured with no operation cannot cancel an owner installed
        // while preparation awaited. The legacy sessionless adapter alone uses
        // its physical effect scope.
        if (sourceInput || sessionKey || !storePath) {
          return false;
        }
        const interrupted = await interruptSessionControllerEffects({
          scope: storePath,
          identities: [sessionKey, activeSessionId, preparedSessionState.sessionId],
          timeoutMs: REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS,
        });
        return (
          interrupted &&
          (await waitForCapturedSessionNativeAttemptEnd(
            activeSessionId ?? preparedSessionState.sessionId,
            REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS,
            nativeAttachment,
          ))
        );
      },
      waitForActiveRunEnd: (activeRunSessionId) =>
        Promise.all([
          waitForCapturedSessionNativeAttemptEnd(
            activeRunSessionId,
            REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS,
            nativeAttachment,
          ),
          activeOperation &&
            waitForReplyOperationOwnerSettlement(activeOperation, REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS),
        ]),
      refreshPreparedState: async () => {
        preparedSessionState = resolvePreparedSessionState();
        ({ authProfileId, authProfileIdSource } = await resolveRuntimeAuthProfile());
        preparedSessionState = resolvePreparedSessionState();
        // The interrupted run may have changed goal or suggestion state while admission waited.
        refreshInboundContextAfterAdmissionWait();
      },
      resolveBusyState: resolveQueueBusyState,
    });
    if (queueReply) {
      if (prioritySource) {
        retireSessionControllerInput(prioritySource);
      }
      typing.cleanup();
      return { kind: "reply", reply: queueReply } as const;
    }
  }
  const promptBodies = await rebuildPromptBodies();
  // Continuation: the system-event drain runs from execute, after admission, so only a turn that
  // actually runs adopts managed deliveries (session-system-event-adoption.ts).
  const refreshSystemEventPromptBodies = async () => {
    await traceRunPhase("reply.drain_system_events", () => drainSystemEventBlocks());
    const managedDeliveries = prepareManagedDeliveryTurn(managedSystemEventDeliveries);
    return { ...(await rebuildPromptBodies()), managedDeliveries };
  };

  return {
    kind: "ready",
    context,
    resolvedThinkLevel,
    thinkLevelOverride,
    preparedModelProfile,
    thinkingCatalog,
    skillsSnapshot,
    promptBodies,
    managedSystemEventDeliveries,
    isRoomEvent,
    providedReplyOperation,
    preparedSessionState,
    resolvedQueue,
    isRunActive: async () => {
      preparedSessionState = resolvePreparedSessionState();
      return Boolean(
        embeddedAgentRuntime &&
        (resolveControllerOwner()?.active || resolveSessionlessNativeAttachment()),
      );
    },
    runReplyAgent: sourceInput
      ? (input: Parameters<typeof runReplyAgent>[0]) => {
          bindSessionControllerSource(sourceInput, input.followupRun);
          return runReplyAgent(input);
        }
      : runReplyAgent,
    queueKey,
    shouldSteer,
    shouldFollowup,
    hasQueuedFollowups,
    isActive,
    authProfileId,
    authProfileIdSource,
    refreshSystemEventPromptBodies,
  } as const;
}

export type PreparedReplyRunAdmission = Extract<
  Awaited<ReturnType<typeof prepareReplyRunAdmission>>,
  { kind: "ready" }
>;
