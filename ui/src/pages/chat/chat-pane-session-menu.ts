import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { SidebarSessionMutationScope } from "../../components/app-sidebar-session-types.ts";
import { hasModalSurface } from "../../components/overlay-registry.ts";
import {
  captureSessionMutationScope,
  isSessionMutationScopeCurrent,
} from "../../components/session-mutation-scope.ts";
import { t } from "../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  KEYBOARD_SHORTCUT_COMBOS,
  matchesShortcutCombo,
} from "../../lib/keyboard-shortcut-contract.ts";
import { resolveChannelSessionInfo } from "../../lib/session-display.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import { resolveSessionRenamePatch, resolveSessionRenameValue } from "../../lib/session-rename.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { workflowContinuationFor, workflowContinuations } from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  canArchiveSessionRow,
  isSubagentSessionKey,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import { readSystemInfo } from "../../lib/system-info.ts";
import { newSessionSearch } from "../new-session/location.ts";
import type { ChatCommandDispatchResult } from "./chat-commands.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { ChatPaneContext } from "./chat-pane-context.ts";
import type {
  HeaderSessionOperation,
  ReadContinueInTerminalCommand,
} from "./chat-pane-session-menu-contract.ts";
import { chatSessionPresentationTitle } from "./chat-pane-session-presentation.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import type { ChatPaneHeaderAction } from "./components/chat-pane-header.types.ts";

registerChatSessionEnglish();

const loadHeaderActions = () => import("./chat-pane-session-menu-actions.ts");

export abstract class ChatPaneSessionMenu extends ChatPaneContext {
  resolveHeaderSessionTitle(row: GatewaySessionRow | undefined): string {
    const state = this.state;
    const hydration = state && chatHistoryRequests(state).initialSnapshotHydration;
    const session = row ?? this.resourceSessionObservation()?.row ?? undefined;
    const created = this.context.chatSubmissions.readAcceptedCreate();
    return chatSessionPresentationTitle(
      state,
      session ?? this.transcriptSessionProps(session).transcriptMetadata,
      this.sessionKey,
      Boolean(
        hydration?.titlePending &&
        areUiSessionKeysEquivalent(hydration.sessionKey, this.sessionKey),
      ),
      created && areUiSessionKeysEquivalent(created.creation.sessionKey, this.sessionKey)
        ? (created.displayName ?? "")
        : undefined,
    );
  }

  protected canForkHeaderSession(row: GatewaySessionRow): boolean {
    return this.state !== undefined && !this.state.sessionsLoading && !row.modelSelectionLocked;
  }

  protected foregroundChatKey(selectedSession: GatewaySessionRow | undefined) {
    if (selectedSession?.backgroundChatKey) {
      return selectedSession.backgroundChatKey;
    }
    let returnToChat: string | undefined;
    if (selectedSession?.childSessions?.length || selectedSession?.backgroundRunId) {
      const copies = workflowContinuations(this.state?.sessionsResult?.sessions ?? []);
      let row = selectedSession;
      while (row.sessionId) {
        const next = workflowContinuationFor(row, copies);
        if (!next) {
          break;
        }
        copies.delete(row.sessionId);
        row = next;
        returnToChat = next.key;
      }
    }
    return returnToChat;
  }

  private backgroundTarget() {
    const state = this.state;
    if (!state?.connected || state.sessionsLoading || parseCatalogSessionKey(state.sessionKey)) {
      return undefined;
    }
    const row = selectedChatSessionRow(state);
    if (
      !row?.sessionId ||
      row.archived ||
      row.backgroundRunId ||
      row.spawnedBy ||
      row.classification === "subagent" ||
      isSubagentSessionKey(row.key)
    ) {
      return undefined;
    }
    const runId =
      state.chatRunId ??
      (isSessionRunStateActive(row) && row.activeRunIds?.length === 1
        ? row.activeRunIds[0]
        : undefined);
    const startup = state.chatRunStartup;
    if (!runId || state.chatRunStatus?.runId === runId || startup?.runId !== runId) {
      return undefined;
    }
    const snapshot = this.context.gateway.snapshot;
    const params = {
      key: row.key,
      agentId: resolveChatAgentId(state),
      sessionId: row.sessionId,
      runId,
    };
    const startedAt = state.chatStreamStartedAt ?? row.startedAt;
    if (startup.state === "status" && startup.phase === "waiting_for_command") {
      const access = readSessionMethodAccess(snapshot, {
        method: "sessions.processes.background",
        requiredScope: "operator.write",
        sessionScope: true,
        session: row,
        params,
      });
      return access.allowed ? ({ kind: "command", params, startedAt } as const) : undefined;
    }
    if (
      startup.state === "status" &&
      startup.phase !== "preparing_context" &&
      startup.phase !== "starting_model" &&
      startup.phase !== "waiting_for_model" &&
      startup.phase !== "answer" &&
      startup.phase !== "retrying" &&
      startup.phase !== "fallback"
    ) {
      return undefined;
    }
    if (this.foregroundChatKey(row)) {
      return undefined;
    }
    const mainKey = resolveUiConfiguredMainKey({
      agentsList: this.context.agents.state.agentsList,
      hello: snapshot.hello,
    });
    const separate =
      row.incognito ||
      isIncognitoSessionKey(row.key) ||
      row.modelSelectionLocked ||
      row.channel ||
      row.createdVia === "channel" ||
      resolveChannelSessionInfo(row.key).channelSession ||
      !canArchiveSessionRow(row, mainKey);
    const access = readSessionMethodAccess(snapshot, {
      method: "sessions.create",
      sessionScope: true,
      session: separate ? undefined : row,
      params: separate
        ? {}
        : {
            parentSessionKey: row.key,
            fork: true,
            forkFrom: "last-completed",
            backgroundRunId: runId,
          },
    });
    if (!access.allowed) {
      return undefined;
    }
    return { kind: separate ? "new" : "move", params, startedAt } as const;
  }

  readBackgroundAction() {
    const target = this.backgroundTarget();
    if (!target) {
      return undefined;
    }
    const { kind, params, startedAt } = target;
    const generation = this.connectionGeneration;
    return {
      kind,
      startedAt,
      run: () => {
        const current = this.backgroundTarget();
        if (
          generation !== this.connectionGeneration ||
          current?.kind !== kind ||
          current.params.sessionId !== params.sessionId ||
          current.params.runId !== params.runId ||
          current.params.agentId !== params.agentId ||
          current.params.key !== params.key
        ) {
          return;
        }
        if (kind === "command") {
          const owner = this.headerOutcomeOwner;
          void this.context.gateway.snapshot.client
            ?.request("sessions.processes.background", params)
            .catch((error: unknown) => this.publishHeaderError(error, owner));
        } else if (kind === "new") {
          this.context.navigate("new-session", { search: newSessionSearch(params.agentId) });
        } else {
          void this.forkConversation(undefined, params.runId);
        }
      },
    };
  }

  canArchiveHeaderSession(row: GatewaySessionRow): boolean {
    return (
      !row.archived &&
      !this.context.sessions.archiveVisibility(row.key) &&
      canArchiveSessionRow(
        row,
        resolveUiConfiguredMainKey({
          agentsList: this.context.agents.state.agentsList,
          hello: this.context.gateway.snapshot.hello,
        }),
      ) &&
      readSessionMethodAccess(this.context.gateway.snapshot, {
        method: "sessions.patch",
        params: { key: row.key, archived: true },
        sessionScope: true,
        session: row,
        allowDeferred: true,
      }).allowed
    );
  }

  protected readonly handleArchiveSessionShortcut = (event: KeyboardEvent): boolean => {
    if (!matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.archiveSession, event)) {
      return false;
    }
    const state = this.state;
    if (
      event.repeat ||
      event.defaultPrevented ||
      !state ||
      !this.active ||
      !this.presented ||
      this.onboarding ||
      hasModalSurface(this.element.ownerDocument)
    ) {
      return true;
    }
    const row = selectedChatSessionRow(state);
    if (!row || !this.canArchiveHeaderSession(row)) {
      return true;
    }
    event.preventDefault();
    void this.runSessionShortcut(row, { kind: "toggle-archived" });
    return true;
  };

  protected async loadHeaderPlatform(
    client: GatewayBrowserClient,
    generation: number,
  ): Promise<void> {
    const gateway = this.context.gateway;
    const platform = await readSystemInfo(gateway)
      .then((sample) => sample.value.platform)
      .catch(() => null);
    if (
      this.context.gateway === gateway &&
      this.connectedClient === client &&
      this.connectionGeneration === generation
    ) {
      this.headerPresentation.platform = platform;
    }
  }

  openContinueInTerminalDialog(
    row: GatewaySessionRow,
    readCommand: ReadContinueInTerminalCommand,
  ): void {
    const scope = this.captureConnectionScope();
    if (!scope) {
      return;
    }
    const result = readCommand(row, scope.client);
    if (!result.ok) {
      return;
    }
    this.headerPresentation.continueInTerminalDialog = {
      readCommand,
      qualifiedSessionKey: result.qualifiedSessionKey,
      selectedGatewayUrl: this.context.gateway.connection.gatewayUrl,
      clientGatewayUrl: scope.client.gatewayUrl,
      scope,
    };
  }

  protected closeContinueInTerminalDialog(): void {
    this.headerPresentation.continueInTerminalDialog = null;
  }

  protected currentContinueInTerminalCommand(row: GatewaySessionRow | undefined): string | null {
    const dialog = this.headerPresentation.continueInTerminalDialog;
    const gateway = this.context.gateway;
    const client = gateway.snapshot.client;
    if (!dialog) {
      return null;
    }
    const result = row && client ? dialog.readCommand(row, client) : null;
    if (
      !this.isConnectionScopeCurrent(dialog.scope) ||
      !result?.ok ||
      result.qualifiedSessionKey !== dialog.qualifiedSessionKey ||
      gateway.connection.gatewayUrl !== dialog.selectedGatewayUrl ||
      client?.gatewayUrl !== dialog.clientGatewayUrl
    ) {
      this.headerPresentation.continueInTerminalDialog = null;
      return null;
    }
    return result.command;
  }

  async forkConversation(
    title?: string,
    backgroundRunId?: string,
  ): Promise<ChatCommandDispatchResult> {
    const state = this.state;
    const row = state && selectedChatSessionRow(state);
    if (!row || !this.canForkHeaderSession(row)) {
      this.publishHeaderError(t("common.refresh"));
      return "failed";
    }
    return this.runSessionShortcut(row, { kind: "fork", title, backgroundRunId });
  }

  private async runSessionShortcut(
    row: GatewaySessionRow,
    action: Extract<HeaderSessionOperation, { kind: "fork" | "toggle-archived" }>,
  ): Promise<ChatCommandDispatchResult> {
    const scope = this.captureHeaderSessionActionScope(action.kind === "toggle-archived");
    if (!scope) {
      this.publishHeaderError(t("sessionsView.actionRequiresConnection"));
      return "failed";
    }
    const owner = this.headerOutcomeOwner;
    const state = this.state;
    const admission = {
      scope,
      owner,
      draftSignal: this.headerSessionDraftAbortController.signal,
      fork:
        action.kind === "fork" && state
          ? { state, sessionId: state.currentSessionId, agentId: resolveChatAgentId(state) }
          : undefined,
    };
    const captured = { ...row };
    try {
      const { runHeaderSessionMutation } = await retryControlUiImport(loadHeaderActions);
      const result = await runHeaderSessionMutation(this, action, captured, admission);
      return result === "completed" ? "completed" : result === "stale" ? "cancelled" : "failed";
    } catch (error) {
      if (action.kind === "fork") {
        if (!action.backgroundRunId) {
          throw error;
        }
        if (
          !state ||
          this.state !== state ||
          state.currentSessionId !== admission.fork?.sessionId ||
          resolveChatAgentId(state) !== admission.fork?.agentId ||
          !areUiSessionKeysEquivalent(state.sessionKey, row.key) ||
          scope.signal.aborted
        ) {
          return "failed";
        }
      }
      if (this.isHeaderSessionActionCurrent(scope, owner)) {
        this.publishHeaderError(error, owner);
      }
      return "failed";
    }
  }

  captureHeaderSessionActionScope(
    allowDeferred = false,
  ): (SidebarSessionMutationScope & { signal: AbortSignal }) | null {
    return captureSessionMutationScope(this.context, {
      epoch: this.connectionGeneration,
      allowDeferred,
      selectedAgentId: this.context.agentSelection.state.selectedId ?? "main",
      signal: this.headerSessionMutationAbortController.signal,
    });
  }

  isHeaderSessionActionCurrent(scope: SidebarSessionMutationScope, owner: string): boolean {
    return this.ownsHeaderOutcome(owner) && isSessionMutationScopeCurrent(this.context, scope);
  }

  beginHeaderRename(row: GatewaySessionRow): void {
    const header = this.headerPresentation;
    const access = readSessionMethodAccess(this.context.gateway.snapshot, {
      method: "sessions.patch",
      params: { key: row.key, label: null },
      sessionScope: true,
      session: row,
      allowDeferred: true,
    });
    if (!access.allowed) {
      this.publishHeaderError(access.reason, undefined, true);
      return;
    }
    const { key, sessionId, label } = row;
    header.renameSession = { key, sessionId, label };
    this.headerRenameInitialValue = resolveSessionRenameValue(row);
    header.renameValue = this.headerRenameInitialValue;
  }

  protected cancelHeaderRename(): void {
    this.headerPresentation.renameSession = null;
  }

  protected commitHeaderRename(): void {
    const session = this.headerPresentation.renameSession;
    if (!session) {
      return;
    }
    const snapshot = this.context.gateway.snapshot;
    if (snapshot.phase !== "connected" && !snapshot.hello) {
      return;
    }
    const patch = resolveSessionRenamePatch(
      this.headerPresentation.renameValue,
      this.headerRenameInitialValue,
      session.label,
    );
    this.headerPresentation.renameSession = null;
    const state = this.state;
    if (!state || !patch) {
      return;
    }
    const access = readSessionMethodAccess(this.context.gateway.snapshot, {
      method: "sessions.patch",
      params: { key: session.key, ...patch },
      sessionScope: true,
      allowDeferred: true,
      session: state.sessionsResult?.sessions.find(
        (row) =>
          areUiSessionKeysEquivalent(row.key, session.key) && row.sessionId === session.sessionId,
      ),
    });
    if (!access.allowed) {
      this.publishHeaderError(access.reason, undefined, true);
      return;
    }
    const owner = this.headerOutcomeOwner;
    void this.context.sessions
      .patch(session.key, patch, {
        agentId: resolveChatAgentId(state),
        expectedSessionId: session.sessionId,
      })
      .catch((error: unknown) => this.publishHeaderError(error, owner));
  }

  protected async loadHeaderMenuData(
    row: GatewaySessionRow,
    agentWorkspace: string | undefined,
    workspaceGit: boolean,
  ): Promise<void> {
    const client = this.connectedClient;
    if (!client) {
      return;
    }
    const owner = this.headerOutcomeOwner;
    const platform = this.loadHeaderPlatform(client, this.connectionGeneration);
    try {
      const { loadHeaderWorkspaceData } = await loadHeaderActions();
      await loadHeaderWorkspaceData(this, row, agentWorkspace, workspaceGit, owner);
    } catch (error) {
      this.publishHeaderError(error, owner);
    }
    await platform;
  }

  protected handleHeaderMenuAction(
    action: ChatPaneHeaderAction,
    row: GatewaySessionRow,
    workspaceRoot: string | null,
    branch: string | null,
  ): void {
    const copiedValue =
      action === "copy-path" ? workspaceRoot : action === "copy-branch" ? branch : null;
    if (copiedValue) {
      const owner = this.headerOutcomeOwner;
      void copyToClipboard(copiedValue).then((copied) => {
        if (!this.ownsHeaderOutcome(owner)) {
          return;
        }
        if (copied) {
          this.headerPresentation.copiedAction = action;
          if (this.headerCopiedTimer !== null) {
            window.clearTimeout(this.headerCopiedTimer);
          }
          this.headerCopiedTimer = window.setTimeout(() => {
            this.headerPresentation.copiedAction = null;
            this.headerCopiedTimer = null;
          }, 1_500);
        } else {
          this.publishHeaderError(t("common.copyFailed"), owner);
        }
      });
      return;
    }
    if (action === "reveal" && workspaceRoot) {
      void this.revealHeaderWorkspace(row);
    }
  }

  publishHeaderError(
    error: unknown,
    owner = this.headerOutcomeOwner,
    expected = false,
    dashboardDefault?: string,
  ): void {
    if (!this.state || !this.ownsHeaderOutcome(owner)) {
      return;
    }
    this.state.setRecoverableChatError(
      formatUiError(error),
      expected ? undefined : error,
      dashboardDefault,
    );
  }

  protected async revealHeaderWorkspace(row: GatewaySessionRow): Promise<void> {
    const owner = this.headerOutcomeOwner;
    try {
      const { revealHeaderWorkspace } = await retryControlUiImport(loadHeaderActions);
      await revealHeaderWorkspace(this, row, owner);
    } catch (error) {
      this.publishHeaderError(error, owner);
    }
  }
}
