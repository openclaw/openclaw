import { buildControlUiSessionPath } from "@openclaw/session-url-contract";
import type { SessionMemberPermissionLevel } from "../../../../packages/gateway-protocol/src/schema/sessions-sharing.js";
import type { SessionsCompanionResetResult } from "../../../../packages/gateway-protocol/src/schema/sessions.js";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import type {
  GatewaySessionRow,
  SessionMembersListEvidenceResult as SessionSharingResult,
  SessionVisibility,
} from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { withoutMemberInvitations } from "../../lib/chat/human-mentions.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { canInviteNewFromMentions } from "../../lib/openclaw-id/mention-invite-availability.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import {
  areUiSessionKeysEquivalent,
  parseAgentSessionKey,
} from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import type { ChatHeaderSharingSnapshot } from "./chat-header-viewers-snapshot.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { ChatPaneHeaderMemo } from "./chat-pane-header-memo.ts";
import type { ChatPaneConnectionScope } from "./chat-pane-shared.ts";
import { ChatPaneSidePanels } from "./chat-pane-side-panels.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import {
  canManageChatSessionSharing,
  type PreparedChatSessionSharing,
  type ChatSessionSharingOutcome,
  type ChatSessionSharingProps,
  type ChatSessionSharingState,
} from "./components/chat-session-sharing-shared.tsx";
import { cacheChatSessionSnapshot, readChatSessionSnapshot } from "./session-message-cache.ts";

registerChatSessionEnglish();

const SESSION_MEMBERS_LIST_METHOD = "session.members.listEvidence";

export abstract class ChatPaneSharingActions extends ChatPaneSidePanels {
  private readonly sessionSharingPropsMemo = new ChatPaneHeaderMemo<PreparedChatSessionSharing>();

  protected headerSharingPlaceholder(
    row: GatewaySessionRow | undefined,
    control: ChatSessionSharingProps | undefined,
  ): ChatHeaderSharingSnapshot | undefined {
    const state = this.state;
    if (!state) {
      return undefined;
    }
    const target = { sessionKey: state.sessionKey };
    const saved = readChatSessionSnapshot(state.chatMessagesBySession, state, target);
    if (!saved || saved.sessionId !== state.currentSessionId) {
      return undefined;
    }
    if (
      row &&
      (control || (row.sharingRole !== undefined && !canManageChatSessionSharing(row))) &&
      state.connected &&
      state.client?.recoveryScopeReady &&
      !chatHistoryRequests(state).initialSnapshotHydration
    ) {
      const display =
        control && canManageChatSessionSharing(row)
          ? (control.state?.result ? control.state.result.publicShare : control.cachedPublished)
            ? "public"
            : (row.visibility ?? "shared")
          : null;
      if (saved.headerSharing !== display) {
        cacheChatSessionSnapshot(state.chatMessagesBySession, state, target, {
          ...saved,
          headerSharing: display,
        });
      }
      return undefined;
    }
    // A connected row can precede control admission; retain its geometry until replacement.
    return saved.headerSharing ?? undefined;
  }

  /** Shared presentation facts; loading and mutations remain with this pane's native owner. */
  protected prepareSessionSharing(
    row: GatewaySessionRow | undefined,
    presentation: Pick<
      ChatSessionSharingProps,
      "personActivity" | "ownerViewing" | "showOwner"
    > = {},
  ): PreparedChatSessionSharing | undefined {
    const snapshot = this.context.gateway.snapshot;
    if (
      !row ||
      ![
        SESSION_MEMBERS_LIST_METHOD,
        "session.visibility.set",
        "session.members.add",
        "session.members.remove",
        "session.members.setAccess",
        "session.members.revokeToolGrant",
        "session.publicShare.set",
      ].some((method) => isGatewayMethodAdvertised(snapshot, method) === true)
    ) {
      return undefined;
    }
    const readAccess = readSessionMethodAccess(snapshot, {
      method: SESSION_MEMBERS_LIST_METHOD,
      requiredScope: "operator.read",
    });
    const writeReason = (method: string) => {
      const access = readSessionMethodAccess(snapshot, { method, requiredScope: "operator.write" });
      return access.allowed ? undefined : access.reason;
    };
    const visibilityDisabledReason = writeReason("session.visibility.set");
    const memberAddDisabledReason = writeReason("session.members.add");
    const memberRemoveDisabledReason = writeReason("session.members.remove");
    const memberAccessAvailable =
      isGatewayMethodAdvertised(snapshot, "session.members.setAccess") === true;
    const memberAccessDisabledReason = writeReason("session.members.setAccess");
    const toolGrantRevoke = this.sessionToolGrantRevoke(row);
    const publicShareDisabledReason =
      !row.sessionId || isIncognitoSessionKey(row.key)
        ? t("chat.sessionSharing.publicUnavailable")
        : writeReason("session.publicShare.set");
    // Membership and Public need the evidence read; visibility can operate from the session row.
    const openDisabledReason =
      readAccess.allowed || visibilityDisabledReason === undefined ? undefined : readAccess.reason;
    const state = this.collaboration.sharingStates.get(this.sessionSharingCacheKey(row.key));
    const cached =
      this.state && !state?.result
        ? readChatSessionSnapshot(this.state.chatMessagesBySession, this.state, {
            sessionKey: row.key,
          })
        : undefined;
    const cachedPublished =
      cached?.headerSharing === "public" && cached.sessionId === row.sessionId;
    const allowedVisibilities = snapshot.hello?.policy?.allowedSessionVisibilities;
    const operationSignal = this.headerSessionMutationAbortController.signal;
    return this.sessionSharingPropsMemo.read(
      [
        row,
        ...Object.entries(row).flat(),
        state,
        cachedPublished,
        allowedVisibilities,
        operationSignal,
        readAccess.allowed,
        openDisabledReason,
        visibilityDisabledReason,
        memberAddDisabledReason,
        memberRemoveDisabledReason,
        publicShareDisabledReason,
        presentation.personActivity,
        memberAccessAvailable,
        memberAccessDisabledReason,
        presentation.ownerViewing,
        presentation.showOwner,
        toolGrantRevoke.disabledReason,
        Boolean(toolGrantRevoke.onRevoke),
      ],
      () => ({
        session: row,
        state,
        cachedPublished,
        allowedVisibilities,
        operationSignal,
        membersAvailable: readAccess.allowed,
        openDisabledReason,
        visibilityDisabledReason,
        memberAddDisabledReason,
        memberRemoveDisabledReason,
        publicShareDisabledReason,
        ...presentation,
        memberAccessDisabledReason,
        onOpen: () => void this.loadSessionSharing(row),
        onVisibilityChange: (visibility) => this.mutateSessionSharing(row, { visibility }),
        onMemberChange: (identityId, member) =>
          this.mutateSessionSharing(row, { identityId, member }),
        onMemberAccessChange: memberAccessAvailable
          ? (identityId, access) => this.mutateSessionSharing(row, { identityId, access })
          : undefined,
        toolGrantRevokeDisabledReason: toolGrantRevoke.disabledReason,
        onToolGrantRevoke: toolGrantRevoke.onRevoke,
        onToolGrantsClear: toolGrantRevoke.onClear,
        onPublicShareChange: (enabled) => this.setSessionPublicShare(row, enabled),
        onCopyPublicLink: () => this.copySessionPublicLink(row),
      }),
    );
  }

  protected sessionToolGrantRevoke(row: GatewaySessionRow): {
    disabledReason?: string;
    onRevoke?: (identityId: string, tool: string) => Promise<ChatSessionSharingOutcome>;
    onClear?: (identityId: string, tools: readonly string[]) => Promise<boolean>;
  } {
    const snapshot = this.context.gateway.snapshot;
    const method = "session.members.revokeToolGrant";
    if (isGatewayMethodAdvertised(snapshot, method) !== true) {
      return {};
    }
    const access = readSessionMethodAccess(snapshot, { method, requiredScope: "operator.write" });
    const onRevoke = (identityId: string, tool: string) =>
      this.mutateSessionSharing(row, { identityId, tool });
    return {
      ...(access.allowed
        ? {
            onClear: async (identityId: string, tools: readonly string[]) => {
              for (const tool of tools) {
                const outcome = await onRevoke(identityId, tool);
                if (outcome.status !== "success" && outcome.status !== "unchanged") {
                  return false;
                }
              }
              return true;
            },
          }
        : { disabledReason: access.reason }),
      onRevoke,
    };
  }

  protected readonly clearSessionCompanion = async (): Promise<boolean> => {
    const scope = this.captureConnectionScope();
    const key = scope?.state.sessionKey;
    if (!scope || !key) {
      return false;
    }
    const agentId = resolveChatAgentId(scope.state);
    try {
      await this.sessionCompanionThreads.reset(
        key,
        (sessionKey) =>
          scope.client.request<SessionsCompanionResetResult>("sessions.companion.reset", {
            sessionKey,
            ...(agentId ? { agentId } : {}),
          }),
        agentId,
      );
      // A tab close may follow only the confirmed reset of its initiating session.
      return (
        this.isConnectionScopeCurrent(scope) &&
        scope.state.sessionKey === key &&
        resolveChatAgentId(scope.state) === agentId
      );
    } catch (error: unknown) {
      if (
        this.presented &&
        this.isConnectionScopeCurrent(scope) &&
        scope.state.sessionKey === key
      ) {
        this.publishHeaderError(error);
      }
      return false;
    }
  };

  protected sessionMentionInvitationProps() {
    return {
      inviteAccessAvailable:
        isGatewayMethodAdvertised(this.context.gateway.snapshot, "session.members.setAccess") ===
        true,
      inviteNew: canInviteNewFromMentions(this.context),
      members: this.state
        ? this.collaboration.sharingStates.get(this.sessionSharingCacheKey(this.state.sessionKey))
            ?.result?.members
        : undefined,
    };
  }

  protected setSessionSharingState(cacheKey: string, state: ChatSessionSharingState): void {
    this.collaboration.sharingStates = new Map(this.collaboration.sharingStates).set(
      cacheKey,
      state,
    );
    if (this.state && cacheKey === this.sessionSharingCacheKey(this.state.sessionKey)) {
      for (const draft of [this.state, this.state.chatInputRecall?.draft]) {
        if (draft) {
          draft.chatMentions = withoutMemberInvitations(draft.chatMentions, state.result?.members);
        }
      }
    }
  }

  protected sessionSharingAgentId(sessionKey: string): string | undefined {
    if (sessionKey !== "global") {
      return parseAgentSessionKey(sessionKey)?.agentId;
    }
    return this.state ? resolveChatAgentId(this.state) : undefined;
  }

  protected sessionSharingCacheKey(sessionKey: string): string {
    return `${this.sessionSharingAgentId(sessionKey) ?? ""}\0${sessionKey}`;
  }

  protected currentSessionSharingRow(
    scope: ChatPaneConnectionScope,
    row: GatewaySessionRow,
  ): GatewaySessionRow | null {
    const current = scope.state.sessionsResult?.sessions.find((candidate) =>
      areUiSessionKeysEquivalent(candidate.key, row.key),
    );
    if (!current || !canManageChatSessionSharing(row) || !canManageChatSessionSharing(current)) {
      return null;
    }
    if (current === row) {
      return current;
    }
    const rowSessionId = row.sessionId?.trim();
    const currentSessionId = current.sessionId?.trim();
    return rowSessionId && currentSessionId && rowSessionId === currentSessionId ? current : null;
  }

  private ownsSessionSharing(scope: ChatPaneConnectionScope, row: GatewaySessionRow): boolean {
    return this.ownsHeaderOutcomeScope(scope) && this.currentSessionSharingRow(scope, row) !== null;
  }

  protected async loadSessionSharing(row: GatewaySessionRow, force = false): Promise<void> {
    const scope = this.captureConnectionScope();
    const currentRow = scope ? this.currentSessionSharingRow(scope, row) : null;
    if (
      !scope ||
      !currentRow ||
      !readSessionMethodAccess(scope.context.gateway.snapshot, {
        method: SESSION_MEMBERS_LIST_METHOD,
        requiredScope: "operator.read",
      }).allowed
    ) {
      return;
    }
    const cacheKey = this.sessionSharingCacheKey(currentRow.key);
    const cached = this.collaboration.sharingStates.get(cacheKey);
    if (cached?.loading && !force) {
      return;
    }
    // Another session generation under this key never seeds this read.
    const current = cached?.sessionId === currentRow.sessionId ? cached : undefined;
    // Sharing data (membership + paired identities) is connection-scoped. A
    // gateway/account change bumps the generation and clears this cache, so a
    // request that resolves after the switch must be dropped rather than
    // overwrite the new connection's menu with the previous account's data.
    // Object identity also owns this key's request slot: same-key session
    // replacement or a forced reload must not let an older request win.
    const completion = Promise.withResolvers<void>();
    const loadingState = { ...current, loading: true, error: undefined, read: completion.promise };
    const ownsLoadingState = () => this.collaboration.sharingStates.get(cacheKey) === loadingState;
    this.setSessionSharingState(cacheKey, loadingState);
    try {
      let next: ChatSessionSharingState;
      try {
        const result = await scope.client.request<SessionSharingResult>(
          SESSION_MEMBERS_LIST_METHOD,
          {
            sessionKey: currentRow.key,
            ...(this.sessionSharingAgentId(currentRow.key)
              ? { agentId: this.sessionSharingAgentId(currentRow.key) }
              : {}),
          },
        );
        next = {
          loading: false,
          sessionId: currentRow.sessionId,
          result,
          ...(result.publicShare ? { publicUrl: this.sessionPublicUrl(scope, currentRow) } : {}),
        };
      } catch (error) {
        next = { ...current, loading: false, error: formatUiError(error) };
      }
      if (!this.ownsSessionSharing(scope, currentRow) || !ownsLoadingState()) {
        if (this.isConnectionScopeCurrent(scope) && ownsLoadingState()) {
          const sharingStates = new Map(this.collaboration.sharingStates);
          sharingStates.delete(cacheKey);
          this.collaboration.sharingStates = sharingStates;
        }
        return;
      }
      delete next.read;
      this.setSessionSharingState(cacheKey, next);
    } finally {
      completion.resolve();
    }
  }

  protected failSharing(
    scope: ChatPaneConnectionScope,
    key: string,
    session: string,
    error: unknown,
  ): void {
    if (!this.ownsHeaderOutcomeScope(scope)) {
      return;
    }
    this.setSessionSharingState(key, {
      ...(this.collaboration.sharingStates.get(key) ?? { loading: false }),
      loading: false,
      error: formatUiError(error),
    });
    // Sharing errors stay with their session; the visible slot belongs only to the selected session.
    if (areUiSessionKeysEquivalent(this.state?.sessionKey, session)) {
      this.publishHeaderError(error, scope.headerOutcomeOwner);
    }
  }

  private sessionPublicUrl(
    scope: ChatPaneConnectionScope,
    currentRow: GatewaySessionRow,
  ): string | undefined {
    const gateway = scope.context.gateway;
    const controlUiUrl = gateway.snapshot.hello?.controlUiUrl;
    const linkBase = controlUiUrl ?? scope.client.gatewayUrl ?? gateway.connection.gatewayUrl;
    const url = new URL(linkBase || window.location.href);
    url.protocol = url.protocol.replace(/^ws/u, "http");
    const path = buildControlUiSessionPath({
      namespace: "chat",
      sessionKey: currentRow.key,
      fallbackAgentId: this.sessionSharingAgentId(currentRow.key),
      basePath: controlUiUrl ? url.pathname : scope.context.basePath,
      displayName: currentRow.label || currentRow.displayName,
      shortIdLength: 32,
    });
    if (!path) {
      return undefined;
    }
    return new URL(path, url.origin).href;
  }

  private sessionSharingOutcome(cacheKey: string): ChatSessionSharingOutcome {
    const error = this.collaboration.sharingStates.get(cacheKey)?.error;
    return error ? { status: "failed", error } : { status: "success" };
  }

  protected async setSessionPublicShare(
    row: GatewaySessionRow,
    enabled: boolean,
  ): Promise<ChatSessionSharingOutcome> {
    const scope = this.captureConnectionScope();
    const currentRow = scope ? this.currentSessionSharingRow(scope, row) : null;
    const expectedSessionId = currentRow?.sessionId;
    if (!scope || !currentRow || !expectedSessionId) {
      return { status: "unavailable" };
    }
    const access = () =>
      readSessionMethodAccess(scope.context.gateway.snapshot, {
        method: "session.publicShare.set",
        requiredScope: "operator.write",
      }).allowed;
    const isCurrent = () =>
      this.ownsHeaderOutcomeScope(scope) &&
      this.currentSessionSharingRow(scope, currentRow)?.sessionId === expectedSessionId &&
      areUiSessionKeysEquivalent(scope.state.sessionKey, currentRow.key);
    const cacheKey = this.sessionSharingCacheKey(currentRow.key);
    const previous = this.collaboration.sharingStates.get(cacheKey);
    if (!access() || !isCurrent() || previous?.loading) {
      return { status: "unavailable" };
    }
    const pending = { ...previous, loading: true, error: undefined };
    this.setSessionSharingState(cacheKey, pending);
    try {
      const { setSessionPublicShare } = await retryControlUiImport(
        () => import("./chat-pane-sharing-operations.ts"),
      );
      return await setSessionPublicShare(scope, currentRow, {
        enabled,
        expectedSessionId,
        agentId: this.sessionSharingAgentId(currentRow.key),
        previous,
        isCurrent,
        access,
        setState: (state) => this.setSessionSharingState(cacheKey, state),
        invalidateHydration: () => this.sessionSharingHydrationTargets.delete(cacheKey),
        reload: (target) => this.loadSessionSharing(target, true),
        outcome: () => this.sessionSharingOutcome(cacheKey),
      });
    } catch (error) {
      if (isCurrent()) {
        this.failSharing(scope, cacheKey, currentRow.key, error);
        return { status: "failed", error: formatUiError(error) };
      }
      return { status: "stale" };
    } finally {
      if (this.collaboration.sharingStates.get(cacheKey) === pending) {
        this.setSessionSharingState(cacheKey, { ...previous, loading: false });
      }
    }
  }

  protected async copySessionPublicLink(
    row: GatewaySessionRow,
  ): Promise<ChatSessionSharingOutcome> {
    const scope = this.captureConnectionScope();
    const currentRow = scope ? this.currentSessionSharingRow(scope, row) : null;
    if (!scope || !currentRow) {
      return { status: "unavailable" };
    }
    const share = this.collaboration.sharingStates.get(this.sessionSharingCacheKey(row.key))?.result
      ?.publicShare;
    const expectedSessionId = currentRow.sessionId;
    if (!share || !expectedSessionId) {
      return { status: "unavailable" };
    }
    const isCurrent = () =>
      this.ownsHeaderOutcomeScope(scope) &&
      this.currentSessionSharingRow(scope, currentRow)?.sessionId === expectedSessionId;
    try {
      const url =
        this.collaboration.sharingStates.get(this.sessionSharingCacheKey(currentRow.key))
          ?.publicUrl ?? this.sessionPublicUrl(scope, currentRow);
      if (!url) {
        return { status: "unavailable" };
      }
      const copied = await copyToClipboard(url, isCurrent);
      if (isCurrent()) {
        showToast({
          severity: copied ? "success" : "error",
          message: t(copied ? "common.copied" : "common.copyFailed"),
        });
        return copied ? { status: "success" } : { status: "failed", error: t("common.copyFailed") };
      }
      return { status: "stale" };
    } catch (error) {
      if (isCurrent()) {
        this.publishHeaderError(error);
        return { status: "failed", error: formatUiError(error) };
      }
      return { status: "stale" };
    }
  }

  protected async mutateSessionSharing(
    row: GatewaySessionRow,
    change:
      | { visibility: SessionVisibility }
      | { identityId: string; member: boolean }
      | { identityId: string; access: SessionMemberPermissionLevel }
      | { identityId: string; tool: string },
  ): Promise<ChatSessionSharingOutcome> {
    const scope = this.captureConnectionScope();
    const currentRow = scope ? this.currentSessionSharingRow(scope, row) : null;
    if (!scope || !currentRow) {
      return { status: "unavailable" };
    }
    if ("visibility" in change && change.visibility === currentRow.visibility) {
      return { status: "unchanged" };
    }
    const agentId = this.sessionSharingAgentId(currentRow.key);
    const cacheKey = this.sessionSharingCacheKey(currentRow.key);
    const method =
      "visibility" in change
        ? "session.visibility.set"
        : "access" in change
          ? "session.members.setAccess"
          : "tool" in change
            ? "session.members.revokeToolGrant"
            : change.member
              ? "session.members.add"
              : "session.members.remove";
    const params = {
      sessionKey: currentRow.key,
      ...("visibility" in change
        ? { visibility: change.visibility }
        : {
            identityId: change.identityId,
            ...("access" in change ? { access: change.access } : {}),
            ...("tool" in change ? { tool: change.tool } : {}),
          }),
      ...(agentId ? { agentId } : {}),
    };
    if (
      (("access" in change || "tool" in change) &&
        isGatewayMethodAdvertised(scope.context.gateway.snapshot, method) !== true) ||
      !readSessionMethodAccess(scope.context.gateway.snapshot, {
        method,
        requiredScope: "operator.write",
      }).allowed
    ) {
      return { status: "unavailable" };
    }
    const previous = this.collaboration.sharingStates.get(cacheKey);
    if (previous?.loading) {
      return { status: "unavailable" };
    }
    const pending = { ...previous, loading: true, error: undefined };
    this.setSessionSharingState(cacheKey, pending);
    try {
      const { mutateSessionSharing } = await retryControlUiImport(
        () => import("./chat-pane-sharing-operations.ts"),
      );
      return await mutateSessionSharing(scope, currentRow, method, params, {
        agentId,
        visibilityChanged: "visibility" in change,
        isCurrent: () => this.ownsSessionSharing(scope, currentRow),
        currentRow: () => this.currentSessionSharingRow(scope, currentRow),
        ownsHeader: () => this.ownsHeaderOutcomeScope(scope),
        reload: (target) => this.loadSessionSharing(target, true),
        fail: (error) => this.failSharing(scope, cacheKey, currentRow.key, error),
        outcome: () => this.sessionSharingOutcome(cacheKey),
      });
    } catch (error) {
      if (!this.ownsSessionSharing(scope, currentRow)) {
        return { status: "stale" };
      }
      this.failSharing(scope, cacheKey, currentRow.key, error);
      return { status: "failed", error: formatUiError(error) };
    } finally {
      if (this.collaboration.sharingStates.get(cacheKey) === pending) {
        if (previous) {
          this.setSessionSharingState(cacheKey, previous);
        } else {
          const next = new Map(this.collaboration.sharingStates);
          next.delete(cacheKey);
          this.collaboration.sharingStates = next;
        }
      }
    }
  }

  protected captureConnectionScope(): ChatPaneConnectionScope | null {
    const state = this.state;
    if (!state?.client) {
      return null;
    }
    const scope = {
      context: this.context,
      state,
      client: state.client,
      generation: this.connectionGeneration,
      headerOutcomeOwner: this.headerOutcomeOwner,
      sessions: this.context.sessions,
    };
    return this.isConnectionScopeCurrent(scope) ? scope : null;
  }

  protected isConnectionScopeCurrent(
    scope: Pick<ChatPaneConnectionScope, "context" | "state" | "client" | "generation">,
  ): boolean {
    return (
      this.isConnected &&
      this.context === scope.context &&
      this.state === scope.state &&
      scope.state.connected &&
      scope.state.client === scope.client &&
      this.connectedClient === scope.client &&
      scope.context.gateway.snapshot.phase === "connected" &&
      scope.context.gateway.snapshot.client === scope.client &&
      this.connectionGeneration === scope.generation
    );
  }

  protected ownsHeaderOutcomeScope(scope: ChatPaneConnectionScope): boolean {
    return this.isConnectionScopeCurrent(scope) && this.ownsHeaderOutcome(scope.headerOutcomeOwner);
  }
}
