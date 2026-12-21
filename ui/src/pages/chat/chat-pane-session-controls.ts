import type { ChatBackgroundResult } from "../../../../packages/gateway-protocol/src/schema/chat-background.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { hasOperatorReadAccess, invitedSessionAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { registerModelControlsEnglish } from "../../i18n/locales/en-model-controls.ts";
import { invalidateChatMetadataStore } from "../../lib/chat/chat-metadata-cache.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayCapabilityAdvertised } from "../../lib/gateway-methods.ts";
import {
  readSessionMethodAccess,
  readSessionMethodScopeAccess,
  type SessionMethodAccess,
} from "../../lib/session-method-access.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import type { SessionPatch } from "../../lib/sessions/index.ts";
import {
  scopedAgentListParamsForSession,
  scopedAgentParamsForSession,
} from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  isSubagentSessionKey,
} from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import {
  chatBackgroundRuns,
  getAcceptedChatHistorySession,
  isChatSessionProvenAbsent,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { ChatPaneModelControl } from "./chat-pane-model-control.tsx";
import { mutateChatPendingInput } from "./chat-pending-inputs.ts";
import { readChatSessionActionAccess } from "./chat-session-action-access.ts";
import { switchChatModel, switchChatSetting } from "./chat-session.ts";
import { patchChatSessionSettings } from "./chat-settings-patches.ts";
import type { ChatState } from "./chat-state-contract.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import {
  readChatModelCatalogState,
  refreshChatModelCatalogOnDemand,
} from "./chat-state-refresh.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import type { ChatProps } from "./chat-view.tsx";
import {
  prefetchChatModelAccounts,
  renderChatModelAccountControl,
} from "./components/chat-model-account-control.ts";
import type { ChatPermissionPickerProps } from "./components/chat-permission-picker.tsx";
import { activeQueuedMessageEdit } from "./queued-message-edit.ts";
import { chatStopScope } from "./run-lifecycle.ts";
import { readChatSessionSnapshot } from "./session-message-cache.ts";

registerModelControlsEnglish();

type SessionActionAccess = ReturnType<typeof readChatSessionActionAccess>;
type SessionAction = keyof SessionActionAccess;
type SessionActionCallbacks = Pick<
  ChatProps,
  | "onAbort"
  | "onCompact"
  | "onForkMessage"
  | "onRewindMessage"
  | "onQueueCopy"
  | "backgroundRuns"
  | "onRunInBackground"
  | "onStopBackground"
>;

type PendingPermissionChange = {
  expectedSessionId?: string;
  nextMode: ChatPermissionPickerProps["mode"];
  ownsSelection: () => boolean;
  retainWhileCurrent?: () => boolean;
};

type PermissionSelection = {
  pending: PendingPermissionChange | undefined;
  outcome: symbol | undefined;
};

const permissionSelections = new WeakMap<ChatPageHost, Map<string, PermissionSelection>>();

export function createChatPaneQueuedEditProps(
  state: ChatPageHost,
  sessionParticipationBlocked: boolean,
): NonNullable<ChatProps["queuedEdit"]> {
  const edit = activeQueuedMessageEdit(state);
  return {
    editingId: edit?.id ?? null,
    editingText: edit?.draftText,
    editingMentions: edit?.mentions,
    source: edit?.source,
    onEdit: sessionParticipationBlocked ? undefined : state.editQueuedChatMessage,
    onEditChange: sessionParticipationBlocked ? undefined : state.updateQueuedChatMessageEdit,
    onEditSubmit: sessionParticipationBlocked ? undefined : state.submitQueuedChatMessageEdit,
    onCancel: state.cancelQueuedChatMessageEdit,
  };
}

export function readChatPaneMutationAccess(
  snapshot: ApplicationGatewaySnapshot,
  sessionKey: string,
  session?: GatewaySessionRow,
  sessionAbsent = false,
) {
  const scopedPatchAccess = (patch: SessionPatch, missingScopeReasonKey?: string) =>
    readSessionMethodAccess(snapshot, {
      method: "sessions.patch",
      params: { key: sessionKey, ...patch },
      sessionScope: true,
      missingScopeReasonKey,
      session,
    });
  return {
    composeScope: readSessionMethodScopeAccess(snapshot.hello?.auth, {
      method: "chat.send",
      requiredScope: "operator.write",
      sessionScope: true,
      session,
      sessionAbsent,
    }),
    model: scopedPatchAccess({ model: null }),
    effort: scopedPatchAccess(
      { thinkingLevel: null },
      "chat.modelControls.thinkingPermissionDenied",
    ),
    contextWindow: readSessionMethodAccess(snapshot, {
      method: "sessions.patch",
      params: { key: sessionKey, contextWindow: null },
    }),
    permission: scopedPatchAccess(
      { permissionMode: "guarded" },
      "chat.permissionControls.changePermissionDenied",
    ),
    unarchive: scopedPatchAccess({ archived: false }),
    pendingInputDismiss: readSessionMethodAccess(snapshot, {
      method: "chat.pendingInputs.dismiss",
      requiredScope: "operator.sessions.write",
      session,
    }),
    pendingInputSteer: readSessionMethodAccess(snapshot, {
      method: "chat.steerNow",
      requiredScope: "operator.write",
      sessionScope: true,
      session,
    }),
  };
}

export function readChatPaneRouteMutationAccess(
  snapshot: ApplicationGatewaySnapshot,
  state: ChatState,
  session?: GatewaySessionRow,
) {
  return readChatPaneMutationAccess(
    snapshot,
    state.sessionKey,
    session,
    !session && isChatSessionProvenAbsent(state),
  );
}

export function createChatPanePendingInputControls(
  access: ReturnType<typeof readChatPaneMutationAccess>,
  session: Pick<GatewaySessionRow, "sharingRole" | "invitedAccess"> | undefined,
  options: { nativeConversation: boolean; participationBlocked: boolean },
) {
  const canParticipate =
    session?.sharingRole !== "viewer" &&
    options.nativeConversation &&
    !options.participationBlocked;
  return {
    canDismissPendingInputs: canParticipate && access.pendingInputDismiss.allowed,
    canSteerNow:
      canParticipate && !invitedSessionAccess(session) && access.pendingInputSteer.allowed,
  };
}

export function renderChatPaneComposerControls(params: {
  state: ChatPageHost;
  selectedSession: GatewaySessionRow | undefined;
  cachedSessionStatePending: boolean;
  agentDefaultModel: string | undefined;
  modelAccess: SessionMethodAccess;
  effortAccess: SessionMethodAccess;
  contextWindowAccess: SessionMethodAccess;
  permissionAccess: SessionMethodAccess;
  canSelectFull: boolean;
  onModelSetup: (provider?: string) => void;
  onProviderSettings?: (provider: string) => void;
  navigate?: ApplicationContext["navigate"];
}): {
  composerControls: Parameters<typeof ChatPaneModelControl>[0] & {
    component: typeof ChatPaneModelControl;
  };
  permissionPicker: ChatPermissionPickerProps;
  openFailureModelPicker?: () => void;
} {
  const {
    state,
    selectedSession,
    cachedSessionStatePending,
    agentDefaultModel,
    modelAccess,
    effortAccess,
    contextWindowAccess,
    permissionAccess,
    canSelectFull,
    onModelSetup,
    onProviderSettings,
    navigate,
  } = params;
  state.accessPreferences?.synchronize();
  const sessionKey = state.sessionKey;
  const preferenceAgentId = scopedAgentListParamsForSession(state, sessionKey).agentId;
  const client = state.client;
  const accountSelection = state.chatAccountSelection;
  const canListAccounts = hasOperatorReadAccess(state.hello?.auth ?? null);
  const connectionIsCurrent = captureChatConnectionOwner(state);
  const agentScope = scopedAgentParamsForSession(state, sessionKey);
  const affectedAgentId = scopedAgentListParamsForSession(state, sessionKey).agentId;
  const expectedSessionId = selectedSession?.sessionId?.trim();
  const permissionScopeKey = JSON.stringify([sessionKey, agentScope.agentId]);
  const selections = permissionSelections.get(state) ?? new Map<string, PermissionSelection>();
  permissionSelections.set(state, selections);
  const selection =
    selections.get(permissionScopeKey) ??
    projectChatFields<PermissionSelection>({ pending: undefined, outcome: undefined }, ["pending"]);
  selections.set(permissionScopeKey, selection);
  const ownsRoute = () =>
    connectionIsCurrent() &&
    state.sessionKey === sessionKey &&
    scopedAgentParamsForSession(state, sessionKey).agentId === agentScope.agentId;
  const ownsSelection = () => {
    const currentSession = selectedChatSessionRow(state);
    return (
      ownsRoute() &&
      Boolean(currentSession) === Boolean(selectedSession) &&
      currentSession?.sessionId === expectedSessionId
    );
  };
  const canPatch = (patch: SessionPatch, targetSessionKey = sessionKey) =>
    areUiSessionKeysEquivalent(targetSessionKey, sessionKey) &&
    ownsSelection() &&
    readSessionMethodAccess(
      {
        client: state.client,
        hello: state.hello,
        phase: state.connected ? "connected" : "offline",
      },
      {
        method: "sessions.patch",
        params: { key: sessionKey, ...patch },
        sessionScope: true,
        session: selectedChatSessionRow(state),
      },
    ).allowed;
  const pendingChange = selection.pending;
  const currentChange =
    pendingChange?.expectedSessionId === expectedSessionId &&
    pendingChange?.ownsSelection() &&
    (!pendingChange.retainWhileCurrent || pendingChange.retainWhileCurrent())
      ? pendingChange
      : undefined;
  const permissionPending = Boolean(
    (currentChange && !currentChange.retainWhileCurrent) || selectedSession?.permissionModePending,
  );
  const updateModel = async (
    model: string,
    target = sessionKey,
    runtime?: string | null,
    defaultModel?: string,
  ) => {
    const changed = await switchChatModel(state, model, target, runtime, defaultModel);
    if (changed && client && ownsRoute() && target === sessionKey && state.chatModelRecording) {
      state.chatModelRecording = undefined;
      invalidateChatMetadataStore(
        client,
        { sessionKey, agentId: resolveChatAgentId(state) ?? undefined },
        undefined,
        "refresh",
        { commandsChanged: false },
      );
    }
    return changed;
  };
  const modelCatalogState = readChatModelCatalogState(state);
  const accessProgramAccess = readSessionMethodAccess(
    { client: state.client, hello: state.hello, phase: state.connected ? "connected" : "offline" },
    {
      method: "sessions.patch",
      params: { key: sessionKey, cyberAccessProgram: null },
      sessionScope: true,
      session: selectedSession,
    },
  );
  const thinkingLevelOverride = state.sessions.think(sessionKey, agentScope.agentId);
  const settingsPreview = state.sessions.settingsPreview(sessionKey, agentScope.agentId);
  const settingsSession =
    thinkingLevelOverride || settingsPreview
      ? {
          ...selectedSession,
          ...(thinkingLevelOverride ? { thinkingLevel: thinkingLevelOverride } : {}),
          ...settingsPreview,
        }
      : selectedSession;
  const acceptedHistory = getAcceptedChatHistorySession(state);
  const hasAcceptedHistory = Boolean(
    acceptedHistory && acceptedHistory.sessionId === expectedSessionId,
  );
  const historyLoading = state.chatLoading && !hasAcceptedHistory;
  const agents = state.readChatAgentsList();
  const savedComposer = readChatSessionSnapshot(state.chatMessagesBySession, state, {
    sessionKey,
  })?.composer;
  const snapshot =
    !cachedSessionStatePending && state.chatModelCatalogInitialized
      ? undefined
      : (savedComposer ?? undefined);
  const permissionSnapshot = cachedSessionStatePending ? savedComposer : undefined;
  const snapshotReason = snapshot ? t("chat.modelControls.refreshingSettings") : undefined;
  const canOpenFailureModelPicker = () =>
    Boolean(
      state.client &&
      !snapshot &&
      !cachedSessionStatePending &&
      !modelCatalogState.retired &&
      selectedChatSessionRow(state)?.modelSelectionLocked !== true &&
      !state.chatModelSwitchPromises[sessionKey] &&
      canPatch({ model: null }),
    );
  return {
    openFailureModelPicker:
      modelAccess.allowed && canOpenFailureModelPicker()
        ? () => {
            if (canOpenFailureModelPicker()) {
              state.chatModelPickerOpenSessionKey = sessionKey;
            }
          }
        : undefined,
    composerControls: {
      component: ChatPaneModelControl,
      model: {
        snapshot,
        modelAuthStatusResult: state.modelAuthStatusResult,
        accountSelection,
        renderAccountSection: (accountModel) =>
          renderChatModelAccountControl({
            owner: state,
            client,
            ownsScope: ownsRoute,
            selection: canListAccounts ? accountSelection : undefined,
            modelAuthStatusResult: state.modelAuthStatusResult,
            model: accountModel,
            disabled:
              !modelAccess.allowed ||
              !state.connected ||
              !accountModel ||
              selectedSession?.modelSelectionLocked === true ||
              historyLoading ||
              state.chatSending ||
              Boolean(state.chatRunId) ||
              state.chatStream !== null ||
              Boolean(state.chatModelSwitchPromises[sessionKey]),
            ownsSelection: () => ownsSelection() && state.chatAccountSelection === accountSelection,
            onSelect: (account) =>
              modelAccess.allowed && canPatch({ model: `${accountModel}@${account.authProfileId}` })
                ? updateModel(`${accountModel}@${account.authProfileId}`)
                : Promise.resolve(false),
            navigate,
          }),
        activeRunId: state.chatRunId,
        agentDefaultModel,
        connected: state.connected,
        gatewayAvailable: Boolean(state.client),
        loading: historyLoading,
        modelCatalog: state.chatModelCatalog,
        modelCatalogState,
        modelOverrides: state.sessions.state.modelOverrides,
        thinkingSession: settingsSession,
        fastModeTarget: settingsSession,
        accessProgramMutationDisabledReason: accessProgramAccess.allowed
          ? undefined
          : accessProgramAccess.reason,
        requestedAccessProgram: settingsSession?.cyberAccessProgram,
        contextWindowTarget: settingsPreview
          ? { ...(selectedSession ?? state.sessionsResult?.defaults), ...settingsPreview }
          : undefined,
        modelSelectionLocked: selectedSession?.modelSelectionLocked === true,
        modelSelectionTarget: state.sessionsResult?.defaults.modelSelectionTarget,
        modelPickerOpen: state.chatModelPickerOpenSessionKey === state.sessionKey,
        modelSwitching: Boolean(state.chatModelSwitchPromises[state.sessionKey]),
        modelSettingsPending: state.sessions.isModelPatchPending(state.sessionKey),
        modelMutationDisabledReason:
          snapshotReason ?? (modelAccess.allowed ? undefined : modelAccess.reason),
        effortMutationDisabledReason:
          snapshotReason ?? (effortAccess.allowed ? undefined : effortAccess.reason),
        contextWindowMutationDisabledReason: contextWindowAccess.allowed
          ? undefined
          : contextWindowAccess.reason,
        sending:
          state.chatSending &&
          state.chatSendingScopeKey ===
            storedChatOutboxScopeKey({
              sessionKey,
              ...(agentScope.agentId ? { agentId: agentScope.agentId } : {}),
            }),
        sessionKey: state.sessionKey,
        selectedSession,
        sessionRowCurrent: !cachedSessionStatePending && !snapshot,
        sessionsResult: state.sessionsResult,
        get stream() {
          return state.chatStream;
        },
        onModelSetup,
        onProviderSettings,
        onAccessProgramSelect: async (next, targetSessionKey) => {
          if (!canPatch({ cyberAccessProgram: next }, targetSessionKey)) {
            return false;
          }
          const confirmed = await switchChatSetting(
            state,
            { kind: "cyberAccessProgram", value: next },
            targetSessionKey,
          );
          if (confirmed && ownsRoute()) {
            try {
              await state.rememberAccessProgram?.(preferenceAgentId ?? "main", next, ownsRoute);
            } catch (error) {
              if (ownsRoute()) {
                showToast({ severity: "error", message: formatUiError(error) });
              }
            }
          }
          return confirmed;
        },
        onFastModeSelect: (next, targetSessionKey) =>
          effortAccess.allowed && canPatch({ fastMode: null }, targetSessionKey)
            ? switchChatSetting(state, { kind: "fastMode", value: next }, targetSessionKey)
            : Promise.resolve(false),
        onContextWindowSelect: (next, targetSessionKey) =>
          contextWindowAccess.allowed && canPatch({ contextWindow: next }, targetSessionKey)
            ? switchChatSetting(state, { kind: "contextWindow", value: next }, targetSessionKey)
            : Promise.resolve(false),
        onModelPickerOpen: () => {
          if (
            canListAccounts &&
            modelAccess.allowed &&
            selectedSession?.modelSelectionLocked !== true
          ) {
            prefetchChatModelAccounts({ owner: state, client, ownsScope: ownsRoute });
          }
          return refreshChatModelCatalogOnDemand(state);
        },
        onModelPickerOpenChange: (open) => {
          state.chatModelPickerOpenSessionKey = open ? state.sessionKey : null;
        },
        onModelSelect: (next, targetSessionKey, agentRuntime) =>
          modelAccess.allowed && canPatch({ model: next, agentRuntime }, targetSessionKey)
            ? updateModel(next, targetSessionKey, agentRuntime, agentDefaultModel)
            : Promise.resolve(false),
        onThinkingSelect: (next, targetSessionKey) =>
          effortAccess.allowed && canPatch({ thinkingLevel: next }, targetSessionKey)
            ? switchChatSetting(state, { kind: "thinkingLevel", value: next }, targetSessionKey)
            : Promise.resolve(false),
      },
    },
    permissionPicker: {
      canSelectFull,
      participant:
        selectedSession?.invitedAccess === "send" &&
        selectedSession.sharingRole !== "owner" &&
        selectedSession.sharingRole !== "admin",
      defaultMode: agents
        ? agents.agents.find((agent) => agent.id === resolveChatAgentId(state))
            ?.defaultPermissionMode
        : savedComposer?.defaultPermissionMode,
      disabled: Boolean(permissionSnapshot) || !permissionAccess.allowed,
      disabledReason: permissionSnapshot
        ? snapshotReason
        : permissionAccess.allowed
          ? undefined
          : permissionAccess.reason,
      mode: currentChange
        ? currentChange.nextMode
        : permissionSnapshot
          ? permissionSnapshot.permissionMode
          : selectedSession?.invitedAccess === "send" &&
              selectedSession.sharingRole !== "owner" &&
              selectedSession.sharingRole !== "admin"
            ? selectedSession.invitedPermission
            : selectedSession?.permissionMode,
      pending: permissionPending,
      appliesNextTurn:
        selectedSession?.hasActiveRun === true &&
        selectedSession.agentRuntime !== undefined &&
        selectedSession.agentRuntime.id !== "openclaw",
      onSelect: async (permissionMode) => {
        const activeChange = selection.pending;
        if (
          !permissionAccess.allowed ||
          !canPatch({ permissionMode }) ||
          selectedSession?.permissionModePending ||
          (activeChange && !activeChange.retainWhileCurrent && activeChange.ownsSelection())
        ) {
          return;
        }
        let change: PendingPermissionChange = {
          expectedSessionId,
          nextMode: permissionMode ?? undefined,
          ownsSelection,
        };
        const outcomeOwner = Symbol(permissionScopeKey);
        selection.outcome = outcomeOwner;
        const ownsOutcome = () => selection.outcome === outcomeOwner;
        selection.pending = change;
        try {
          state.chatError = state.lastError = null;
          const patched = await patchChatSessionSettings(
            state,
            sessionKey,
            { permissionMode },
            { ...agentScope, expectedSessionId, canDispatch: () => canPatch({ permissionMode }) },
          );
          if (!ownsSelection()) {
            return;
          }
          if (!patched) {
            throw new Error("Session capability is unavailable");
          }
          if (patched.listRefreshError && ownsOutcome()) {
            state.setRecoverableChatError(
              t("chat.permissionControls.refreshFailed"),
              patched.listRefreshError,
            );
          }
        } catch (error) {
          if (!ownsRoute() || !ownsOutcome()) {
            return;
          }
          const retainWhileCurrent = state.sessions.capturePermissionObservation(
            sessionKey,
            affectedAgentId,
          );
          const outcome = await state.sessions.reconcileMutation(affectedAgentId);
          if (!ownsSelection() || !ownsOutcome()) {
            return;
          }
          if (outcome.status !== "refreshed") {
            change = { ...change, retainWhileCurrent };
            selection.pending = change;
          }
          state.setRecoverableChatError(t("chat.permissionControls.updateFailed"), error);
        } finally {
          if (ownsOutcome()) {
            selection.outcome = undefined;
          }
          if (selection.pending === change && change.retainWhileCurrent === undefined) {
            selection.pending = undefined;
          }
        }
      },
    },
  };
}

export function createChatPaneSessionActionCallbacks(params: {
  getSnapshot: () => ApplicationGatewaySnapshot;
  state: ChatPageHost;
  sessionParticipationBlocked: boolean;
  onDenied: (reason: string) => void;
  onRewind: (entryId: string) => Promise<boolean>;
  onFork: (entryId: string) => Promise<void>;
}): SessionActionCallbacks {
  const { state } = params;
  const client = state.client;
  const recoveryScope = params.getSnapshot().hello?.auth?.recoveryScope ?? client?.recoveryScope;
  const sessionKey = state.sessionKey;
  const selectedSession = selectedChatSessionRow(state);
  const sessionId = selectedSession?.sessionId;
  const agentId = scopedAgentParamsForSession(state, sessionKey).agentId;
  const runId = state.chatRunId ?? null;
  const backgroundRuns = chatBackgroundRuns(state);
  const background = backgroundRuns?.find((run) => run.canStop !== false);
  const activeRunIds = runId ? undefined : selectedSession?.activeRunIds?.slice();
  const ownsActionTarget = () => {
    const currentSession = selectedChatSessionRow(state);
    const snapshot = params.getSnapshot();
    const currentRecoveryScope =
      snapshot.hello?.auth?.recoveryScope ??
      (snapshot.phase !== "connected" || client?.recoveryScopeReady
        ? client?.recoveryScope
        : undefined);
    return (
      state.client === client &&
      snapshot.client === client &&
      recoveryScope === currentRecoveryScope &&
      state.sessionKey === sessionKey &&
      scopedAgentParamsForSession(state, sessionKey).agentId === agentId &&
      (state.chatRunId ?? null) === runId &&
      (!sessionId || !currentSession?.sessionId || currentSession.sessionId === sessionId) &&
      (!activeRunIds ||
        (currentSession?.activeRunIds?.length === activeRunIds.length &&
          activeRunIds.every((id) => currentSession?.activeRunIds?.includes(id))))
    );
  };
  let canStop = false;
  let stopScope: "session" | undefined;
  const readAccess = () => {
    const snapshot = params.getSnapshot();
    const session = selectedChatSessionRow(state);
    const invited = invitedSessionAccess(session) === "send";
    stopScope =
      invited ||
      isSubagentSessionKey(sessionKey) ||
      !isGatewayCapabilityAdvertised(snapshot, "session-abort-keeps-queue")
        ? undefined
        : chatStopScope(state);
    const access = readChatSessionActionAccess(snapshot, Boolean(runId) && !stopScope, {
      session,
      runId,
    });
    if (
      snapshot.client &&
      runId &&
      recoveryScope &&
      !access.abort.allowed &&
      access.abort.cause === "disconnected"
    ) {
      access.abort = { allowed: true, requiredScope: "operator.write" };
    }
    canStop = access.abort.allowed && (!invited || Boolean(runId));
    return access;
  };
  const access = readAccess();
  const requireCurrent = (action: SessionAction): boolean => {
    const current = readAccess()[action];
    if (current.allowed) {
      return true;
    }
    params.onDenied(current.reason);
    return false;
  };
  const canRequest = (method: "chat.background" | "chat.abort", id: string) =>
    !params.sessionParticipationBlocked &&
    readSessionMethodAccess(params.getSnapshot(), {
      method,
      requiredScope: "operator.write",
      sessionScope: true,
      session: selectedChatSessionRow(state),
      params: { sessionKey, sessionId, runId: id, agentId },
    }).allowed;
  const request = async (method: "chat.background" | "chat.abort", id: string) => {
    if (!client || !sessionId || !ownsActionTarget() || !canRequest(method, id)) {
      return;
    }
    const target = { sessionKey, sessionId, runId: id, ...(agentId ? { agentId } : {}) };
    try {
      if (method === "chat.background") {
        const result = await client.request<ChatBackgroundResult>(method, target);
        if (!result.moved && ownsActionTarget()) {
          params.onDenied(t("chat.background.unavailable"));
        }
      } else {
        await client.request(method, { ...target, userInitiated: true });
      }
    } catch (error) {
      if (ownsActionTarget()) {
        state.setRecoverableChatError(formatUiError(error), error);
      }
    }
    if (ownsActionTarget()) {
      await loadChatHistory(state, { deferBranches: true });
    }
  };
  return {
    backgroundRuns,
    onRunInBackground:
      runId &&
      sessionId &&
      state.chatBackgroundReadyRunId === runId &&
      !selectedSession?.archived &&
      canRequest("chat.background", runId)
        ? () => request("chat.background", runId)
        : undefined,
    onStopBackground:
      sessionId && background && canRequest("chat.abort", background.runId)
        ? async (id) => {
            if (
              chatBackgroundRuns(state)?.some((run) => run.runId === id && run.canStop !== false)
            ) {
              await request("chat.abort", id);
            }
          }
        : undefined,
    onQueueCopy: (id) =>
      void mutateChatPendingInput(state, {
        kind: "copy",
        inputId: id.slice("pending-input:".length),
      }),
    onAbort:
      params.sessionParticipationBlocked || !canStop
        ? undefined
        : () => {
            if (ownsActionTarget() && requireCurrent("abort") && canStop) {
              void state.handleAbortChat({ preserveDraft: true, scope: stopScope });
            }
          },
    onCompact:
      !params.sessionParticipationBlocked &&
      !parseCatalogSessionKey(sessionKey) &&
      access.compact.allowed
        ? async () => {
            if (ownsActionTarget() && requireCurrent("compact")) {
              await state.handleSendChat("/compact");
            }
          }
        : undefined,
    onRewindMessage: access.rewind.allowed
      ? (entryId) => (requireCurrent("rewind") ? params.onRewind(entryId) : false)
      : undefined,
    onForkMessage: access.fork.allowed
      ? (entryId) => (requireCurrent("fork") ? params.onFork(entryId) : undefined)
      : undefined,
  };
}
