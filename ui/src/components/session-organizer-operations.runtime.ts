import type { WorktreesRemoveResult } from "../../../packages/gateway-protocol/src/index.js";
import { serializeSidebarEntry } from "../app-navigation.ts";
import { loadSettings, patchSettings } from "../app/settings.ts";
import { t } from "../i18n/index.ts";
import { registerNewSessionSetupEnglish } from "../i18n/locales/en-new-session-setup.ts";
import { registerSessionOrganizationEnglish } from "../i18n/locales/en-session-organization.ts";
import { formatUiError } from "../lib/format-error.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import type { SessionOwnerOption } from "../lib/session-owner.ts";
import { resolveSessionRenamePatch } from "../lib/session-rename.ts";
import { sessionDeleteConfirmationMessage } from "../lib/sessions/session-delete-confirmation.ts";
import { isSubagentSessionKey, resolveUiSessionRowAgentId } from "../lib/sessions/session-key.ts";
import {
  formatPreservedWorktreeConfirmation,
  formatPreservedWorktreesNotice,
} from "../lib/sessions/worktree-preservation.ts";
import { showToast } from "../lib/toast.ts";
import type {
  SidebarRecentSession,
  SidebarSessionMutationResult,
  SidebarSessionMutationScope,
} from "./app-sidebar-session-types.ts";
import { requestCloudWorkerStop } from "./cloud-worker-stop.runtime.ts";
import { showConfirmDialog, type ConfirmDialogSkipPreference } from "./confirm-dialog.ts";
import { showInputDialog } from "./input-dialog.tsx";
import {
  confirmWithBoundAutomations,
  withBoundAutomationNotice,
} from "./session-automation-confirm.tsx";
import type { SessionMenuAction } from "./session-menu-solid.tsx";
import { archiveSessionsWithUndo } from "./session-organizer-archive.runtime.ts";
import {
  patchSessionRows,
  requireSessionMutationAccess,
} from "./session-organizer-batch-mutations.ts";
import type { SessionActionHost, SessionActionRow } from "./session-organizer-batch-mutations.ts";
import { rememberSessionGroup, type SessionGroupActionHost } from "./session-organizer-catalog.ts";
import { patchSession } from "./session-organizer-patch.runtime.ts";
import type { SessionOrganizerDependencies } from "./session-organizer.ts";
import {
  formatBatchSessionRemovalError,
  withSessionWorkspaceRecovery,
} from "./session-workspace-recovery.runtime.ts";

registerSessionOrganizationEnglish();

registerNewSessionSetupEnglish();

export type { SessionActionHost, SessionActionRow } from "./session-organizer-batch-mutations.ts";
// The organizer loads this module as a single namespace, so the catalog
// operations stay reachable under their original names after the split.
export {
  deleteSessionGroup,
  renameSessionGroup,
  reorderSidebarSection,
  updateSessionGroupDefaults,
} from "./session-organizer-catalog.ts";

export { patchSession } from "./session-organizer-patch.runtime.ts";

export { setSessionInvolvement } from "./session-organizer-batch-mutations.ts";
export {
  archiveSessionGroupWithUndo,
  archiveSessionWithUndo,
  confirmRunningSessionsArchive,
  promoteSession,
  snoozeSessionWithUndo,
} from "./session-organizer-archive.runtime.ts";

/**
 * Session deletes are the repeatable, per-row destructive action here, so they
 * carry an opt-out. Stopping a cloud worker and removing a preserved worktree
 * deliberately get none: the first is a rare shared-resource action and the
 * second destroys the only copy of uncommitted work.
 */
function sessionDeleteSkipPreference(
  scope: SidebarSessionMutationScope,
): ConfirmDialogSkipPreference {
  return {
    skipped: loadSettings().sessionDeleteConfirm === false,
    remember: () => {
      patchSettings({ sessionDeleteConfirm: false });
      // A mounted Settings -> Appearance rereads settings only on this
      // notification; without it its toggle keeps showing the stale value
      // while deletes already skip the prompt.
      scope.context.theme.refresh();
    },
  };
}

// Delete always confirms; bound automations add an unskippable pause warning.
function confirmSessionDelete(
  sessions: readonly SessionActionRow[],
  options: { title: string; message: string; skipPreference?: ConfirmDialogSkipPreference },
  scope: SidebarSessionMutationScope,
): Promise<boolean> {
  const dialog = {
    ...options,
    confirmLabel: t("common.delete"),
    danger: true,
    signal: scope.signal,
  };
  return confirmWithBoundAutomations(
    {
      action: "delete",
      sessions,
      gateway: scope.gateway,
      selectedAgentId: scope.selectedAgentId,
      signal: scope.signal,
    },
    (notice) => showConfirmDialog(notice ? withBoundAutomationNotice(dialog, notice) : dialog),
    Boolean,
  );
}

/** One confirm and one preserved-worktrees alert for the whole selection. */
export async function deleteSessionsBatch(
  deps: SessionOrganizerDependencies,
  rows: readonly SidebarRecentSession[],
  scope: SidebarSessionMutationScope,
) {
  if (rows.length === 0) {
    return;
  }
  const confirmed = await confirmSessionDelete(
    rows,
    {
      title: t("sessionsView.deleteSessionsTitle", { count: String(rows.length) }),
      message: sessionDeleteConfirmationMessage(rows),
      skipPreference: sessionDeleteSkipPreference(scope),
    },
    scope,
  );
  // A reconnect or a replaced sessions capability can land while the modal is
  // open, so the captured scope is revalidated before any delete leaves here.
  // Checked ahead of `confirmed`: a retired scope aborts the dialog to `false`
  // too, so without this order the operator's lost intent would look like an
  // ordinary cancel instead of the reconnect that actually dropped it.
  if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
    showToast({
      severity: "error",
      message: t("sessionsView.deleteSessionsStale", { count: String(rows.length) }),
    });
    return;
  }
  if (!confirmed) {
    return;
  }
  const requests = rows.map((row) => ({
    key: row.key,
    agentId: resolveUiSessionRowAgentId(row, scope.selectedAgentId),
    deleteTranscript: true,
    ...(row.sessionId ? { expectedSessionId: row.sessionId } : {}),
    ...(row.archived === true ? { archivedOnly: true } : {}),
  }));
  for (const params of requests) {
    if (
      !requireSessionMutationAccess(deps, scope, {
        method: "sessions.delete",
        params,
        allowDeferred: true,
      })
    ) {
      return;
    }
  }
  try {
    const result = await scope.sessions.deleteMany(requests);
    if (result.queued?.length) {
      return;
    }
    if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
      if (result.preservedWorktrees.length > 0) {
        showToast({
          severity: undefined,
          message: formatPreservedWorktreesNotice(result.preservedWorktrees),
        });
      }
      return;
    }
    if (deps.sidebarSessionStatusFilter() !== "active") {
      await deps.sessionData.refreshSidebarSessions(scope.selectedAgentId);
      if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
        return;
      }
    }
    if (result.preservedWorktrees.length > 0) {
      window.alert(formatPreservedWorktreesNotice(result.preservedWorktrees));
      if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
        return;
      }
    }
    if (result.errors.length > 0) {
      deps.sessionData.publishSessionMutationError(
        scope,
        result.errors.map(({ error }) => formatBatchSessionRemovalError(error)).join("; "),
      );
    }
  } catch (error) {
    deps.sessionData.publishSessionMutationError(scope, error);
  }
}

/**
 * Reading a parent also acknowledges the hidden runs folded into its unread state.
 * These reads are implicit, so they stay conditional: a manual unread marker on a
 * run, including one set after this snapshot, survives at the Gateway.
 */
async function acknowledgeUnreadHiddenRuns(
  deps: SessionActionHost,
  rows: readonly SidebarRecentSession[],
  scope: SidebarSessionMutationScope,
): Promise<void> {
  const selected = new Set(rows.map((row) => row.key));
  const runs = new Map<string, SidebarRecentSession>();
  for (const run of rows.flatMap((row) => row.subagentSummary?.unreadHiddenRuns ?? [])) {
    if (!selected.has(run.key)) {
      runs.set(run.key, run);
    }
  }
  if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
    return;
  }
  await scope.sessions.acknowledgeHiddenRuns([...runs.values()], {
    agentId: scope.selectedAgentId ?? undefined,
    publishErrors: true,
  });
}

// A child may temporarily render as a root while its parent is archived.
// Pinnability retains the durable lineage; hidden workers are never promoted.
function needsGroupPromotion(session: SessionActionRow): boolean {
  return (
    !isSubagentSessionKey(session.key) &&
    !session.sidebarRoot &&
    (session.isChild === true || session.pinnable === false)
  );
}

async function moveSessionRowsToCategory(
  deps: SessionActionHost,
  rows: readonly SidebarRecentSession[],
  category: string | null,
  scope: SidebarSessionMutationScope,
): Promise<SessionActionRow[] | null> {
  const successful: SessionActionRow[] = [];
  // Keep caller order and batch together only rows needing the same placement.
  for (let start = 0; start < rows.length;) {
    const promote = needsGroupPromotion(rows[start]!);
    let end = start + 1;
    while (end < rows.length && needsGroupPromotion(rows[end]!) === promote) {
      end += 1;
    }
    const result = await patchSessionRows(
      deps,
      rows.slice(start, end),
      { category, ...(promote ? { sidebarRoot: true } : {}) },
      scope,
    );
    if (!result) {
      return null;
    }
    if (category !== null) {
      for (const row of result) {
        deps.pruneSidebarSessionEntry(row.key);
      }
    }
    successful.push(...result);
    start = end;
  }
  return successful;
}

export async function runBatchSessionAction(
  deps: SessionOrganizerDependencies,
  action: SessionMenuAction,
  rows: SidebarRecentSession[],
  allUnread: boolean,
  scope: SidebarSessionMutationScope,
): Promise<void> {
  switch (action.kind) {
    case "toggle-unread":
      await patchSessionRows(deps, rows, { unread: !allUnread }, scope, { sessionScope: true });
      if (allUnread) {
        await acknowledgeUnreadHiddenRuns(deps, rows, scope);
      }
      break;
    case "move-to-group": {
      if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
        return;
      }
      const toMove: SidebarRecentSession[] = [];
      for (const row of rows) {
        if ((row.category ?? null) !== action.category || needsGroupPromotion(row)) {
          toMove.push(row);
        } else if (action.category !== null) {
          deps.pruneSidebarSessionEntry(row.key);
        }
      }
      await moveSessionRowsToCategory(deps, toMove, action.category, scope);
      break;
    }
    case "toggle-archived":
      if (rows.every((row) => row.archived === true)) {
        await patchSessionRows(deps, rows, { archived: false }, scope, { sessionScope: true });
      } else {
        await archiveSessionsWithUndo(
          deps,
          rows.filter((row) => row.archived !== true),
          scope,
        );
      }
      break;
    case "delete":
      await deleteSessionsBatch(deps, rows, scope);
      break;
    default:
      break;
  }
}

export type SessionRenameHost = SessionActionHost & {
  readonly sessionData: SessionActionHost["sessionData"] &
    Pick<
      SessionOrganizerDependencies["sessionData"],
      "beginSessionMutation" | "sessionDraftSignal" | "sessionMutationError"
    >;
};

export async function renameSession(
  deps: SessionRenameHost,
  session: SessionActionRow & Pick<SidebarRecentSession, "renameValue" | "userLabel">,
  scope: SidebarSessionMutationScope,
): Promise<void> {
  if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
    return;
  }
  const canSubmit = () =>
    readSessionMethodAccess(scope.gateway.snapshot, {
      method: "sessions.patch",
      params: { key: session.key, label: null },
      sessionScope: true,
      session,
      allowDeferred: true,
    }).allowed;
  if (!canSubmit()) {
    return;
  }
  await showInputDialog({
    signal: deps.sessionData.sessionDraftSignal,
    gateway: scope.gateway,
    canSubmit,
    title: t("sessionsView.renameSessionPrompt"),
    defaultValue: session.renameValue,
    submit: async (value) => {
      const patch = resolveSessionRenamePatch(value, session.renameValue, session.userLabel);
      if (!patch) {
        return null;
      }
      const currentScope = deps.sessionData.beginSessionMutation(true);
      if (!currentScope) {
        return t("sessionsView.actionRequiresConnection");
      }
      let failure: string | null = null;
      const result = await patchSession(deps, session, patch, currentScope, {
        sessionScope: true,
        handleError: (error) => {
          const message = formatUiError(error);
          const duplicateName = /^label already in use:/iu.test(message);
          failure = duplicateName ? t("sessionsView.sessionNameInUse") : message;
          return duplicateName;
        },
      });
      return result === "completed"
        ? null
        : (failure ??
            deps.sessionData.sessionMutationError ??
            t(
              result === "stale"
                ? "sessionsView.renameSessionStale"
                : "sessionsView.renameSessionFailed",
            ));
    },
  });
}

export async function assignSessionOwner(
  deps: SessionActionHost,
  session: Pick<SidebarRecentSession, "key" | "agentId">,
  owner: Pick<SessionOwnerOption, "type" | "id">,
  scope: SidebarSessionMutationScope,
): Promise<void> {
  if (
    !requireSessionMutationAccess(deps, scope, {
      method: "sessions.assignOwner",
      params: { key: session.key, owner },
      requiredScope: "operator.write",
    })
  ) {
    return;
  }
  try {
    await scope.sessions.assignOwner(session.key, owner, {
      agentId: resolveUiSessionRowAgentId(session, scope.selectedAgentId),
    });
  } catch (error) {
    if (deps.sessionData.isSessionMutationScopeCurrent(scope)) {
      deps.sessionData.publishSessionMutationError(scope, error);
    }
  }
}

export async function createSessionGroup(
  deps: SessionOrganizerDependencies,
  name: string,
  sessions: readonly SidebarRecentSession[],
  scope: SidebarSessionMutationScope,
): Promise<SidebarSessionMutationResult> {
  if (sessions.some((session) => !session.sessionId)) {
    deps.sessionData.publishSessionMutationError(scope, t("common.refresh"));
    return "failed";
  }
  const remembered = await rememberSessionGroup(deps, name, scope);
  if (remembered !== "completed") {
    return remembered;
  }
  // The Gateway checks the identities captured with the action. A bounded
  // roster can page them out or replace a key, so it cannot authorize the move.
  if (sessions.length > 0) {
    if (sessions.length === 1) {
      const session = sessions[0]!;
      return patchSession(
        deps,
        session,
        { category: name, ...(needsGroupPromotion(session) ? { sidebarRoot: true } : {}) },
        scope,
        { onConfirmed: () => deps.pruneSidebarSessionEntry(session.key) },
      );
    }
    const successful = await moveSessionRowsToCategory(deps, sessions, name, scope);
    if (!successful) {
      return deps.sessionData.isSessionMutationScopeCurrent(scope) ? "failed" : "stale";
    }
    return successful.length === sessions.length ? "completed" : "failed";
  }
  if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
    return "stale";
  }
  return "completed";
}

export async function assignSessionCategory(
  deps: SessionGroupActionHost,
  session: SessionActionRow,
  category: string | null,
  scope: SidebarSessionMutationScope,
  options: { resolveSession?: () => SessionActionRow | null; unpinOnMove?: boolean } = {},
): Promise<SidebarSessionMutationResult> {
  if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
    return "stale";
  }
  const catalogChanged = Boolean(category && !deps.knownSessionGroups().includes(category));
  if (category) {
    const result = await rememberSessionGroup(deps, category, scope);
    if (result !== "completed") {
      return result;
    }
  }
  const currentSession = options.resolveSession ? options.resolveSession() : session;
  if (!currentSession) {
    showToast({
      severity: catalogChanged ? "error" : undefined,
      message: t(catalogChanged ? "sessionsView.newGroupMoveSkipped" : "common.refresh"),
    });
    return "failed";
  }
  // Keep the session in Pinned until its shared placement is durable, including queued moves.
  const unpin = options.unpinOnMove
    ? () => deps.pruneSidebarSessionEntry(currentSession.key)
    : undefined;
  if ((currentSession.category ?? null) === category && !needsGroupPromotion(currentSession)) {
    unpin?.();
    return "completed";
  }
  return patchSession(
    deps,
    currentSession,
    { category, ...(needsGroupPromotion(currentSession) ? { sidebarRoot: true } : {}) },
    scope,
    { onConfirmed: unpin },
  );
}

const BACKGROUND_CHAT_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

export async function createChildSession(
  deps: SessionActionHost,
  session: SessionActionRow,
  scope: SidebarSessionMutationScope,
  options: { fork: boolean; title?: string; backgroundRunId?: string },
): Promise<SidebarSessionMutationResult> {
  if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
    return "stale";
  }
  const agentId = resolveUiSessionRowAgentId(session, scope.selectedAgentId);
  const createParams = {
    parentSessionKey: session.key,
    ...(options.backgroundRunId
      ? {
          ...(options.title?.trim() ? { displayName: options.title.trim() } : {}),
          ...(session.category ? { category: session.category } : {}),
        }
      : options.title?.trim()
        ? { label: options.title.trim() }
        : {}),
    ...(options.fork
      ? {
          fork: true,
          ...(options.backgroundRunId
            ? { forkFrom: "last-completed" as const, backgroundRunId: options.backgroundRunId }
            : (session.gatewayHasActiveRun ?? session.hasActiveRun)
              ? { forkFrom: "last-completed" as const }
              : {}),
        }
      : {}),
    agentId,
  };
  if (
    !requireSessionMutationAccess(deps, scope, {
      method: "sessions.create",
      params: createParams,
      sessionScope: true,
      session,
    })
  ) {
    return "failed";
  }
  try {
    const created = options.backgroundRunId
      ? await scope.sessions.createResult(createParams, { signal: scope.signal })
      : null;
    const key = options.backgroundRunId
      ? created?.key
      : await scope.sessions.create(createParams, { signal: scope.signal });
    if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
      return "stale";
    }
    if (created?.initialRun?.status === "rejected") {
      deps.sessionData.publishSessionMutationError(scope, created.initialRun.error);
      return "failed";
    }
    if (key && options.backgroundRunId) {
      const copy = await scope.sessions
        .patch(
          key,
          { sidebarRoot: true },
          {
            agentId,
            ...(typeof created?.entry?.sessionId === "string"
              ? { expectedSessionId: created.entry.sessionId }
              : {}),
          },
        )
        .catch(() => null);
      const placement =
        copy && "ok" in copy
          ? await patchSession(
              deps,
              session,
              { snoozedUntil: Date.now() + BACKGROUND_CHAT_SNOOZE_MS },
              scope,
              { sessionScope: true, handleError: () => true },
            )
          : "failed";
      if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
        return "stale";
      }
      if (placement !== "completed") {
        deps.sessionData.publishSessionMutationError(scope, t("sessionsView.backgroundMoveFailed"));
        return placement;
      }
      const navigation = scope.context.navigation;
      const pinned = serializeSidebarEntry({ type: "session", key: session.key });
      navigation.update({
        sidebarEntries: navigation.snapshot.sidebarEntries.map((entry) =>
          entry === pinned ? serializeSidebarEntry({ type: "session", key }) : entry,
        ),
      });
    }
    if (key) {
      deps.selectSession(key);
      return "completed";
    }
    deps.sessionData.publishSessionMutationError(
      scope,
      scope.sessions.state.error ?? t("newSession.createFailed"),
    );
  } catch (error) {
    deps.sessionData.publishSessionMutationError(scope, error);
  }
  return "failed";
}

export async function stopCloudWorker(
  deps: SessionOrganizerDependencies,
  session: SidebarRecentSession,
  scope: SidebarSessionMutationScope,
) {
  const stopAction = session.cloudWorkerStopAction;
  // The Gateway revalidates placement and run state after confirmation.
  if (!stopAction || (stopAction.blocksActiveRun && session.hasActiveRun)) {
    return;
  }
  const confirmed = await showConfirmDialog({
    title: t(`${stopAction.copyKey}Confirm`, { session: session.label }),
    message: t(`${stopAction.copyKey}Description`),
    details: t("sessionsView.stopCloudWorkerTarget", { session: session.label }),
    confirmLabel: t("sessionsView.stopCloudWorkerConfirmAction"),
    danger: true,
    signal: scope.signal,
  });
  // Checked ahead of `confirmed`: a retired scope aborts the dialog to `false`
  // too, so without this order the operator's lost intent would look like an
  // ordinary cancel instead of the reconnect that actually dropped it.
  if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
    showToast({
      severity: "error",
      message: t("sessionsView.stopCloudWorkerStale", { session: session.label }),
    });
    return;
  }
  if (!confirmed) {
    return;
  }
  if (!requireSessionMutationAccess(deps, scope, stopAction)) {
    return;
  }
  try {
    const agentId = resolveUiSessionRowAgentId(session, scope.selectedAgentId);
    await requestCloudWorkerStop(
      scope.client,
      {
        key: session.key,
        agentId,
      },
      scope.context.placementStartup,
    );
    if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
      return;
    }
    const outcome = await scope.sessions.reconcileMutation(agentId);
    if (outcome.status === "failed" && deps.sessionData.isSessionMutationScopeCurrent(scope)) {
      deps.sessionData.publishSessionMutationError(scope, outcome.error);
    }
  } catch (error) {
    deps.sessionData.publishSessionMutationError(scope, error);
  }
}

export async function deleteSession(
  deps: SessionActionHost,
  session: SessionActionRow,
  scope: SidebarSessionMutationScope,
  // The chat header shares this operation, so the opt-out is opt-in per caller:
  // only the sidebar the setting names may offer it, and the default keeps asking.
  options: { offerSkip?: boolean } = {},
) {
  const confirmed = await confirmSessionDelete(
    [session],
    {
      title: t("sessionsView.deleteSessionTitle", { session: session.label }),
      message: sessionDeleteConfirmationMessage([session]),
      ...(options.offerSkip ? { skipPreference: sessionDeleteSkipPreference(scope) } : {}),
    },
    scope,
  );
  // Checked ahead of `confirmed`: a retired scope aborts the dialog to `false`
  // too, so without this order the operator's lost intent would look like an
  // ordinary cancel instead of the reconnect that actually dropped it.
  if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
    showToast({
      severity: "error",
      message: t("sessionsView.deleteSessionStale", { session: session.label }),
    });
    return;
  }
  if (!confirmed) {
    return;
  }
  const agentId = resolveUiSessionRowAgentId(session, scope.selectedAgentId);
  const deleteParams = {
    agentId,
    deleteTranscript: true,
    ...(session.sessionId ? { expectedSessionId: session.sessionId } : {}),
    ...(session.archived === true ? { archivedOnly: true } : {}),
  };
  if (
    !requireSessionMutationAccess(deps, scope, {
      method: "sessions.delete",
      params: { key: session.key, ...deleteParams },
      allowDeferred: true,
    })
  ) {
    return;
  }
  try {
    const outcome = await withSessionWorkspaceRecovery({
      action: "delete",
      session: { ...session, agentId },
      scope,
      isCurrent: () => deps.sessionData.isSessionMutationScopeCurrent(scope),
      request: () => scope.sessions.delete(session.key, deleteParams),
    });
    if (!outcome || outcome.queued) {
      return;
    }
    if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
      if (outcome.worktreePreserved) {
        showToast({
          severity: undefined,
          message: formatPreservedWorktreesNotice([outcome.worktreePreserved]),
        });
      }
      return;
    }
    if (deps.sidebarSessionStatusFilter() !== "active") {
      await deps.sessionData.refreshSidebarSessions(agentId);
      if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
        return;
      }
    }
    if (outcome.worktreePreserved) {
      const preserved = outcome.worktreePreserved;
      const removeAccess = readSessionMethodAccess(scope.gateway.snapshot, {
        method: "worktrees.remove",
        requiredScope: "operator.admin",
      });
      if (!removeAccess.allowed) {
        window.alert(formatPreservedWorktreesNotice([preserved]));
      } else {
        const removeWorktree = await showConfirmDialog({
          title: t("sessionsView.removePreservedWorktreeTitle", { branch: preserved.branch }),
          message: formatPreservedWorktreeConfirmation(preserved),
          confirmLabel: t("common.remove"),
          danger: true,
          signal: scope.signal,
        });
        // Reconnect cancels the worktree prompt, not the confirmed deletion.
        // Report the preserved worktree without using the retired client.
        if (!deps.sessionData.isSessionMutationScopeCurrent(scope)) {
          showToast({ severity: undefined, message: formatPreservedWorktreesNotice([preserved]) });
          return;
        }
        if (removeWorktree) {
          const result = await scope.client.request<WorktreesRemoveResult>("worktrees.remove", {
            id: preserved.id,
            force: true,
            retryPreserved: true,
          });
          const error = result.preserved?.reason ?? result.snapshotError;
          if (error) {
            deps.sessionData.publishSessionMutationError(scope, error);
          }
        }
      }
    }
  } catch (error) {
    deps.sessionData.publishSessionMutationError(scope, error);
  }
}
