import { retryControlUiImport } from "../app/stale-chunk-reload.ts";
import { t } from "../i18n/index.ts";
import { registerSessionOrganizationSharedEnglish } from "../i18n/locales/en-session-organization-shared.ts";
import {
  readSessionMethodAccess,
  type SessionMethodAccessRequest,
} from "../lib/session-method-access.ts";
import { isSessionDeferredPatch, type SessionPatchOptions } from "../lib/sessions/patch.ts";
import { isSubagentSessionKey, resolveUiSessionRowAgentId } from "../lib/sessions/session-key.ts";
import { showToast } from "../lib/toast.ts";
import type {
  SidebarSessionMutationResult,
  SidebarSessionMutationScope,
  SidebarSessionPatch,
} from "./app-sidebar-session-types.ts";
import type { SessionActionHost, SessionActionRow } from "./session-organizer-batch-mutations.ts";
import type { SessionGroupActionHost } from "./session-organizer-catalog.ts";

registerSessionOrganizationSharedEnglish();

export function requireSessionMutationAccess(
  deps: SessionActionHost,
  scope: SidebarSessionMutationScope,
  request: SessionMethodAccessRequest,
): boolean {
  const access = readSessionMethodAccess(scope.gateway.snapshot, request);
  if (access.allowed) {
    return true;
  }
  deps.sessionData.publishSessionMutationError(scope, access.reason);
  return false;
}

export function needsGroupPromotion(session: SessionActionRow): boolean {
  return (
    !isSubagentSessionKey(session.key) &&
    !session.sidebarRoot &&
    (session.isChild === true || session.pinnable === false)
  );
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
  const catalogChanged = category && !deps.knownSessionGroups().includes(category);
  if (catalogChanged) {
    const { rememberSessionGroup } = await retryControlUiImport(
      () => import("./session-organizer-catalog.ts"),
    );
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
  const promote = needsGroupPromotion(currentSession);
  const unpin = options.unpinOnMove
    ? () => deps.pruneSidebarSessionEntry(currentSession.key)
    : undefined;
  if ((currentSession.category ?? null) === category && !promote) {
    unpin?.();
    return "completed";
  }
  return patchSession(
    deps,
    currentSession,
    { category, ...(promote ? { sidebarRoot: true } : {}) },
    scope,
    { onConfirmed: unpin },
  );
}

export async function patchSession(
  host: SessionActionHost,
  session: SessionActionRow,
  patch: SidebarSessionPatch,
  scope: SidebarSessionMutationScope,
  refresh: {
    deferListRefresh?: boolean;
    sessionScope?: boolean;
    previewSidebarRoot?: boolean;
    onConfirmed?: SessionPatchOptions["onConfirmed"];
    onDeferredSettled?: SessionPatchOptions["onDeferredSettled"];
    handleError?: (error: unknown) => boolean;
  } = {},
): Promise<SidebarSessionMutationResult> {
  if (!host.sessionData.isSessionMutationScopeCurrent(scope)) {
    return "stale";
  }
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
    const queuedArchive =
      patch.archived === true &&
      (snapshot.phase !== "connected" ||
        snapshot.deferredIntentCount ||
        snapshot.deferredIntentDraining);
    const request = () =>
      scope.sessions.patch(session.key, patch, {
        agentId,
        ...(session.sessionId ? { expectedSessionId: session.sessionId } : {}),
        ...(refresh.deferListRefresh ? { deferListRefresh: true } : {}),
        ...(refresh.previewSidebarRoot ? { previewSidebarRoot: true } : {}),
        ...(queuedArchive || refresh.onConfirmed
          ? {
              onConfirmed: (result) => {
                if (queuedArchive) {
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
        ? await (
            await retryControlUiImport(() => import("./session-workspace-recovery.runtime.ts"))
          ).withSessionWorkspaceRecovery({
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
