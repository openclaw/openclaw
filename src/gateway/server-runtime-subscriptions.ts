import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isAgentLifecycleYieldedWaiting } from "../agents/agent-lifecycle-parent-state.js";
import { isDefinitiveRunLifecycle } from "../agents/agent-run-terminal-outcome.js";
import { onBackgroundProcessesChanged } from "../agents/bash-process-registry.js";
import {
  isAuditLedgerEnabled,
  isExecutionIdentityCollectionEnabled,
  resolveAuditMessageMode,
} from "../audit/audit-config.js";
import { createAuditEventRecorder } from "../audit/audit-recorder.js";
import { configureExecutionDecisionWorkSink } from "../audit/execution-decision-work.js";
import { configureExecutionIdentityAdmissionSink } from "../audit/execution-identity-admission.js";
import { configureMessageActionDecisionSink } from "../audit/message-action-decision.js";
import { onTrustedMessageAuditEvent } from "../audit/message-audit-events.js";
import { configureRuntimeActionDecisionSink } from "../audit/runtime-action-decision.js";
import { createChannelAdmissionAudit } from "../channels/message-access/admission-evidence.js";
import { getRuntimeConfig } from "../config/io.js";
import { runWithoutSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import { resolveSessionLifecycleTerminal } from "../config/sessions/session-run-lifecycle-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  type AgentEventRuntimePayload,
  onAgentAuditEvent,
  onAgentRuntimeEvent,
} from "../infra/agent-events.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  getAgentRunContextOwnerStatus,
} from "../infra/agent-run-registry.js";
import { captureAgentRunTerminalPersistence } from "../infra/agent-run-terminal-writes.js";
import { onDevicePairingPreferenceChanges } from "../infra/device-pairing-worker.js";
import { onTrustedToolExecutionEvent } from "../infra/diagnostic-events.js";
import { heartbeatNotifications } from "../infra/heartbeat-events.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import {
  onGatewaySuspendAdmissionChange,
  retainGatewayRootWorkAdmissionContinuation,
  runWithRetainedGatewayRootWork,
} from "../process/gateway-work-admission.js";
import { wakeSessionControllerMailboxes } from "../sessions/session-controller.mailbox.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  setRpcSourceTerminalProjection,
  type RpcSourceRef,
} from "../sessions/session-controller.rpc-sources.js";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import {
  onSessionIdentityMutation,
  onSessionLifecycleEvent,
  type SessionLifecycleEvent,
} from "../sessions/session-lifecycle-events.js";
import { onInternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import {
  isProviderRefusalNoticeText,
  resolvePublicLifecycleErrorNotice,
} from "../shared/assistant-error-format.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import {
  createLazyPromiseLoader,
  createLazyRuntimeModule,
  createLazyRuntimeSurface,
} from "../shared/lazy-runtime.js";
import { openClawStateDatabaseCache } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { onUserProfilesChanged } from "../state/user-profile-events.js";
import { readUserProfileIdentity } from "../state/user-profile-list.js";
import { isRequestedChatStop } from "./chat-abort-diagnostics.js";
import {
  bindChatAbortTerminalDispatch,
  captureChatAbortRegistrationGuard,
  isCurrentChatAbortTerminalDispatch,
  markChatAbortTerminalOutcome,
  type ChatAbortTerminalDispatch,
  waitForUserStopPersistence,
} from "./chat-abort-lifecycle-internal.js";
import { bumpGatewayAccessRevision } from "./gateway-access-revision.js";
import { projectLifecycleChatErrorDetail } from "./server-chat-error-kind.js";
import { resolveVisibleActiveSessionRunState } from "./server-methods/session-active-runs.js";
import { publishUserPreferencesChanged } from "./server-methods/user-preference-events.js";
import { dispatchEventHandler } from "./server-runtime-event-dispatch.js";
import type { GatewayEventSubscriptionParams } from "./server-runtime-subscriptions.types.js";
import { createGatewayTerminalTracking } from "./server-runtime-terminal-tracking.js";
import { createSessionActivitySummaries } from "./session-activity-summaries.js";
import { broadcastSessionActivitySummary } from "./session-activity-summary-events.js";
import { createSessionCompanion } from "./session-companion.js";
import { createSessionLifecyclePersistenceOwner } from "./session-lifecycle-persistence-owner.js";
import { createSessionObserverEventSink } from "./session-observer-events.js";
import { sessionObserverScopeKey } from "./session-observer-model.js";
import { createSessionObserver } from "./session-observer.js";
import {
  tryResolveRunLookupAgentId,
  tryResolveSessionCompatibilityOwnerAgentId,
  resolveSessionEventAgentScope,
} from "./session-request-agent.js";
import {
  captureIncognitoEventOwner,
  type IncognitoEventOwner,
} from "./session-row-projection-access.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { captureRuntimeSessionTarget } from "./session-runtime-scope.js";

function matchesAgentSession(
  event: { sessionId?: string } | undefined,
  sessionId: string | undefined,
) {
  return !event?.sessionId || event.sessionId === sessionId;
}

export function startGatewayEventSubscriptions(params: GatewayEventSubscriptionParams) {
  const getScopedRpcSource = (runId: string) =>
    getRpcSourceForGateway(runId, params.resolveGatewayContext);
  const sessionEventPublication = {
    sessionEventSubscribers: params.sessionEventSubscribers,
    sessionMessageSubscribers: params.sessionMessageSubscribers,
    getSessionRowProjection: params.getSessionRowProjection,
    resolveGatewayContext: params.resolveGatewayContext,
    broadcast: (...args: Parameters<typeof params.broadcast>) =>
      runWithMainThreadTask("gateway:session-event", () => params.broadcast(...args), "publish"),
    broadcastToConnIds: (...args: Parameters<typeof params.broadcastToConnIds>) =>
      runWithMainThreadTask(
        "gateway:session-event",
        () => params.broadcastToConnIds(...args),
        "publish",
      ),
  };
  const auditRecorder = createAuditEventRecorder({
    getConfig: getRuntimeConfig,
    scheduler: params.scheduler,
  });
  const clearAuditSinks = [
    configureExecutionIdentityAdmissionSink(auditRecorder.recordExecutionIdentity),
    configureExecutionDecisionWorkSink(auditRecorder.recordExecutionDecisionWork),
    configureMessageActionDecisionSink(auditRecorder.recordExecutionDecision),
    configureRuntimeActionDecisionSink(auditRecorder.recordExecutionDecision),
  ];
  const channelAdmissionAudit = createChannelAdmissionAudit({
    enabled: isExecutionIdentityCollectionEnabled(getRuntimeConfig()),
    decisionSink: auditRecorder.recordExecutionDecision,
  });
  let auditPolicyClosed = false;
  let unsubscribeMessageAuditEvents: (() => void) | undefined;
  const reconcileAuditPolicy = (config: OpenClawConfig) => {
    if (auditPolicyClosed) {
      return;
    }
    channelAdmissionAudit.configure(isExecutionIdentityCollectionEnabled(config));
    if (isAuditLedgerEnabled(config) && resolveAuditMessageMode(config) !== "off") {
      unsubscribeMessageAuditEvents ??= onTrustedMessageAuditEvent(auditRecorder.recordMessage);
    } else {
      unsubscribeMessageAuditEvents?.();
      unsubscribeMessageAuditEvents = undefined;
    }
  };
  reconcileAuditPolicy(getRuntimeConfig());
  const publishActivity = (target: Parameters<typeof broadcastSessionActivitySummary>[0]) => {
    if (auditPolicyClosed || params.signal.aborted || params.scheduler.signal.aborted) {
      return;
    }
    const publication = runWithRetainedGatewayRootWork(() =>
      runOutsideAsyncWorkScope(() =>
        broadcastSessionActivitySummary(target, sessionEventPublication),
      ),
    ).catch((error: unknown) => params.log.warn("Activity publication failed", { error }));
    agentEventDispatches.add(publication);
    void publication.then(() => agentEventDispatches.delete(publication));
  };
  const sessionActivitySummaries = createSessionActivitySummaries({
    scheduler: params.scheduler,
    getConfig: getRuntimeConfig,
    resolveGatewayContext: params.resolveGatewayContext,
    getSessionRowProjection: params.getSessionRowProjection,
    onChanged: publishActivity,
  });
  const sessionObserver = createSessionObserver({
    onChanged: publishActivity,
    getConfig: getRuntimeConfig,
    getSessionRowProjection: params.getSessionRowProjection,
    subscribers: params.sessionMessageSubscribers,
    sessionEventSubscribers: params.sessionEventSubscribers,
    broadcastToConnIds: params.broadcastToConnIds,
  });
  const unsubscribeObserverEvents = onAgentRuntimeEvent(
    createSessionObserverEventSink(
      sessionObserver,
      (error) => params.log.warn("Session observer event failed", { error }),
      (skipped) =>
        params.log.warn("Session observer skipped progress events while backlogged", { skipped }),
    ),
  );
  const sessionCompanion = createSessionCompanion({
    scheduler: params.scheduler,
    getConfig: getRuntimeConfig,
  });
  let sessionBackgroundStop: Promise<void> | undefined;
  const stopSessionBackgroundWork = (): void => {
    if (!sessionBackgroundStop) {
      unsubscribeObserverEvents();
      sessionCompanion.dispose();
      sessionBackgroundStop = Promise.all([
        sessionObserver.disposeAsync(),
        sessionActivitySummaries.dispose(),
      ]).then(() => undefined);
      void sessionBackgroundStop.catch((error: unknown) => {
        params.log.warn(`session background cleanup failed: ${String(error)}`);
      });
    }
  };
  params.signal.addEventListener("abort", stopSessionBackgroundWork, { once: true });
  if (params.signal.aborted) {
    stopSessionBackgroundWork();
  }
  const unsubscribePrivateAuditEvents = onAgentAuditEvent(auditRecorder.record);
  const unsubscribeToolAuditEvents = onTrustedToolExecutionEvent(auditRecorder.recordTool);
  const sessionLifecyclePersistence = createSessionLifecyclePersistenceOwner();
  params.chatRunState.persistSessionAbort = sessionLifecyclePersistence.persistAbort;
  const agentEventDispatches = new Set<Promise<void>>();
  const eventRowOwners = new WeakMap<
    AgentEventRuntimePayload,
    {
      projection: SessionRowProjection;
      record: ReturnType<SessionRowProjection["capture"]>;
      incognito?: IncognitoEventOwner;
    }
  >();
  const {
    trackedRunIds,
    clearTrackedActiveRun,
    settleTrackedTerminal,
    settleTrackedTerminalEntry,
    trackTrackedRunTerminalPersistence,
  } = createGatewayTerminalTracking({
    getScopedRpcSource,
  });
  const getLifecycleEventRow = (event: AgentEventRuntimePayload) => {
    const owner = eventRowOwners.get(event);
    return owner?.record &&
      owner.projection === params.getSessionRowProjection?.() &&
      owner.projection.isCurrent(owner.record) &&
      (!owner.incognito || matchesAgentSession(event, owner.record.entry?.sessionId))
      ? owner.record
      : undefined;
  };
  const getSessionKeyModule = createLazyRuntimeModule(() => import("./server-session-key.js"));
  const agentEventHandlerLoader = createLazyPromiseLoader(
    () =>
      Promise.all([import("./server-chat.js"), getSessionKeyModule()]).then(
        ([{ createAgentEventHandler }, { resolveSessionForRun }]) =>
          createAgentEventHandler({
            broadcast: params.broadcast,
            broadcastToConnIds: params.broadcastToConnIds,
            nodeHasSessionSubscribers: params.nodeHasSessionSubscribers,
            nodeSendToSession: params.nodeSendToSession,
            agentRunSeq: params.agentRunSeq,
            chatRunState: params.chatRunState,
            resolveSessionKeyForRun: (runId, options) =>
              resolveSessionForRun(runId, {
                ...options,
                projection: params.getSessionRowProjection?.(),
              })?.sessionKey,
            clearAgentRunContext,
            toolEventRecipients: params.toolEventRecipients,
            sessionEventSubscribers: params.sessionEventSubscribers,
            sessionMessageSubscribers: params.sessionMessageSubscribers,
            getSessionRowProjection: params.getSessionRowProjection,
            getIncognitoRowReader: (event) =>
              eventRowOwners.get(event)?.incognito ? () => getLifecycleEventRow(event) : undefined,
            loadGatewaySessionLifecycleSnapshotForEvent: (key, options) => {
              const event = options?.ownerEvent;
              const projection = params.getSessionRowProjection?.();
              const captured = event ? getLifecycleEventRow(event) : undefined;
              if (event ? !captured : projection?.needsMaterialization) {
                return { row: null };
              }
              const scope = resolveSessionEventAgentScope(
                getRuntimeConfig(),
                key,
                options?.agentId,
              );
              if (!scope?.[1]) {
                return { row: null };
              }
              const query = { key, agentId: scope[1] };
              const read = options?.sessionRows;
              const row = !read && !event ? projection?.capture(query) : undefined;
              if (row && !row.materialized && !row.privateSource) {
                return { row: null };
              }
              const prepared = read?.describe(query, captured);
              const record = read ? prepared : (captured ?? row);
              const snapshot = read
                ? prepared
                  ? { row: read.present(prepared), lifecycleRunId: prepared.entry.lifecycleRunId }
                  : { row: null }
                : (projection?.snapshot(query) ?? { row: null });
              return !matchesAgentSession(event, snapshot.row?.sessionId)
                ? { row: null }
                : {
                    ...snapshot,
                    withholdEventFailure:
                      event !== undefined && record?.facts?.pendingFailure(event.runId) === event,
                    ...(record ? { storePath: record.storeTarget.storePath } : {}),
                  };
            },
            persistGatewaySessionLifecycleEventForEvent: sessionLifecyclePersistence.persist,
            updateRunToolErrorSummary: ({ runId, clientRunId, summary }) => {
              for (const candidateRunId of new Set([runId, clientRunId])) {
                const entry = getScopedRpcSource(candidateRunId);
                if (entry) {
                  entry.adapter.toolErrorSummary = summary;
                }
              }
            },
            clearTrackedActiveRun,
            settleTrackedTerminal,
            trackTrackedRunTerminalPersistence,
            delegateChatError: (runId, event, linked) => {
              const entry = getScopedRpcSource(runId);
              const presentation = entry?.adapter.chatFailurePresentation;
              if (presentation?.event === event) {
                return presentation.promise;
              }
              if (linked || !entry || entry.adapter.kind === "agent") {
                return false;
              }
              entry.adapter.chatErrorDispatchOwned = true;
              return true;
            },
            resolveActiveLifecycleGenerationForRun: (runId) => {
              const entry = getScopedRpcSource(runId);
              return entry ? getRpcSourceLifecycleGeneration(entry) : undefined;
            },
            resolveSessionActiveRunState: (session) => {
              const projection = params.getSessionRowProjection?.();
              const defaultAgentId = tryResolveSessionCompatibilityOwnerAgentId(
                getRuntimeConfig(),
                session.requestedKey,
              );
              const agentId = session.agentId ?? defaultAgentId;
              if (!session.storePath || !agentId) {
                return { active: false, runIds: [] };
              }
              return resolveVisibleActiveSessionRunState({
                ...session,
                storePath: session.storePath,
                resolveGatewayContext: params.resolveGatewayContext,
                projectedAgentRunIndex: projection?.state.rowContext.projectedAgentRuns,
                physicalPaths: projection?.physicalPaths,
                defaultAgentId,
              });
            },
          }),
      ),
    { cacheRejections: true },
  );
  const getSessionEvents = createLazyRuntimeModule(() => import("./server-session-events.js"));

  const transcriptPublications = new Map<Promise<false | void>, Promise<boolean>>();
  const getTranscriptUpdateHandler = createLazyRuntimeSurface(
    getSessionEvents,
    ({ createTranscriptUpdateBroadcastHandler }) =>
      createTranscriptUpdateBroadcastHandler(sessionEventPublication),
  );
  const getLifecycleEvents = createLazyRuntimeModule(
    () => import("./server-session-lifecycle-events.js"),
  );
  const getLifecycleEventHandler = createLazyRuntimeSurface(
    getLifecycleEvents,
    ({ createLifecycleEventBroadcastHandler }) =>
      createLifecycleEventBroadcastHandler(sessionEventPublication),
  );

  const isNonLifecycleDeliveryCurrent = () => true;
  const handleAgentEvent = (
    evt: AgentEventRuntimePayload,
    isDeliveryCurrent = isNonLifecycleDeliveryCurrent,
  ) => {
    let failedDispatchCleanup: (() => void) | undefined;
    let terminalPreparation: Promise<void> | undefined;
    let terminalEntries: Map<string, RpcSourceRef> | undefined;
    sessionActivitySummaries.handleEvent(evt);
    auditRecorder.record(evt);
    const lifecyclePhase =
      evt.stream === "lifecycle" && typeof evt.data?.phase === "string"
        ? evt.data.phase
        : undefined;
    if (lifecyclePhase === "start" || lifecyclePhase === "end" || lifecyclePhase === "error") {
      const eventLifecycleGeneration = evt.lifecycleGeneration?.trim();
      const terminal = lifecyclePhase !== "start";
      const definitiveTerminal =
        terminal && isDefinitiveRunLifecycle({ phase: lifecyclePhase, data: evt.data });
      const terminalOwnerCurrent =
        !evt.contextClaimId ||
        (evt.lifecycleGeneration &&
          getAgentRunContextOwnerStatus(evt.runId, evt.contextClaimId, evt.lifecycleGeneration) ===
            "active");
      const chatLink = evt.contextClaimId
        ? undefined
        : params.chatRunState.registry.peek(evt.runId);
      const clientRunId = chatLink?.clientRunId ?? evt.runId;
      const candidateRunIds = trackedRunIds(evt.runId, clientRunId);
      const observedAt = terminal
        ? typeof evt.data.endedAt === "number" && Number.isFinite(evt.data.endedAt)
          ? evt.data.endedAt
          : evt.ts
        : undefined;
      for (const candidateRunId of candidateRunIds) {
        const entry = getScopedRpcSource(candidateRunId);
        const lifecycleGeneration = entry ? getRpcSourceLifecycleGeneration(entry) : undefined;
        if (
          entry &&
          (!eventLifecycleGeneration ||
            !lifecycleGeneration ||
            lifecycleGeneration === eventLifecycleGeneration)
        ) {
          setRpcSourceTerminalProjection(entry, terminal);
          if (!terminal) {
            entry.adapter.sessionLifecycleState = "started";
          }
          entry.adapter.projectSessionTerminalObservedAt = observedAt;
          if (
            definitiveTerminal &&
            terminalOwnerCurrent &&
            !isAgentLifecycleYieldedWaiting(evt.data)
          ) {
            markChatAbortTerminalOutcome(entry);
            entry.adapter.suppressErrorNotice =
              evt.data.suppressErrorNotice === true ? true : undefined;
            if (evt.data.completionSource === "reply-dispatch") {
              entry.adapter.terminalErrorDetail = projectLifecycleChatErrorDetail(evt.data);
            }
          }
          if (terminal) {
            (terminalEntries ??= new Map()).set(candidateRunId, entry);
          }
        }
      }
      {
        const trackedEntry = candidateRunIds
          .map((candidateRunId) => getScopedRpcSource(candidateRunId))
          .find((entry) => entry !== undefined);
        const runContext = getAgentRunContext(evt.runId);
        const trackedIdentity = trackedEntry ? getRpcSourceIdentity(trackedEntry) : undefined;
        const sessionAgentId =
          chatLink?.agentId ?? evt.agentId ?? trackedIdentity?.agentId ?? runContext?.agentId;
        const knownSessionKey =
          chatLink?.sessionKey ??
          evt.deliverySessionKey ??
          evt.sessionKey ??
          trackedIdentity?.sessionKey ??
          runContext?.sessionKey;
        if (
          terminal &&
          !knownSessionKey &&
          !sessionAgentId &&
          !runContext &&
          !trackedEntry &&
          !tryResolveRunLookupAgentId(getRuntimeConfig())
        ) {
          return;
        }
        const trackedLifecycleGeneration = trackedEntry
          ? getRpcSourceLifecycleGeneration(trackedEntry)
          : undefined;
        const terminalAuthority =
          evt.contextClaimId && eventLifecycleGeneration
            ? {
                claimId: evt.contextClaimId,
                lifecycleGeneration: eventLifecycleGeneration,
                runId: evt.runId,
              }
            : undefined;
        const trackedOwnerIsCurrent =
          !trackedEntry ||
          !eventLifecycleGeneration ||
          !trackedLifecycleGeneration ||
          trackedLifecycleGeneration === eventLifecycleGeneration;
        const claimIsComplete = !evt.contextClaimId || terminalAuthority !== undefined;
        const canPersistLifecycle =
          (!terminal || definitiveTerminal) &&
          evt.projectSessionLifecycle !== false &&
          trackedOwnerIsCurrent &&
          claimIsComplete;
        const { writeContext, track } = terminal
          ? (evt.terminalPersistence ?? captureAgentRunTerminalPersistence(evt.runId))
          : {};
        const prepareLifecyclePersistence = (sessionKey: string, agentId = sessionAgentId) => {
          const presentation = trackedEntry?.adapter.chatFailurePresentation;
          const terminalStatus = resolveSessionLifecycleTerminal(evt).status;
          if (
            presentation &&
            definitiveTerminal &&
            terminalOwnerCurrent &&
            trackedIdentity?.storePath &&
            getScopedRpcSource(clientRunId) === trackedEntry &&
            getRpcSourceForGateway(
              evt.runId,
              params.resolveGatewayContext,
              captureRuntimeSessionTarget(
                {
                  storePath: trackedIdentity.storePath,
                  physicalPaths: params.getSessionRowProjection?.()?.physicalPaths,
                },
                { sessionKey, agentId },
              ),
            ) === trackedEntry &&
            (terminalStatus === "failed" || terminalStatus === "timeout") &&
            evt.data.suppressErrorNotice !== true &&
            evt.data.errorKind !== "state_contention" &&
            resolvePublicLifecycleErrorNotice(evt.data)?.source !== "policy" &&
            ![evt.data.error, evt.data.errorNotice].some(
              (text) => typeof text === "string" && isProviderRefusalNoticeText(text),
            )
          ) {
            presentation.event = evt;
          }
          const terminalEntry =
            terminalEntries?.get(evt.runId) ?? terminalEntries?.get(clientRunId);
          const persistence = sessionLifecyclePersistence.observe({
            stopRequested:
              evt.data.aborted === true &&
              isRequestedChatStop(terminalEntry?.adapter.abortDiagnosticReason),
            queuedCancellation:
              terminalEntries?.get(evt.runId)?.adapter.sessionLifecycleState ===
                "cancelled-while-queued" && evt.data.startedAt === undefined,
            sessionKey,
            ...(agentId ? { agentId } : {}),
            event: evt,
            ...(terminalAuthority ? { authority: terminalAuthority } : {}),
            ...(writeContext ? { writeContext } : {}),
            ...(clientRunId !== evt.runId ? { clientRunId } : {}),
          });
          if (!terminal) {
            void persistence.catch((error: unknown) => {
              params.log.warn("Start session persistence failed", { runId: evt.runId, error });
            });
            return persistence;
          }
          if (terminalAuthority) {
            const clearTerminalAuthority = () =>
              clearAgentRunContext(
                terminalAuthority.runId,
                terminalAuthority.lifecycleGeneration,
                terminalAuthority.claimId,
              );
            failedDispatchCleanup = () => {
              void persistence.then(clearTerminalAuthority, clearTerminalAuthority);
            };
          }
          clearTrackedActiveRun({ runId: evt.runId, clientRunId });
          const tracked = trackTrackedRunTerminalPersistence({
            runId: evt.runId,
            clientRunId,
            persistence,
          });
          const userStop = evt.data.aborted === true && evt.data.stopReason === "stop";
          if (!tracked || userStop) {
            void (userStop ? waitForUserStopPersistence(persistence) : persistence).catch(
              (error: unknown) => {
                params.log.warn("Terminal session persistence failed", { runId: evt.runId, error });
              },
            );
          }
          return persistence;
        };
        if (canPersistLifecycle) {
          if (knownSessionKey) {
            const persistence = prepareLifecyclePersistence(knownSessionKey);
            track?.(persistence);
          } else if (terminal) {
            terminalPreparation = getSessionKeyModule().then(async ({ resolveSessionForRun }) => {
              const selected = resolveSessionForRun(evt.runId, {
                agentId: sessionAgentId,
                projection: params.getSessionRowProjection?.(),
              });
              if (selected && isDeliveryCurrent()) {
                await prepareLifecyclePersistence(selected.sessionKey, selected.agentId);
              }
            });
            track?.(terminalPreparation);
          }
        }
      }
    }
    const terminalDispatch: Pick<ChatAbortTerminalDispatch, "failure"> | undefined = terminalEntries
      ? {}
      : undefined;
    // Lifecycle publication outlives input admission. A retired model event may
    // be dropped, but a terminal event still has to settle its run.
    const sender = eventRowOwners.get(evt)?.incognito;
    const deliver = () =>
      dispatchEventHandler<AgentEventRuntimePayload>({
        loadHandler: terminalPreparation
          ? () => terminalPreparation.then(agentEventHandlerLoader.load)
          : agentEventHandlerLoader.load,
        isDeliveryCurrent:
          lifecyclePhase === "model" && sender
            ? () => isDeliveryCurrent() && Boolean(getLifecycleEventRow(evt))
            : isDeliveryCurrent,
        event: evt,
        log: params.log,
        failureMessage: "Agent event dispatch failed",
        context: { runId: evt.runId, stream: evt.stream },
        onFailure:
          lifecyclePhase === "end" || lifecyclePhase === "error"
            ? (error) => {
                if (terminalDispatch) {
                  terminalDispatch.failure = { error };
                  for (const [runId, entry] of terminalEntries ?? []) {
                    if (
                      isCurrentChatAbortTerminalDispatch(entry, terminalDispatch) &&
                      entry.adapter.projectSessionTerminalPending === true &&
                      !entry.adapter.projectSessionTerminalPersistence
                    ) {
                      settleTrackedTerminalEntry(runId, entry, false, error);
                    }
                  }
                }
                failedDispatchCleanup?.();
              }
            : undefined,
      });
    const dispatch = sender ? runWithoutSessionActorStorage(deliver) : deliver();
    bindChatAbortTerminalDispatch(
      terminalEntries ? [...terminalEntries.values()] : undefined,
      dispatch,
      terminalDispatch,
    );
    agentEventDispatches.add(dispatch);
    void dispatch.then(() => agentEventDispatches.delete(dispatch));
  };
  const unsubscribeAgentEvents = onAgentRuntimeEvent(handleAgentEvent, (evt) => {
    if (evt.stream !== "lifecycle") {
      return isNonLifecycleDeliveryCurrent;
    }
    const runId = evt.runId;
    const chatLink = params.chatRunState.registry.peek(runId);
    const projection = params.getSessionRowProjection?.();
    if (projection) {
      const link = evt.contextClaimId ? undefined : chatLink;
      const run = getAgentRunContext(evt.runId);
      const key =
        link?.sessionKey ??
        evt.deliverySessionKey ??
        normalizeOptionalString(evt.sessionKey) ??
        run?.sessionKey;
      const cfg = getRuntimeConfig();
      const agentId = key
        ? resolveSessionEventAgentScope(cfg, key, link?.agentId ?? evt.agentId)?.[1]
        : undefined;
      if (key && agentId) {
        const query = { key, agentId };
        const incognito = captureIncognitoEventOwner(cfg, projection, query);
        eventRowOwners.set(evt, {
          projection,
          record: incognito ? incognito.record : projection.capture(query),
          incognito,
        });
      }
    }
    const isRegistrationCurrent = captureChatAbortRegistrationGuard(
      trackedRunIds(runId, chatLink?.clientRunId ?? runId).map((candidateRunId) => ({
        runId: candidateRunId,
        entry: getScopedRpcSource(candidateRunId),
      })),
    );
    return () => {
      const link = params.chatRunState.registry.peek(runId);
      const linkCurrent = !link || link === chatLink || (!chatLink && evt.data.phase === "start");
      return evt.runId === runId && linkCurrent && isRegistrationCurrent();
    };
  });
  const agentUnsub = async () => {
    auditPolicyClosed = true;
    unsubscribeAgentEvents();
    params.signal.removeEventListener("abort", stopSessionBackgroundWork);
    stopSessionBackgroundWork();
    await sessionBackgroundStop;
    unsubscribePrivateAuditEvents();
    unsubscribeToolAuditEvents();
    unsubscribeMessageAuditEvents?.();
    clearAuditSinks.forEach((clear) => clear());
    channelAdmissionAudit.close();
    await Promise.allSettled(agentEventDispatches);
    await agentEventHandlerLoader
      .peek()
      ?.then((handler) => handler.dispose())
      .catch(() => undefined);
    await sessionLifecyclePersistence.drain();
    while (agentEventDispatches.size > 0) {
      await Promise.allSettled(agentEventDispatches);
    }
    await auditRecorder.stop();
  };

  heartbeatNotifications.onEvent = (evt) => {
    params.broadcast("heartbeat", evt, { dropIfSlow: true });
  };

  const transcriptUnsub = onInternalSessionTranscriptUpdate((evt) => {
    if (evt.modelPromptProjectionOnly) {
      return;
    }
    const releaseRoot = retainGatewayRootWorkAdmissionContinuation();
    const agentHandler = agentEventHandlerLoader.peek();
    const sourcePublication = agentHandler ? createDeferredCore<boolean>() : undefined;
    let handedOff = false;
    const dispatch = runInDetachedAsyncContext(() =>
      dispatchEventHandler({
        loadHandler: async () => {
          if (agentHandler && sourcePublication) {
            await agentHandler.then(
              (handler) => handler.retireTranscript(evt, sourcePublication.promise),
              () => undefined,
            );
          }
          const handler = await getTranscriptUpdateHandler();
          return (event) => {
            const task = handler(event);
            let publication = transcriptPublications.get(task);
            if (!publication) {
              publication = task.then(
                (result) => result !== false,
                (error: unknown) => {
                  params.log.warn("Transcript update dispatch failed", {
                    sessionKey: event.sessionKey,
                    error,
                  });
                  return false;
                },
              );
              transcriptPublications.set(task, publication);
              const settled = publication.then(() => undefined);
              agentEventDispatches.add(settled);
              void settled.then(() => {
                transcriptPublications.delete(task);
                agentEventDispatches.delete(settled);
              });
            }
            handedOff = true;
            void publication.then((published) => {
              sourcePublication?.resolve(published);
              releaseRoot?.();
            });
          };
        },
        event: evt,
        log: params.log,
        failureMessage: "Transcript update dispatch failed",
        context: { sessionKey: evt.sessionKey },
      }),
    );
    agentEventDispatches.add(dispatch);
    void dispatch.then(() => {
      if (!handedOff) {
        sourcePublication?.resolve(false);
        releaseRoot?.();
      }
      agentEventDispatches.delete(dispatch);
    });
  });

  const unsubscribeSessionIdentity = onSessionIdentityMutation(() => bumpGatewayAccessRevision());
  const statePath = resolveOpenClawStateSqlitePath();
  const unsubscribeDevicePairingPreferences = onDevicePairingPreferenceChanges((event) => {
    if (
      params.signal.aborted ||
      openClawStateDatabaseCache.getKnownOpenClawStateDatabaseIdentity(statePath)?.key !==
        event.databaseKey
    ) {
      return;
    }
    const context = params.resolveGatewayContext?.();
    if (!context) {
      return;
    }
    for (const change of event.changes) {
      if (readUserProfileIdentity(change.profileId, { path: statePath })) {
        publishUserPreferencesChanged(
          context,
          change.profileId,
          change.keys,
          event.removedDeviceIds,
        );
      }
    }
  });
  const unsubscribeProfileChanges = onUserProfilesChanged(() => {
    params.refreshConnectedUserProfiles();
    params.broadcastToConnIds(
      "sessions.changed",
      { reason: "profile-identity" },
      params.sessionEventSubscribers.getAll(),
    );
  });
  const dispatchLifecycle = (event: SessionLifecycleEvent, failureMessage: string) => {
    wakeSessionControllerMailboxes(event.sessionKey);
    const cfg = getRuntimeConfig();
    const agentId = resolveSessionEventAgentScope(
      cfg,
      event.sessionKey,
      normalizeOptionalString(event.agentId),
      true,
    )?.[1];
    const incognito =
      agentId && event.reason !== "delete"
        ? captureIncognitoEventOwner(cfg, params.getSessionRowProjection?.(), {
            key: event.sessionKey,
            agentId,
          })
        : undefined;
    const dispatch = runWithoutSessionActorStorage(() =>
      dispatchEventHandler<SessionLifecycleEvent>({
        loadHandler: async () => {
          const handler = await getLifecycleEventHandler();
          return (evt) => handler(evt, incognito);
        },
        event,
        log: params.log,
        failureMessage,
        context: { sessionKey: event.sessionKey },
      }),
    );
    agentEventDispatches.add(dispatch);
    void dispatch.then(() => agentEventDispatches.delete(dispatch));
  };
  const unsubscribeLifecycle = onSessionLifecycleEvent((evt) => {
    sessionActivitySummaries.handleLifecycle(evt);
    if (evt.reason === "progress-card-reset" && evt.agentId) {
      params.broadcast(
        "progressCard.changed",
        { sessionKey: sessionObserverScopeKey(evt.sessionKey, evt.agentId), revision: null },
        { sessionKeys: [evt.sessionKey], agentId: evt.agentId },
      );
      return;
    }
    dispatchLifecycle(evt, "Lifecycle event dispatch failed");
  });
  const unsubscribeSuspension = onGatewaySuspendAdmissionChange((phase) => {
    params.broadcast("gateway.suspension", { phase });
  });
  const unsubscribeProcesses = onBackgroundProcessesChanged((target) => {
    if (!params.signal.aborted) {
      const { sessionKey: key, agentId } = target;
      params.broadcast("sessions.processes.changed", target, {
        sessionKeys: [key],
        agentId,
        dropIfSlow: true,
      });
      const { baseSessionKey, runId } = parseCronRunScopeSuffix(key);
      if (baseSessionKey && runId) {
        const unrecorded =
          agentId !== undefined &&
          params.getSessionRowProjection?.()?.isConfirmedAbsent({ key, agentId });
        params.broadcast(
          "sessions.processes.changed",
          { ...target, sessionKey: baseSessionKey },
          {
            sessionKeys: unrecorded ? [baseSessionKey] : [key, baseSessionKey],
            agentId,
            dropIfSlow: true,
          },
        );
      }
      dispatchLifecycle(
        { ...target, reason: "background-processes", scope: "runtime" },
        "Background process row dispatch failed",
      );
    }
  });

  return {
    channelAdmissionAudit,
    reconcileAuditPolicy,
    sessionActivitySummaries,
    sessionCompanion,
    sessionObserver,
    agentUnsub,
    transcriptUnsub,
    lifecycleUnsub() {
      unsubscribeProcesses();
      unsubscribeSessionIdentity();
      unsubscribeDevicePairingPreferences();
      unsubscribeSuspension();
      unsubscribeProfileChanges();
      unsubscribeLifecycle();
    },
  };
}
