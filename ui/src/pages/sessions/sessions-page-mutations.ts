import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import {
  discardUnsavedGeneration,
  requestCloudWorkerStop,
  stopCloudWorkerMessage,
} from "../../components/cloud-worker-stop.runtime.ts";
import { resolveCloudWorkerStopAction } from "../../components/cloud-worker-stop.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { confirmAutomationDelete } from "../../components/session-automation-delete.ts";
import { notifyConfirmedRestore } from "../../components/session-automation-outcome.ts";
import {
  formatBatchSessionDeleteErrors,
  withSessionWorkspaceRecovery,
} from "../../components/session-workspace-recovery.runtime.ts";
import { t } from "../../i18n/index.ts";
import { registerSessionOrganizationEnglish } from "../../i18n/locales/en-session-organization.ts";
import { resolveSessionDisplayName, resolveSessionRowTitle } from "../../lib/session-display.ts";
import {
  readSessionMethodAccess,
  type SessionMethodAccessRequest,
} from "../../lib/session-method-access.ts";
import { fetchPagedSessionRows } from "../../lib/sessions/paged-session-rows.ts";
import {
  isSessionDeferredPatch,
  type SessionPatch,
  type SessionPatchResult,
} from "../../lib/sessions/patch.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import type {
  SessionDeleteTarget,
  SessionListOptions,
} from "../../lib/sessions/session-capability.ts";
import { sessionDeleteConfirmationMessage } from "../../lib/sessions/session-delete-confirmation.ts";
import { resolveUiSessionRowAgentId } from "../../lib/sessions/session-key.ts";
import { formatPreservedWorktreesNotice } from "../../lib/sessions/worktree-preservation.ts";
import { runControlUiPluginAction } from "../../plugins/control-ui-actions.ts";
import { sessionAgentId, sessionPathAgentId } from "./agent-scope.ts";
import type { SessionsPageMutationResult } from "./mutation-runner.ts";
import type { SessionsPageRequestScope } from "./request-scope.ts";
import { settleSelectedSession, type SessionDeleteRow } from "./selection.ts";
import type { SessionsPageState } from "./sessions-page-state.types.ts";

registerSessionOrganizationEnglish();

type SessionsPageMutationHost = {
  application: ApplicationContext;
  state: SessionsPageState;
  captureScope: (
    options?: Pick<SessionsPageRequestScope, "allowDeferred">,
  ) => SessionsPageRequestScope | null;
  isCurrent: (scope: SessionsPageRequestScope) => boolean;
  refresh: (scope: SessionsPageRequestScope) => Promise<void>;
  listOptions: (context: ApplicationContext) => SessionListOptions;
  reconcile: () => void;
  onDeleted: (
    scope: SessionsPageRequestScope,
    requests: SessionDeleteTarget[],
    deleted: string[],
  ) => void;
};

export function createSessionsPageMutations(host: SessionsPageMutationHost) {
  const {
    application,
    state,
    captureScope: captureRequestScope,
    isCurrent: isRequestScopeCurrent,
    refresh: refreshSessionList,
    listOptions: sessionListOptions,
  } = host;
  const pendingRestores = new Map<string, { sessionId: string }>();
  let pending = false;
  const sessionMutations = {
    get pending() {
      return pending;
    },
    retire() {
      pending = false;
      if (pendingRestores.size > 0) {
        pendingRestores.clear();
        host.reconcile();
      }
    },
    async run(
      scope: SessionsPageRequestScope,
      mutate: () => Promise<SessionsPageMutationResult | void>,
    ): Promise<SessionsPageMutationResult | void> {
      state.error = null;
      pending = true;
      let outcome: SessionsPageMutationResult | void = undefined;
      try {
        outcome = await mutate();
      } catch (error) {
        outcome = { status: "failed", error };
      } finally {
        if (isRequestScopeCurrent(scope)) {
          pending = false;
          host.reconcile();
          if (outcome && typeof outcome === "object") {
            state.error = outcome.error;
          }
        }
      }
      return isRequestScopeCurrent(scope) ? outcome : "stale";
    },
  };

  function publishRequestError(
    scope: SessionsPageRequestScope,
    error: unknown,
  ): SessionsPageMutationResult {
    if (!isRequestScopeCurrent(scope)) {
      return "stale";
    }
    state.error = error;
    return { status: "failed", error };
  }

  function mutationDisabledReason(request: SessionMethodAccessRequest): string | undefined {
    const access = readSessionMethodAccess(application.gateway.snapshot, request);
    return access.allowed ? undefined : access.reason;
  }

  function mutationAccessError(
    scope: SessionsPageRequestScope,
    request: SessionMethodAccessRequest,
  ): string | null {
    const access = readSessionMethodAccess(scope.gateway.snapshot, request);
    if (access.allowed) {
      return null;
    }
    state.error = access.reason;
    return access.reason;
  }

  function selectedDeleteDisabledReason(): string | undefined {
    for (const row of state.selectedSessions.values()) {
      const reason = mutationDisabledReason({
        method: "sessions.delete",
        allowDeferred: true,
        params: {
          key: row.key,
          ...(row.archived === true ? { archivedOnly: true } : {}),
        },
      });
      if (reason) {
        return reason;
      }
    }
    return undefined;
  }

  async function deleteSelected() {
    const rows = [...state.selectedSessions.values()];
    if (rows.length === 0 || state.loading || sessionMutations.pending) {
      return;
    }
    const scope = captureRequestScope({ allowDeferred: true });
    if (!scope) {
      return;
    }
    const [only] = rows;
    const prompt =
      only && rows.length === 1
        ? {
            title: t("sessionsView.deleteSessionTitle", {
              session: resolveSessionRowTitle(only),
            }),
            message: sessionDeleteConfirmationMessage(rows),
          }
        : {
            title: t("sessionsView.deleteSessionsTitle", { count: String(rows.length) }),
            message: sessionDeleteConfirmationMessage(rows),
          };
    const stillSelected = () => rows.every((row) => state.selectedSessions.get(row.key) === row);
    if (
      !(await confirmDelete(prompt, rows, scope, stillSelected)) ||
      !isRequestScopeCurrent(scope)
    ) {
      return;
    }
    return deleteSessions(rows.filter((row) => state.selectedSessions.get(row.key) === row));
  }

  function currentAutomationFlag(row: SessionDeleteRow): boolean | undefined {
    const current = state.result?.sessions.find(
      (entry) => entry.key === row.key && entry.sessionId === row.sessionId,
    );
    return (current ?? row).hasAutomation;
  }

  function confirmDelete(
    prompt: { title: string; message: string },
    rows: readonly SessionDeleteRow[],
    scope: SessionsPageRequestScope,
    stillSelected?: () => boolean,
  ) {
    return confirmAutomationDelete(
      scope,
      rows.map((row) => ({
        key: row.key,
        sessionId: row.sessionId,
        agentId: sessionAgentId(row.key, scope.context),
        hasAutomation: currentAutomationFlag(row),
      })),
      prompt,
      () => isRequestScopeCurrent(scope),
      stillSelected,
    );
  }

  function confirmMutation(options: {
    title: string;
    message: string;
    details?: string;
    confirmLabel?: string;
    signal?: AbortSignal;
  }) {
    return showConfirmDialog({
      confirmLabel: t("common.delete"),
      danger: true,
      ...options,
    });
  }

  async function deleteSessions(
    rows: SessionDeleteRow[],
    options: { deleteTranscript?: boolean } = {},
  ) {
    if (rows.length === 0 || state.loading || sessionMutations.pending) {
      return;
    }
    const scope = captureRequestScope({ allowDeferred: true });
    if (!scope) {
      return;
    }
    const requests = rows.map((row) => ({
      key: row.key,
      agentId: sessionAgentId(row.key, scope.context),
      ...options,
      ...(row.sessionId ? { expectedSessionId: row.sessionId } : {}),
      ...(row.archived === true ? { archivedOnly: true } : {}),
    }));
    for (const params of requests) {
      if (mutationAccessError(scope, { method: "sessions.delete", params, allowDeferred: true })) {
        return;
      }
    }
    return sessionMutations.run(scope, async () => {
      const request = async () => {
        const result = await scope.sessions.deleteMany(requests);
        if (rows.length === 1 && result.errors.length > 0) {
          throw result.errors[0]!.error;
        }
        return result;
      };
      const row = rows[0]!;
      const result =
        rows.length === 1
          ? await withSessionWorkspaceRecovery({
              action: "delete",
              session: {
                ...row,
                label: resolveSessionRowTitle(row),
                agentId: requests[0]!.agentId,
              },
              scope,
              isCurrent: () => isRequestScopeCurrent(scope),
              request,
            })
          : await request();
      if (!isRequestScopeCurrent(scope) || !result) {
        return undefined;
      }
      if (result.preservedWorktrees.length > 0) {
        window.alert(formatPreservedWorktreesNotice(result.preservedWorktrees));
      }
      if (result.deleted.length > 0) {
        host.onDeleted(scope, requests, result.deleted);
      }
      await refreshSessionList(scope);
      return result.errors.length > 0
        ? {
            status: "failed",
            error: formatBatchSessionDeleteErrors(rows, result.errors),
          }
        : "completed";
    });
  }

  async function deleteAllArchived() {
    const scope = captureRequestScope();
    if (!scope || state.loading || sessionMutations.pending || state.preparingArchivedDelete) {
      return;
    }
    state.preparingArchivedDelete = true;
    let rows: GatewaySessionRow[];
    try {
      const {
        search: _deepLinkSearch,
        agentId: _linkedAgentId,
        ...filters
      } = sessionListOptions(scope.context);
      const agentId = scope.context.agentSelection.state.scopeId?.trim();
      const listOptions = { ...filters, ...(agentId ? { agentId } : {}), excludeSubagents: true };
      const listed = await fetchPagedSessionRows({
        list: (offset) => scope.sessions.list({ ...listOptions, limit: 1000, offset }),
        isCurrent: () => isRequestScopeCurrent(scope),
        missingResultError: t("sessionsView.deleteArchivedListMissing"),
        stalledPaginationError: t("sessionsView.deleteArchivedListStalled"),
        incompletePaginationError: t("sessionsView.deleteArchivedListIncomplete"),
      });
      if (!listed) {
        return;
      }
      rows = listed;
    } catch (error) {
      return publishRequestError(scope, error);
    } finally {
      if (isRequestScopeCurrent(scope)) {
        state.preparingArchivedDelete = false;
      }
    }
    const archivedRows = rows.filter((row) => row.archived === true);
    if (archivedRows.length === 0) {
      return;
    }
    if (
      !(await confirmDelete(
        {
          title: t("sessionsView.deleteAllArchivedTitle", { count: String(archivedRows.length) }),
          message: sessionDeleteConfirmationMessage(archivedRows),
        },
        archivedRows,
        scope,
      )) ||
      !isRequestScopeCurrent(scope)
    ) {
      return;
    }
    return deleteSessions(archivedRows, { deleteTranscript: true });
  }

  async function deleteSessionFromMenu(row: GatewaySessionRow) {
    const label = resolveSessionRowTitle(row);
    const scope = captureRequestScope({ allowDeferred: true });
    if (
      !scope ||
      !(await confirmDelete(
        {
          title: t("sessionsView.deleteSessionTitle", { session: label }),
          message: sessionDeleteConfirmationMessage([row]),
        },
        [row],
        scope,
      )) ||
      !isRequestScopeCurrent(scope)
    ) {
      return;
    }
    return deleteSessions([row]);
  }

  async function stopCloudWorker(row: GatewaySessionRow) {
    const stopAction = resolveCloudWorkerStopAction(row.placement);
    if (!stopAction || (stopAction.blocksActiveRun && row.hasActiveRun === true)) {
      return;
    }
    const scope = captureRequestScope();
    const session = resolveSessionDisplayName(row.key, row);
    const discardGeneration = discardUnsavedGeneration(row);
    if (
      !scope ||
      !(await confirmMutation({
        title: t(`${stopAction.copyKey}Confirm`, { session }),
        message: stopCloudWorkerMessage(stopAction, discardGeneration),
        details: t("sessionsView.stopCloudWorkerTarget", { session }),
        confirmLabel: t("sessionsView.stopCloudWorkerConfirmAction"),
        signal: scope.signal,
      })) ||
      !isRequestScopeCurrent(scope) ||
      mutationAccessError(scope, stopAction)
    ) {
      return;
    }
    const current = state.result?.sessions.find((entry) => entry.key === row.key);
    if (
      discardGeneration !== undefined &&
      discardUnsavedGeneration(current) !== discardGeneration
    ) {
      return publishRequestError(scope, t("sessionsView.stopCloudWorkerStale", { session }));
    }
    return sessionMutations.run(scope, async () => {
      const agentId = resolveUiSessionRowAgentId(row, sessionPathAgentId(row.key, scope.context));
      await requestCloudWorkerStop(
        scope.client,
        {
          key: row.key,
          ...(agentId ? { agentId } : {}),
        },
        scope.context.placementStartup,
        discardGeneration,
      );
      if (isRequestScopeCurrent(scope)) {
        await refreshSessionList(scope);
      }
      return "completed";
    });
  }

  async function patchSession(
    key: string,
    patch: SessionPatch,
    scope: SessionsPageRequestScope | null = captureRequestScope({
      allowDeferred: isSessionDeferredPatch(patch),
    }),
    expectedSessionId?: string,
    options: {
      onConfirmed?: (result: SessionPatchResult) => void;
      onSettled?: (confirmed: boolean) => void;
      sessionScope?: boolean;
    } = {},
  ): Promise<SessionsPageMutationResult> {
    let { onSettled } = options;
    let confirmed = false;
    const settle = (result: boolean) => {
      onSettled?.(result);
      onSettled = undefined;
    };
    if (!scope) {
      settle(false);
      state.error = t("sessionsView.actionRequiresConnection");
      return { status: "failed", error: t("sessionsView.actionRequiresConnection") };
    }
    if (typeof patch.archived === "boolean" && !expectedSessionId?.trim()) {
      settle(false);
      state.error = t("sessionsView.lifecycleIdentityRequired");
      return {
        status: "failed",
        error: t("sessionsView.lifecycleIdentityRequired"),
      };
    }
    const agentId = sessionAgentId(key, scope.context);
    const row = state.result?.sessions.find((entry) => entry.key === key);
    const accessError = mutationAccessError(scope, {
      method: "sessions.patch",
      allowDeferred: scope.allowDeferred && isSessionDeferredPatch(patch),
      sessionScope: options.sessionScope,
      session: row,
      params: {
        key,
        ...patch,
        ...(agentId ? { agentId } : {}),
      },
    });
    if (accessError) {
      settle(false);
      return { status: "failed", error: accessError };
    }
    const snapshot = scope.gateway.snapshot;
    const preview =
      patch.archived === false &&
      Object.keys(patch).length === 1 &&
      state.statusFilter === "archived" &&
      row?.archived === true &&
      expectedSessionId &&
      row.sessionId === expectedSessionId &&
      snapshot.phase === "connected" &&
      !snapshot.deferredIntentCount &&
      !snapshot.deferredIntentDraining
        ? { sessionId: expectedSessionId }
        : undefined;
    state.error = null;
    try {
      if (preview) {
        pendingRestores.set(key, preview);
        host.reconcile();
      }
      let onConfirmed = options.onConfirmed;
      if (patch.archived === false) {
        const presentation = gatewayPresentationScope(scope.gateway);
        const selection = application.agentSelection.state.selectedId;
        const deferred =
          snapshot.phase !== "connected" ||
          snapshot.deferredIntentCount ||
          snapshot.deferredIntentDraining;
        onConfirmed = (receipt) => {
          options.onConfirmed?.(receipt);
          const active = deferred ? captureRequestScope() : scope;
          if (
            !active ||
            active.client !== scope.client ||
            active.sessions !== scope.sessions ||
            gatewayPresentationScope(active.gateway) !== presentation ||
            application.agentSelection.state.selectedId !== selection
          ) {
            return;
          }
          notifyConfirmedRestore(
            active,
            {
              key,
              agentId,
              sessionId: expectedSessionId,
              label: resolveSessionDisplayName(key, row),
            },
            receipt,
            () => isRequestScopeCurrent(active),
          );
        };
      }
      const request = () =>
        scope.sessions.patch(key, patch, {
          agentId,
          ...(expectedSessionId ? { expectedSessionId } : {}),
          ...(onSettled ? { onDeferredSettled: () => settle(confirmed) } : {}),
          ...(onConfirmed || onSettled
            ? {
                onConfirmed: (receipt) => {
                  confirmed = true;
                  onConfirmed?.(receipt);
                },
              }
            : {}),
        });
      const patched =
        patch.archived === true
          ? await withSessionWorkspaceRecovery({
              action: "archive",
              session: {
                key,
                sessionId: expectedSessionId,
                label: resolveSessionDisplayName(key, row),
                agentId,
              },
              scope,
              isCurrent: () => isRequestScopeCurrent(scope),
              request,
            })
          : await request();
      if (!patched || !("queued" in patched)) {
        settle(Boolean(patched));
      }
      if (!isRequestScopeCurrent(scope)) {
        return "stale";
      }
      if (!patched) {
        return "stale";
      }
      if ("queued" in patched) {
        return "completed";
      }
      await refreshSessionList(scope);
      if (!isRequestScopeCurrent(scope)) {
        return "stale";
      }
      const selected = state.selectedSessions;
      state.selectedSessions = settleSelectedSession(selected, key, patched.entry.sessionId);
      return "completed";
    } catch (error) {
      settle(false);
      return publishRequestError(scope, error);
    } finally {
      if (preview && pendingRestores.get(key) === preview) {
        pendingRestores.delete(key);
        if (isRequestScopeCurrent(scope)) {
          host.reconcile();
        }
      }
    }
  }

  async function forkSession(
    key: string,
    fromLastCompleted = false,
    explicitAgentId?: string,
  ): Promise<SessionsPageMutationResult | void> {
    const scope = captureRequestScope();
    if (!scope) {
      return;
    }
    const agentId =
      key === "global" && explicitAgentId ? explicitAgentId : sessionAgentId(key, scope.context);
    const createParams = {
      parentSessionKey: key,
      fork: true,
      ...(fromLastCompleted ? { forkFrom: "last-completed" as const } : {}),
      ...(agentId ? { agentId } : {}),
    };
    if (
      mutationAccessError(scope, {
        method: "sessions.create",
        params: createParams,
        sessionScope: true,
        session: state.result?.sessions.find((row) => row.key === key),
      })
    ) {
      return;
    }
    state.error = null;
    try {
      const forked = await scope.sessions.createResult(createParams, { signal: scope.signal });
      if (!isRequestScopeCurrent(scope)) {
        return "stale";
      }
      if (forked) {
        const forkedKey = forked.key;
        scope.context.navigate("chat", {
          ...sessionNavigationTarget({
            context: scope.context,
            face: "chat",
            sessionKey: forkedKey,
            agentId: agentId ?? sessionPathAgentId(forkedKey, scope.context),
          }).options,
          hash: "",
        });
      }
      return forked ? "completed" : "stale";
    } catch (error) {
      return publishRequestError(scope, error);
    }
  }

  async function runPluginAction(
    id: string,
    target: Pick<GatewaySessionRow, "key" | "sessionId">,
  ): Promise<SessionsPageMutationResult | void> {
    const scope = captureRequestScope();
    if (!scope) {
      return;
    }
    state.error = null;
    try {
      await runControlUiPluginAction({
        runtime: scope.context.plugins,
        id,
        placement: "session",
        sessionKey: target.key,
        session: state.result?.sessions.find(
          (row) => row.key === target.key && row.sessionId === target.sessionId,
        ),
        signal: scope.signal,
        isCurrent: () => isRequestScopeCurrent(scope),
      });
      return isRequestScopeCurrent(scope) ? "completed" : "stale";
    } catch (error) {
      return publishRequestError(scope, error);
    }
  }
  function assignOwner(
    row: GatewaySessionRow,
    owner: Parameters<ApplicationContext["sessions"]["assignOwner"]>[1],
  ): Promise<SessionsPageMutationResult | void> | void {
    const scope = captureRequestScope();
    if (!scope) {
      state.error = t("sessionsView.actionRequiresConnection");
      return;
    }
    if (
      mutationAccessError(scope, {
        method: "sessions.assignOwner",
        params: { key: row.key, owner },
        requiredScope: "operator.write",
      })
    ) {
      return;
    }
    return sessionMutations.run(scope, async () => {
      const assigned = await scope.sessions.assignOwner(row.key, owner);
      return assigned ? "completed" : "stale";
    });
  }

  return {
    isRestoring: (row: Pick<GatewaySessionRow, "key" | "sessionId">) => {
      const preview = pendingRestores.get(row.key);
      return preview !== undefined && preview.sessionId === row.sessionId;
    },
    deleteSelected,
    deleteAllArchived,
    deleteSessionFromMenu,
    stopCloudWorker,
    patchSession,
    forkSession,
    runPluginAction,
    assignOwner,
    accessError: mutationAccessError,
    disabledReason: mutationDisabledReason,
    selectedDeleteDisabledReason,
    publishError: publishRequestError,
    retire: () => {
      sessionMutations.retire();
      state.preparingArchivedDelete = false;
    },
  };
}
