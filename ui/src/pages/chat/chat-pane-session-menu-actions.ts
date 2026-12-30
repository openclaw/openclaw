import type {
  SessionsFilesRevealResult,
  WorktreesBranchesResult,
  WorktreesListResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { serializeSidebarEntry } from "../../app-navigation.ts";
import { togglePinnedSession } from "../../app/bootstrap-navigation-preferences.ts";
import { hasOperatorWriteAccess } from "../../app/operator-access.ts";
import { isSidebarSessionChild } from "../../components/app-sidebar-session-parent.ts";
import type {
  SidebarSessionMutationScope,
  SidebarSessionMutationResult,
} from "../../components/app-sidebar-session-types.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { showInputDialog } from "../../components/input-dialog.tsx";
import { hasSessionArchiveDescendants } from "../../components/session-menu-descendants.ts";
import { isCloudWorkerPlacementState } from "../../components/session-row-badge-presentation.ts";
import { t } from "../../i18n/index.ts";
import { requestCheckoutSnapshot } from "../../lib/checkout-snapshot.ts";
import { openEditor } from "../../lib/editor-links.ts";
import { collectKnownSessionGroups } from "../../lib/sessions/grouping.ts";
import {
  areUiSessionKeysEquivalent,
  parseAgentSessionKey,
  isPinnableUiSessionRow,
  isNativeCatalogAdoptionSessionKey,
} from "../../lib/sessions/session-key.ts";
import { runSessionNavigationAction } from "../../lib/sessions/session-menu-navigation.ts";
import { buildSessionRequestParams } from "../../lib/sessions/session-requests.ts";
import { showToast } from "../../lib/toast.ts";
import { runControlUiPluginAction } from "../../plugins/control-ui-actions.ts";
import { canStopAllChatWork } from "./chat-pane-native-session-actions.ts";
import type {
  ChatHeaderSessionActionSource,
  ChatHeaderWorkspaceDataOwner,
  HeaderMenuAction,
  HeaderSessionOperation,
} from "./chat-pane-session-menu-contract.ts";
import { runHeaderSessionOperation } from "./chat-pane-session-operations.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import { showMoveToProjectDialog } from "./components/move-to-project-dialog.tsx";
import { buildContinueInTerminalCommand } from "./continue-in-terminal-command.ts";

async function openHeaderSessionGroup(
  owner: Pick<ReturnType<ChatHeaderSessionActionSource["readOwner"]>, "context" | "state">,
  moveToGroup: (name: string) => Promise<SidebarSessionMutationResult | void>,
  signal: AbortSignal,
): Promise<void> {
  const gateway = owner.context.gateway;
  await showInputDialog({
    signal,
    gateway,
    title: t("sessionsView.newGroupTitle"),
    label: t("sessionsView.newGroupPrompt"),
    submitLabel: t("sessionsView.newGroupCreate"),
    requireValue: true,
    submit: async (name) => {
      const result = await moveToGroup(name);
      return result === "completed"
        ? null
        : result === "stale"
          ? t("sessionsView.newGroupStale")
          : (owner.state?.chatError ?? t("sessionsView.newGroupFailed"));
    },
  });
}

async function moveHeaderSessionToProject(
  owner: ReturnType<ChatHeaderSessionActionSource["readOwner"]>,
  row: GatewaySessionRow,
): Promise<void> {
  const client = owner.context.gateway.snapshot.client;
  if (!client) {
    return;
  }
  const outcomeOwner = owner.headerOutcomeOwner;
  try {
    await showMoveToProjectDialog({
      client,
      key: row.key,
      ...(row.agentId ? { agentId: row.agentId } : {}),
      signal: owner.headerSessionDraftAbortController.signal,
    });
  } catch (error) {
    owner.publishHeaderError(error, outcomeOwner);
  }
}

export async function revealHeaderWorkspace(
  owner: Pick<
    ReturnType<ChatHeaderSessionActionSource["readOwner"]>,
    "context" | "ownsHeaderOutcome" | "publishHeaderError"
  >,
  row: GatewaySessionRow,
  outcomeOwner: string,
): Promise<void> {
  const client = owner.context.gateway.snapshot.client;
  if (!client || !owner.ownsHeaderOutcome(outcomeOwner)) {
    return;
  }
  const agentId = parseAgentSessionKey(row.key)?.agentId;
  const result = await client.request<SessionsFilesRevealResult>("sessions.files.reveal", {
    key: row.key,
    ...(agentId ? { agentId } : {}),
  });
  if (!result.ok) {
    owner.publishHeaderError(
      result.error ??
        "Couldn’t show the session workspace. Open the folder manually on the Gateway device.",
      outcomeOwner,
    );
  }
}

export async function loadHeaderWorkspaceData(
  owner: ChatHeaderWorkspaceDataOwner,
  row: GatewaySessionRow,
  agentWorkspace: string | undefined,
  workspaceGit: boolean,
  outcomeOwner: string,
): Promise<void> {
  const client = owner.context.gateway.snapshot.client;
  if (!client || !owner.ownsHeaderOutcome(outcomeOwner)) {
    return;
  }
  const header = owner.headerPresentation;
  const loads: Promise<void>[] = [];
  const immediateRoot =
    row.deviceFolder?.path ||
    (row.execNode ? row.execCwd?.trim() : undefined) ||
    row.spawnedWorkspaceDir?.trim() ||
    row.spawnedCwd?.trim() ||
    null;
  const worktreeId = row.worktree?.id;
  if (worktreeId && !immediateRoot) {
    const entry = header.worktreePaths.get(worktreeId) ?? {};
    header.worktreePaths.set(worktreeId, entry);
    if (entry.path === undefined && !entry.loading) {
      entry.loading = true;
      loads.push(
        client
          .request<WorktreesListResult>("worktrees.list", {})
          .then((result) => {
            entry.path =
              result.worktrees.find(
                (candidate) => candidate.id === worktreeId && candidate.removedAt === undefined,
              )?.path ?? null;
          })
          .catch(() => {
            entry.path = undefined;
          })
          .finally(() => {
            entry.loading = false;
            if (header.worktreePaths.get(worktreeId) === entry) {
              header.worktreePaths = new Map(header.worktreePaths);
            }
          }),
      );
    }
  }
  const agentRoot = !row.worktree ? agentWorkspace?.trim() : undefined;
  const knownRoot =
    immediateRoot ||
    (worktreeId ? header.worktreePaths.get(worktreeId)?.path : undefined) ||
    agentRoot;
  const remote = Boolean(row.execNode) || isCloudWorkerPlacementState(row.placement?.state);
  const rootMayHaveBranch = knownRoot === agentRoot ? workspaceGit : Boolean(knownRoot);
  if (
    !row.worktree &&
    !remote &&
    knownRoot &&
    rootMayHaveBranch &&
    hasOperatorWriteAccess(owner.context.gateway.snapshot.hello?.auth ?? null)
  ) {
    const entry = header.branches.get(knownRoot) ?? {};
    header.branches.set(knownRoot, entry);
    if (!entry.loading) {
      entry.loading = true;
      loads.push(
        (async () => {
          try {
            const result = await requestCheckoutSnapshot<WorktreesBranchesResult>(
              owner.context.gateway,
              "worktrees.branches",
              { repoRoot: knownRoot },
            );
            if (owner.ownsHeaderOutcome(outcomeOwner)) {
              entry.value = result.headBranch ?? null;
            }
          } catch {
            entry.value = null;
          } finally {
            entry.loading = false;
            if (header.branches.get(knownRoot) === entry) {
              header.branches = new Map(header.branches);
            }
          }
        })(),
      );
    }
  }
  await Promise.all(loads);
}

async function stopAllChatWork(
  owner: ReturnType<ChatHeaderSessionActionSource["readOwner"]>,
  row: GatewaySessionRow,
) {
  const scope = owner.captureHeaderSessionActionScope();
  if (!scope) {
    return;
  }
  const outcome = owner.headerOutcomeOwner;
  const { key, agentId, sessionId } = row;
  const isCurrent = () => {
    const current = owner.state && selectedChatSessionRow(owner.state);
    return (
      owner.isHeaderSessionActionCurrent(scope, outcome) &&
      current?.key === key &&
      current.agentId === agentId &&
      current.sessionId === sessionId &&
      canStopAllChatWork(owner.context, current)
    );
  };
  if (!isCurrent()) {
    return;
  }
  try {
    const confirmed = await showConfirmDialog({
      title: t("chat.sessionHeader.stopAll.title", { title: owner.resolveHeaderSessionTitle(row) }),
      message: t("chat.sessionHeader.stopAll.message"),
      confirmLabel: t("chat.sessionHeader.stopAll.confirm"),
      danger: true,
      signal: scope.signal,
      canConfirm: isCurrent,
    });
    if (!confirmed || !isCurrent()) {
      return;
    }
    const receipt = await scope.client.request<{ ok: boolean; found: boolean; failures: string[] }>(
      "sessions.forceKill",
      buildSessionRequestParams(key, agentId),
    );
    if (!owner.isHeaderSessionActionCurrent(scope, outcome)) {
      return;
    }
    const accepted =
      receipt?.ok === true &&
      receipt.found === true &&
      Array.isArray(receipt.failures) &&
      receipt.failures.length === 0;
    showToast({
      severity: accepted ? "info" : "warning",
      message: accepted
        ? t("chat.sessionHeader.stopAll.requested")
        : t("chat.sessionHeader.stopAll.incomplete"),
    });
  } catch (error) {
    owner.publishHeaderError(error, outcome);
  }
}

export async function runChatHeaderSessionAction(
  owner: ReturnType<ChatHeaderSessionActionSource["readOwner"]>,
  action: HeaderMenuAction,
  row: GatewaySessionRow,
): Promise<SidebarSessionMutationResult | void> {
  if (action.kind === "delete" && isNativeCatalogAdoptionSessionKey(row.key)) {
    return;
  }
  if (action.kind === "move-session" || action.kind === "stop-cloud-worker") {
    return owner.changeHeaderPlacement(row, action.kind === "move-session" ? "move" : "reclaim");
  }
  if (action.kind === "toggle-archived" && !row.archived && !owner.canArchiveHeaderSession(row)) {
    return;
  }
  if (action.kind === "open-in") {
    openEditor(action.editor, action.path);
    return;
  }
  if (action.kind === "rename" && !owner.mergedChrome) {
    return owner.beginHeaderRename(row);
  }
  if (
    action.kind === "copy-session-id" ||
    action.kind === "copy-session-link" ||
    action.kind === "copy-session-preview-link" ||
    action.kind === "copy-markdown" ||
    action.kind === "open-new-tab" ||
    action.kind === "open-new-window" ||
    action.kind === "split-right" ||
    action.kind === "split-below"
  ) {
    const ownerKey = owner.headerOutcomeOwner;
    await runSessionNavigationAction(action.kind, {
      context: owner.context,
      session: row,
      agentId: owner.state ? resolveChatAgentId(owner.state) : row.agentId,
      sourceSessionKey: row.key,
      isCurrent: () => owner.ownsHeaderOutcome(ownerKey),
    });
    return;
  }
  if (action.kind === "continue-in-terminal") {
    owner.openContinueInTerminalDialog(row, (current, client) =>
      buildContinueInTerminalCommand({
        gatewayUrl: client.gatewayUrl,
        sessionKey: current.key,
        rowAgentId: current.agentId,
        selectedAgentId: owner.context.agentSelection.state.selectedId ?? undefined,
      }),
    );
    return;
  }
  if (action.kind === "stop-all") {
    return stopAllChatWork(owner, row);
  }
  if (action.kind === "move-to-project") {
    return moveHeaderSessionToProject(owner, row);
  }
  if (action.kind === "toggle-pin") {
    const current = owner.state ? selectedChatSessionRow(owner.state) : undefined;
    if (
      !current ||
      !areUiSessionKeysEquivalent(current.key, row.key) ||
      (row.sessionId && current.sessionId !== row.sessionId) ||
      !isPinnableUiSessionRow(current)
    ) {
      return;
    }
    togglePinnedSession(owner.context.navigation, current.key);
    return;
  }
  if (action.kind === "new-group") {
    const outcomeOwner = owner.headerOutcomeOwner;
    if (!owner.ownsHeaderOutcome(outcomeOwner)) {
      return;
    }
    try {
      await openHeaderSessionGroup(
        owner,
        (name) => runHeaderSessionMutation(owner, { kind: "move-to-group", category: name }, row),
        owner.headerSessionDraftAbortController.signal,
      );
    } catch (error) {
      owner.publishHeaderError(error, outcomeOwner);
    }
    return;
  }
  if (action.kind === "plugin") {
    const scope = owner.captureHeaderSessionActionScope();
    if (!scope) {
      owner.publishHeaderError(t("sessionsView.actionRequiresConnection"));
      return;
    }
    const ownerKey = owner.headerOutcomeOwner;
    const current = owner.state ? selectedChatSessionRow(owner.state) : undefined;
    try {
      await runControlUiPluginAction({
        runtime: owner.context.plugins,
        id: action.id,
        placement: "session",
        sessionKey: row.key,
        agentId: row.agentId,
        session:
          current?.key === row.key && current.sessionId === row.sessionId ? current : undefined,
        signal: scope.signal,
      });
    } catch (error) {
      owner.publishHeaderError(error, ownerKey);
    }
    return;
  }
  return runHeaderSessionMutation(owner, action, row);
}

type HeaderSessionMutationAdmission = {
  scope: SidebarSessionMutationScope & { signal: AbortSignal };
  owner: string;
  draftSignal: AbortSignal;
  fork?: { state: ChatPageHost; sessionId: ChatPageHost["currentSessionId"]; agentId: string };
};
export async function runHeaderSessionMutation(
  owner: ReturnType<ChatHeaderSessionActionSource["readOwner"]>,
  action: HeaderSessionOperation,
  row: GatewaySessionRow,
  admission?: HeaderSessionMutationAdmission,
): Promise<SidebarSessionMutationResult | void> {
  const scope =
    admission?.scope ??
    owner.captureHeaderSessionActionScope(
      action.kind === "rename" ||
        action.kind === "set-icon" ||
        action.kind === "set-color" ||
        action.kind === "reset-appearance" ||
        action.kind === "toggle-archived" ||
        action.kind === "delete" ||
        action.kind === "move-to-group",
    );
  if (!scope) {
    owner.publishHeaderError(t("sessionsView.actionRequiresConnection"));
    return;
  }
  const outcomeOwner = admission?.owner ?? owner.headerOutcomeOwner;
  const draftSignal = admission?.draftSignal ?? owner.headerSessionDraftAbortController.signal;
  const capturedRow = admission ? row : { ...row };
  const fork = admission?.fork;
  const isCurrent = (candidate: SidebarSessionMutationScope) =>
    owner.isHeaderSessionActionCurrent(candidate, outcomeOwner) &&
    (!fork ||
      (!candidate.signal?.aborted &&
        owner.state === fork.state &&
        fork.state.currentSessionId === fork.sessionId &&
        areUiSessionKeysEquivalent(fork.state.sessionKey, row.key) &&
        resolveChatAgentId(fork.state) === fork.agentId));
  if (!isCurrent(scope)) {
    return "stale";
  }
  try {
    const toActionSession = (actionRow: GatewaySessionRow) => {
      const label = owner.resolveHeaderSessionTitle(actionRow);
      return {
        key: actionRow.key,
        sessionId: actionRow.sessionId,
        sharingRole: actionRow.sharingRole,
        label,
        pinned: actionRow.pinned === true,
        unread: actionRow.unread === true,
        archived: actionRow.archived === true,
        category: actionRow.category,
        sidebarRoot: actionRow.sidebarRoot,
        sidebarParentKey: actionRow.sidebarParentKey,
        sidebarParentHidden: actionRow.sidebarParentHidden,
        updatedAt: actionRow.updatedAt,
        isChild: isSidebarSessionChild(actionRow, owner.context),
        active: true,
        hasActiveRun: actionRow.hasActiveRun ?? actionRow.status === "running",
        gatewayHasActiveRun: actionRow.hasActiveRun,
        hasActiveSubagentRun: actionRow.hasActiveSubagentRun,
        hasArchiveDescendants:
          action.kind === "toggle-archived" &&
          hasSessionArchiveDescendants(actionRow, owner.state?.sessionsResult?.sessions ?? []),
        hasAutomation: actionRow.hasAutomation === true,
      };
    };
    const session = toActionSession(capturedRow);
    const resolveCurrentSession = (notify = false) => {
      const currentRow = scope.sessions.state.result?.sessions.find(
        (candidate) =>
          areUiSessionKeysEquivalent(candidate.key, capturedRow.key) &&
          (!session.sessionId || candidate.sessionId === session.sessionId),
      );
      const resolvedRow = currentRow ?? (session.sessionId ? capturedRow : null);
      if (!resolvedRow && notify) {
        showToast({ severity: undefined, message: t("common.refresh") });
      }
      return resolvedRow ? toActionSession(resolvedRow) : null;
    };
    return await runHeaderSessionOperation(action, capturedRow, scope, {
      session,
      resolveCurrentSession,
      host: {
        sessionData: {
          isSessionMutationScopeCurrent: isCurrent,
          publishSessionMutationError: (candidate, error) => {
            if (isCurrent(candidate)) {
              owner.publishHeaderError(error, outcomeOwner);
            }
          },
          refreshSidebarSessions: async (agentId) => {
            const outcome = await scope.sessions.reconcileMutation(agentId);
            if (outcome.status === "failed" && isCurrent(scope)) {
              owner.publishHeaderError(outcome.error, outcomeOwner);
            }
          },
        },
        pruneSidebarSessionEntry: (key) => {
          const entry = serializeSidebarEntry({ type: "session", key });
          const sidebarEntries = scope.context.navigation.snapshot.sidebarEntries.filter(
            (candidate) => candidate !== entry,
          );
          scope.context.navigation.update({ sidebarEntries });
        },
        selectSession: (key) => owner.onPaneSessionChange?.(owner.paneId, key),
        sidebarSessionStatusFilter: () => "active",
        knownSessionGroups: () =>
          collectKnownSessionGroups(
            scope.sessions.state.groups,
            scope.sessions.state.result?.sessions ?? [],
          ),
      },
      state: () => owner.state,
      draftSignal,
      beginRename: (state) => {
        if (owner.state !== state || !owner.presented) {
          return null;
        }
        const currentScope = owner.captureHeaderSessionActionScope(true);
        if (!currentScope) {
          return null;
        }
        const currentOwner = owner.headerOutcomeOwner;
        return {
          scope: currentScope,
          isCurrent: () =>
            owner.state === state && owner.isHeaderSessionActionCurrent(currentScope, currentOwner),
          publishError: (error) => owner.publishHeaderError(error, currentOwner),
        };
      },
    });
  } catch (error) {
    if (isCurrent(scope)) {
      owner.publishHeaderError(error, outcomeOwner);
    }
  }
}
