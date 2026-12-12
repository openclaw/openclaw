import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type {
  SidebarSessionMutationResult,
  SidebarSessionMutationScope,
} from "../../components/app-sidebar-session-types.ts";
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
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import { resolveSessionRenamePatch, resolveSessionRenameValue } from "../../lib/session-rename.ts";
import {
  areUiSessionKeysEquivalent,
  canArchiveSessionRow,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import { readSystemInfo } from "../../lib/system-info.ts";
import type { ChatCommandDispatchResult } from "./chat-commands.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { ChatPaneContext } from "./chat-pane-context.ts";
import type { ReadContinueInTerminalCommand } from "./chat-pane-session-menu-contract.ts";
import { chatSessionPresentationTitle } from "./chat-pane-session-presentation.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import type { ChatPaneHeaderAction } from "./components/chat-pane-header.types.ts";

registerChatSessionEnglish();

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
    // The pane's current conversation is authoritative, never sidebar selection.
    const row = selectedChatSessionRow(state);
    if (!row || !this.canArchiveHeaderSession(row)) {
      return true;
    }
    event.preventDefault();
    const scope = this.captureHeaderSessionActionScope(true);
    if (!scope) {
      this.publishHeaderError(t("sessionsView.actionRequiresConnection"));
      return true;
    }
    const owner = this.headerOutcomeOwner;
    const draftSignal = this.headerSessionDraftAbortController.signal;
    const capturedRow = { ...row };
    void (async () => {
      try {
        const { runHeaderSessionMutation } = await retryControlUiImport(
          () => import("./chat-pane-session-menu-actions.ts"),
        );
        await runHeaderSessionMutation(this, { kind: "toggle-archived" }, capturedRow, {
          scope,
          owner,
          draftSignal,
        });
      } catch (error) {
        if (this.isHeaderSessionActionCurrent(scope, owner)) {
          this.publishHeaderError(error, owner);
        }
      }
    })();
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

  async openHeaderSessionGroup(
    moveToGroup: (name: string) => Promise<SidebarSessionMutationResult | void>,
  ): Promise<void> {
    const signal = this.headerSessionDraftAbortController.signal;
    const owner = this.headerOutcomeOwner;
    try {
      const { openHeaderSessionGroup } = await retryControlUiImport(
        () => import("./chat-pane-session-menu-actions.ts"),
      );
      if (this.ownsHeaderOutcome(owner)) {
        await openHeaderSessionGroup(this, moveToGroup, signal);
      }
    } catch (error) {
      this.publishHeaderError(error, owner);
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

  protected readonly moveToBackground = () => void this.forkConversation(undefined, true);

  async forkConversation(title?: string, background?: true): Promise<ChatCommandDispatchResult> {
    const state = this.state;
    const row = state && selectedChatSessionRow(state);
    if (!state || !row || state.sessionsLoading || row.modelSelectionLocked === true) {
      this.publishHeaderError(t("common.refresh"));
      return "failed";
    }
    const scope = this.captureHeaderSessionActionScope();
    if (!scope) {
      this.publishHeaderError(t("sessionsView.actionRequiresConnection"));
      return "failed";
    }
    const owner = this.headerOutcomeOwner;
    const sessionId = state.currentSessionId;
    const agentId = resolveChatAgentId(state);
    const isCurrent = () =>
      !scope.signal.aborted &&
      this.state === state &&
      this.isHeaderSessionActionCurrent(scope, owner) &&
      state.currentSessionId === sessionId &&
      areUiSessionKeysEquivalent(state.sessionKey, row.key) &&
      resolveChatAgentId(state) === agentId;
    const { runHeaderSessionMutation } = await retryControlUiImport(
      () => import("./chat-pane-session-menu-actions.ts"),
    );
    if (!isCurrent()) {
      return "cancelled";
    }
    const result = await runHeaderSessionMutation(
      this,
      background
        ? { kind: "fork", title: this.resolveHeaderSessionTitle(row), background }
        : { kind: "fork", title },
      { ...row },
      {
        scope,
        owner,
        draftSignal: this.headerSessionDraftAbortController.signal,
        isCurrent,
      },
    );
    return result === "completed" ? "completed" : result === "stale" ? "cancelled" : "failed";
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
    // The edit belongs to this instance, even if a replacement reuses its key.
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
      const { loadHeaderWorkspaceData } = await import("./chat-pane-session-menu-actions.ts");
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

  publishHeaderError(error: unknown, owner = this.headerOutcomeOwner, expected = false): void {
    if (!this.state || !this.ownsHeaderOutcome(owner)) {
      return;
    }
    this.state.setRecoverableChatError(formatUiError(error), expected ? undefined : error);
  }

  protected async revealHeaderWorkspace(row: GatewaySessionRow): Promise<void> {
    const owner = this.headerOutcomeOwner;
    try {
      const { revealHeaderWorkspace } = await retryControlUiImport(
        () => import("./chat-pane-session-menu-actions.ts"),
      );
      await revealHeaderWorkspace(this, row, owner);
    } catch (error) {
      this.publishHeaderError(error, owner);
    }
  }
}
