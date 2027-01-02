import { t } from "../i18n/index.ts";
import { registerSessionOrganizationSharedEnglish } from "../i18n/locales/en-session-organization-shared.ts";
import "../lib/sessions/session-mutation-operations.runtime.ts";
import { isSessionDeferredPatch, type SessionPatchOptions } from "../lib/sessions/patch.ts";
import { expectedSessionPlacement } from "../lib/sessions/placement-guards.ts";
import { resolveUiSessionRowAgentId } from "../lib/sessions/session-key.ts";
import type {
  SidebarSessionMutationResult,
  SidebarSessionMutationScope,
  SidebarSessionPatch,
} from "./app-sidebar-session-types.ts";
import {
  notifySessionAutomationChange,
  requireSessionMutationAccess,
} from "./session-organizer-batch-mutations.ts";
import type { SessionActionHost, SessionActionRow } from "./session-organizer-batch-mutations.ts";
import { withSessionWorkspaceRecovery } from "./session-workspace-recovery.runtime.ts";

registerSessionOrganizationSharedEnglish();

export async function patchSession(
  host: SessionActionHost,
  session: SessionActionRow,
  requested: SidebarSessionPatch,
  scope: SidebarSessionMutationScope,
  refresh: {
    deferListRefresh?: boolean;
    sessionScope?: boolean;
    previewSidebarRoot?: boolean;
    previewPinnedMove?: boolean;
    onConfirmed?: SessionPatchOptions["onConfirmed"];
    onDeferredSettled?: SessionPatchOptions["onDeferredSettled"];
    handleError?: (error: unknown) => boolean;
  } = {},
): Promise<SidebarSessionMutationResult> {
  if (!host.sessionData.isSessionMutationScopeCurrent(scope)) {
    return "stale";
  }
  const patch =
    requested.sidebarParentKey === undefined
      ? requested
      : { ...expectedSessionPlacement(session), ...requested };
  const agentId = resolveUiSessionRowAgentId(session, scope.selectedAgentId);
  const requestParams = {
    key: session.key,
    ...patch,
    agentId,
    ...(session.sessionId ? { expectedSessionId: session.sessionId } : {}),
  };
  if (
    (typeof patch.archived === "boolean" || patch.snoozedUntil !== undefined) &&
    !session.sessionId?.trim()
  ) {
    host.sessionData.publishSessionMutationError(
      scope,
      t("sessionsView.lifecycleIdentityRequired"),
    );
    return "failed";
  }
  if (
    !requireSessionMutationAccess(host, scope, {
      method: "sessions.patch",
      params: requestParams,
      allowDeferred: isSessionDeferredPatch(patch),
      sessionScope: refresh.sessionScope,
      session,
    })
  ) {
    return "failed";
  }
  try {
    const snapshot = scope.gateway.snapshot;
    const queuedLifecycle =
      typeof patch.archived === "boolean" &&
      (snapshot.phase !== "connected" ||
        snapshot.deferredIntentCount ||
        snapshot.deferredIntentDraining);
    const request = () =>
      scope.sessions.patch(session.key, patch, {
        agentId,
        ...(session.sessionId ? { expectedSessionId: session.sessionId } : {}),
        ...(refresh.deferListRefresh ? { deferListRefresh: true } : {}),
        ...(refresh.previewSidebarRoot ? { previewSidebarRoot: true } : {}),
        ...(refresh.previewPinnedMove ? { previewPinnedMove: true } : {}),
        ...(queuedLifecycle || refresh.onConfirmed
          ? {
              onConfirmed: (result) => {
                if (
                  queuedLifecycle &&
                  typeof patch.archived === "boolean" &&
                  host.sessionData.isSessionMutationScopeCurrent(scope)
                ) {
                  notifySessionAutomationChange(host, scope, session, patch.archived, result);
                }
                if (
                  queuedLifecycle &&
                  patch.archived &&
                  host.sessionData.isSessionMutationScopeCurrent(scope)
                ) {
                  host.pruneSidebarSessionEntry(session.key);
                }
                refresh.onConfirmed?.(result);
              },
            }
          : {}),
        ...(refresh.onDeferredSettled ? { onDeferredSettled: refresh.onDeferredSettled } : {}),
      });
    const patched =
      patch.archived === true
        ? await withSessionWorkspaceRecovery({
            action: "archive",
            session: { ...session, agentId },
            scope,
            isCurrent: () => host.sessionData.isSessionMutationScopeCurrent(scope),
            request,
          })
        : await request();
    if (!host.sessionData.isSessionMutationScopeCurrent(scope)) {
      return "stale";
    }
    if (!patched) {
      if (scope.sessions.state.error) {
        host.sessionData.publishSessionMutationError(scope, scope.sessions.state.error);
      }
      return "failed";
    }
    if ("queued" in patched) {
      return "completed";
    }
    if (!queuedLifecycle && typeof patch.archived === "boolean") {
      notifySessionAutomationChange(host, scope, session, patch.archived, patched);
    }
    if (patch.pinned === false || patch.archived === true) {
      host.pruneSidebarSessionEntry(session.key);
    }
    if (!refresh.deferListRefresh && host.sidebarSessionStatusFilter() !== "active") {
      await host.sessionData.refreshSidebarSessions(agentId);
      if (!host.sessionData.isSessionMutationScopeCurrent(scope)) {
        return "stale";
      }
    }
    return "completed";
  } catch (error) {
    if (!host.sessionData.isSessionMutationScopeCurrent(scope)) {
      return "stale";
    }
    if (!refresh.handleError?.(error)) {
      host.sessionData.publishSessionMutationError(scope, error);
    }
    return "failed";
  }
}
