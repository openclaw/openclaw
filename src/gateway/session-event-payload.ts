import { sessionEntryForkedFromParent } from "../config/sessions/session-entry-lineage.js";
import { isStaleLifecycleEventForSession } from "../config/sessions/session-run-lifecycle-projection.js";
import type { AgentEventRuntimePayload } from "../infra/agent-events.js";
import type { VisibleActiveSessionRunState } from "./server-methods/shared-types.js";
import { deriveGatewaySessionLifecycleProjectionPatch } from "./session-lifecycle-projection.js";
import type { GatewaySessionRow } from "./session-utils.js";

export function buildGatewaySessionSnapshot(params: {
  sessionRow: GatewaySessionRow | null | undefined;
  agentId?: string;
  lifecycle?: boolean;
  /** Only for single-recipient history replies to a legacy client. */
  includeLegacyPins?: boolean;
  event?: AgentEventRuntimePayload;
  withholdEventFailure?: boolean;
  lifecycleRunId?: string;
  label?: string;
  displayName?: string;
  parentSessionKey?: string;
  activeRunState?: VisibleActiveSessionRunState | null;
  status?: GatewaySessionRow["status"];
}): Record<string, unknown> {
  const { event, sessionRow: storedRow } = params;
  if (!storedRow) {
    return {};
  }
  const lifecycleRow = event
    ? { ...storedRow, updatedAt: storedRow.updatedAt ?? undefined }
    : undefined;
  const patch =
    event &&
    !isStaleLifecycleEventForSession({
      owningSessionId: event.sessionId,
      currentSessionId: storedRow.sessionId,
      eventRunId: event.runId,
      currentRunId: params.lifecycleRunId,
      eventStartedAt: event.data?.startedAt,
      currentStartedAt: storedRow.startedAt,
    })
      ? deriveGatewaySessionLifecycleProjectionPatch({ entry: lifecycleRow, event })
      : {};
  if (event?.preserveSessionActivity) {
    delete patch.updatedAt;
  }
  if (patch.lastRunError && params.withholdEventFailure) {
    patch.lastRunError = undefined;
  }
  const sessionRow = { ...storedRow, ...patch };
  if (params.activeRunState) {
    sessionRow.queuedCollectorRunId = params.activeRunState.queuedCollectorRunId;
  }
  // Session events are shared; a metadata update must not overwrite a recipient’s personal pins.
  if (!params.includeLegacyPins) {
    delete sessionRow.pinned;
    delete sessionRow.pinnedAt;
  }
  for (const key of ["thinkingLevels", "thinkingOptions", "thinkingDefault"] as const) {
    delete sessionRow[key];
  }
  if (params.lifecycle && sessionRow.totalTokensFresh !== true) {
    delete sessionRow.totalTokens;
    delete sessionRow.totalTokensFresh;
    delete sessionRow.contextTokens;
    delete sessionRow.estimatedCostUsd;
  }
  // Accepted terminal events outrank retained cleanup liveness; otherwise the
  // active owner, not a stale persisted row, supplies current run status.
  const activeStatus = params.activeRunState?.active
    ? (params.activeRunState.status ?? "running")
    : undefined;
  const status = params.status ?? patch.status ?? activeStatus;
  // Picker metadata belongs to catalog-backed list/patch responses; emitting a
  // reconstructed subset here would replace richer client state. Null tombstones
  // and false flags clear subscribed metadata during reconciliation.
  const omitUnscopedGlobalGoal = sessionRow.key === "global" && !params.agentId;
  const omitUnscopedSwarm =
    (sessionRow.key === "global" || sessionRow.key === "unknown") && !params.agentId;
  const eventFields: Record<string, unknown> = {
    // Reserve wire order; attach the row after copying defined event fields into it.
    session: undefined,
    updatedAt: sessionRow.updatedAt ?? undefined,
    sessionId: sessionRow.sessionId,
    createdActor: sessionRow.createdActor ?? null,
    owner: sessionRow.owner ?? null,
    participants: sessionRow.participants ?? [],
    participantCount: sessionRow.participantCount ?? 0,
    kind: sessionRow.kind,
    visibility: sessionRow.visibility,
    channel: sessionRow.channel,
    subject: sessionRow.subject,
    groupChannel: sessionRow.groupChannel,
    space: sessionRow.space,
    chatType: sessionRow.chatType,
    origin: sessionRow.origin,
    archived: sessionRow.archived ?? false,
    archivedAt: sessionRow.archivedAt ?? null,
    archivedBy: sessionRow.archivedBy ?? null,
    archiveReason: sessionRow.archiveReason ?? null,
    // Reserve the original wire slots; the shared producer never supplies a personal value.
    pinned: params.includeLegacyPins ? (sessionRow.pinned ?? false) : undefined,
    sidebarRoot: sessionRow.sidebarRoot ?? false,
    pinnedAt: params.includeLegacyPins ? (sessionRow.pinnedAt ?? null) : undefined,
    snoozedUntil: sessionRow.snoozedUntil ?? null,
    snoozedAt: sessionRow.snoozedAt ?? null,
    unread: sessionRow.unread ?? false,
    lastReadAt: sessionRow.lastReadAt,
    markedUnreadAt: sessionRow.markedUnreadAt ?? null,
    agentStatus: sessionRow.agentStatus ?? null,
    observerDigest: sessionRow.observerDigest ?? null,
    ...(sessionRow.activitySummary ? { activitySummary: sessionRow.activitySummary } : {}),
    lastActivityAt: sessionRow.lastActivityAt,
    spawnedBy: sessionRow.spawnedBy,
    controlOwnerSessionKey: sessionRow.controlOwnerSessionKey ?? null,
    swarmGroupId: sessionRow.swarmGroupId,
    queuedCollectorRunId: sessionRow.queuedCollectorRunId,
    ...(!Object.hasOwn(sessionRow, "swarm") || omitUnscopedSwarm
      ? {}
      : {
          swarm: sessionRow.swarm
            ? {
                ...sessionRow.swarm,
                groups: sessionRow.swarm.groups.map(({ children: _children, ...counts }) => counts),
              }
            : null,
        }),
    spawnedWorkspaceDir: sessionRow.spawnedWorkspaceDir,
    spawnedCwd: sessionRow.spawnedCwd,
    deviceFolder: sessionRow.deviceFolder ?? null,
    permissionMode: sessionRow.permissionMode ?? null,
    communication: sessionRow.communication ?? null,
    effectiveCommunication: sessionRow.effectiveCommunication,
    permissionModePending: sessionRow.permissionModePending ?? false,
    ...(sessionRow.permissionMode !== undefined && sessionRow.sessionRoot !== undefined
      ? { sessionRoot: sessionRow.sessionRoot }
      : {}),
    forkedFromParent: sessionEntryForkedFromParent(sessionRow) ? true : undefined,
    spawnDepth: sessionRow.spawnDepth,
    subagentRole: sessionRow.subagentRole,
    subagentControlScope: sessionRow.subagentControlScope,
    createdVia: sessionRow.createdVia,
    createdAt: sessionRow.createdAt,
    forkSource: sessionRow.forkSource,
    previousSessionId: sessionRow.previousSessionId,
    label: params.label ?? sessionRow.label ?? null,
    autoLabel: sessionRow.autoLabel ?? null,
    icon: sessionRow.icon ?? null,
    color: sessionRow.color ?? null,
    channelAvatarUrl: sessionRow.channelAvatarUrl ?? null,
    category: sessionRow.category ?? null,
    boardPresentation: sessionRow.boardPresentation ?? null,
    displayName: params.displayName ?? sessionRow.displayName ?? null,
    titlePending: sessionRow.titlePending ?? false,
    lastAssistantMessage: sessionRow.lastAssistantMessage ?? null,
    deliveryContext: sessionRow.deliveryContext,
    parentSessionKey: params.parentSessionKey ?? sessionRow.parentSessionKey,
    childSessions: sessionRow.childSessions,
    thinkingLevel: sessionRow.thinkingLevel ?? null,
    cyberAccessProgram: sessionRow.cyberAccessProgram ?? null,
    fastMode: sessionRow.fastMode,
    effectiveFastMode: sessionRow.effectiveFastMode,
    effectiveFastModeSource: sessionRow.effectiveFastModeSource,
    fastAutoOnSeconds: sessionRow.fastAutoOnSeconds,
    toolOverrides: sessionRow.toolOverrides ?? null,
    verboseLevel: sessionRow.verboseLevel,
    traceLevel: sessionRow.traceLevel,
    reasoningLevel: sessionRow.reasoningLevel,
    reasoningDefault: sessionRow.reasoningDefault,
    elevatedLevel: sessionRow.elevatedLevel,
    sendPolicy: sessionRow.sendPolicy,
    systemSent: sessionRow.systemSent,
    abortedLastRun: sessionRow.abortedLastRun,
    inputTokens: sessionRow.inputTokens,
    outputTokens: sessionRow.outputTokens,
    usageReport: sessionRow.usageReport,
    lastChannel: sessionRow.lastChannel,
    lastTo: sessionRow.lastTo,
    lastAccountId: sessionRow.lastAccountId,
    lastThreadId: sessionRow.lastThreadId,
    totalTokens: sessionRow.totalTokens,
    totalTokensFresh: sessionRow.totalTokensFresh,
    ...(omitUnscopedGlobalGoal ? {} : { goal: sessionRow.goal ?? null }),
    contextTokens: sessionRow.contextTokens,
    contextBudgetStatus: sessionRow.contextBudgetStatus ?? null,
    estimatedCostUsd: sessionRow.estimatedCostUsd,
    responseUsage: sessionRow.responseUsage,
    effectiveResponseUsage: sessionRow.effectiveResponseUsage,
    modelProvider: sessionRow.modelProvider,
    model: sessionRow.model,
    modelDisplayName: sessionRow.modelDisplayName ?? null,
    activeModelProvider: sessionRow.activeModelProvider ?? null,
    activeModel: sessionRow.activeModel ?? null,
    modelOverrideSource: sessionRow.modelOverrideSource,
    agentRuntime: sessionRow.agentRuntime,
    runtimeSelectionLocked: sessionRow.runtimeSelectionLocked,
    status: status ?? sessionRow.status,
    lastRunError: sessionRow.lastRunError ?? null,
    suppressErrorNotice: sessionRow.suppressErrorNotice ?? false,
    providerReview: sessionRow.providerReview ?? null,
    lastRunId: sessionRow.lastRunId ?? null,
    hasAutomation: sessionRow.hasAutomation ?? false,
    backgroundProcessCount: sessionRow.backgroundProcessCount ?? null,
    waitingForBackgroundProcess: sessionRow.waitingForBackgroundProcess ?? null,
    yieldWaitReasons: sessionRow.yieldWaitReasons ?? null,
    ...(params.activeRunState == null
      ? {}
      : {
          hasActiveRun: params.activeRunState.active,
          // Presence means an exact set; null clears IDs when only liveness is known.
          activeRunIds: params.activeRunState.runIds ?? null,
        }),
    startedAt: sessionRow.startedAt,
    endedAt: sessionRow.endedAt ?? null,
    runtimeMs: sessionRow.runtimeMs ?? null,
    pluginExtensions: sessionRow.pluginExtensions,
  };
  if (params.lifecycle) {
    // Lifecycle snapshots cannot replace selection metadata or clear an active fallback.
    for (const field of [
      "modelProvider",
      "model",
      "modelDisplayName",
      "activeModelProvider",
      "activeModel",
      "modelOverrideSource",
      "agentRuntime",
      "runtimeSelectionLocked",
    ] as const) {
      delete sessionRow[field];
      delete eventFields[field];
    }
  }
  const session: Record<string, unknown> = sessionRow;
  for (const key in eventFields) {
    const value = eventFields[key];
    if (value !== undefined) {
      session[key] = value;
    }
  }
  if (sessionRow.key === "global" && !params.agentId) {
    delete session.goal;
  }
  if ((sessionRow.key === "global" || sessionRow.key === "unknown") && !params.agentId) {
    delete session.swarm;
  }
  eventFields.session = session;
  eventFields.subagentRunState = sessionRow.subagentRunState;
  eventFields.hasActiveSubagentRun = sessionRow.hasActiveSubagentRun;
  return eventFields;
}
