import { ErrorCodes, GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import type {
  SessionsPatchManyParams,
  SessionsPatchManyResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { SESSION_ARCHIVE_REQUEST_OPTIONS } from "../../../../src/shared/session-archive-timeout.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { registerSessionRecoveryEnglish } from "../../i18n/locales/en-session-recovery.ts";
import { formatUiError } from "../format-error.ts";
import { showToast } from "../toast.ts";
import {
  requestSessionCreate,
  type SessionCreateParams,
  type SessionCreateRequestOptions,
} from "./create.ts";
import {
  changesSessionPlacement,
  type SessionPatch,
  type SessionPatchOptions,
  type SessionPatchResult,
  type SessionPatchRoute,
} from "./patch.ts";
import { expectedPlacement, isPlacementExpectation } from "./placement-guards.ts";
import { projectSessionArchiveFields } from "./session-archive-state.ts";
import { resolveSessionCreateParams } from "./session-create-params.ts";
import { releaseSessionPatchPreview, type SessionPatchPreview } from "./session-deferred-patch.ts";
import type { Deletion, SessionDeletionOperationsHost } from "./session-deletions.ts";
import { sessionListAgentMatcher } from "./session-list-query.ts";
import type { createSessionModelOverrides } from "./session-model-overrides.ts";
import { registerSessionMutationOperations } from "./session-mutation-operations.ts";
import type { SessionMutationsHost } from "./session-mutations-host.ts";
import { projectSessionPatchRowFields } from "./session-patch-row-facts.ts";
import {
  type PendingRowTarget,
  type createOptimisticRowField,
  type SessionPinFields,
  resolvePendingConversation,
} from "./session-pending-rows.ts";
import type { SessionPermissionClaim } from "./session-permission-projection.ts";
import { buildSessionRequestParams, requestSessionPatch } from "./session-requests.ts";
import type { createSessionRowLocalPatch } from "./session-row-local-patch.ts";
import type {
  SessionConnectionScope,
  SessionRefreshOutcome,
  SessionCreateReconciliation,
  SessionRequestClient,
} from "./session-types.ts";

registerSessionRecoveryEnglish();

export function isRejectedSessionMutation(error: unknown): boolean {
  return (
    error instanceof GatewayProtocolRequestError &&
    (error.gatewayCode === ErrorCodes.INVALID_REQUEST ||
      error.gatewayCode === ErrorCodes.FORBIDDEN ||
      error.gatewayCode === ErrorCodes.APPROVAL_NOT_FOUND)
  );
}

function holdsPlacement(
  row: GatewaySessionRow,
  patch: { category?: string | null; sidebarParentKey?: string | null; sidebarRoot?: boolean },
) {
  return (
    (patch.category === undefined || (row.category ?? null) === (patch.category?.trim() || null)) &&
    (patch.sidebarParentKey === undefined ||
      (row.sidebarParentKey ?? null) === patch.sidebarParentKey) &&
    (patch.sidebarRoot === undefined || (row.sidebarRoot === true) === patch.sidebarRoot)
  );
}

async function readPlacementForRetry(
  client: SessionRequestClient,
  key: string,
  patch: SessionPatch,
  options: SessionPatchOptions,
  before: GatewaySessionRow | undefined,
  lost: unknown,
) {
  const { session } = await client.request<{ session?: GatewaySessionRow | null }>(
    "sessions.describe",
    buildSessionRequestParams(key, options.agentId),
  );
  const saved = Boolean(session && holdsPlacement(session, patch));
  const unchanged =
    session &&
    before &&
    session.sessionId === before.sessionId &&
    Boolean(session.sidebarParentHidden) === Boolean(before.sidebarParentHidden) &&
    (!before.sidebarParentHidden || session.updatedAt === before.updatedAt) &&
    holdsPlacement(session, {
      category: before.category ?? null,
      sidebarParentKey: before.sidebarParentKey ?? null,
      sidebarRoot: before.sidebarRoot === true,
    });
  if (!session || (!saved && !unchanged)) {
    throw lost;
  }
  const current = expectedPlacement(session);
  return { saved, patch: saved ? { ...patch, ...current } : { ...current, ...patch } };
}

function finishPlacementAfterReconnect(
  host: SessionMutationsHost,
  key: string,
  patch: SessionPatch,
  options: SessionPatchOptions,
  owner: {
    placementBefore: GatewaySessionRow | undefined;
    ownsPlacement: () => boolean;
    resendPlacement: (patch: SessionPatch) => Promise<SessionPatchResult | null>;
  },
  lost: unknown,
): void {
  const before = owner.placementBefore;
  const agentId = before?.agentId ?? options.agentId ?? "";
  const fail = (error: unknown) =>
    showToast({
      severity: "error",
      message: t("connection.sessionMoveFailed", { error: formatUiError(error) }),
    });
  const queued = host.defer({
    key: `sessions.patch:${agentId}:${key}:${Object.keys(patch).toSorted().join(",")}`,
    group: `sessions.lifecycle:${agentId}:${key}`,
    run: async (client) => {
      if (!owner.ownsPlacement()) {
        return;
      }
      let resend: SessionPatch;
      try {
        const retry = await readPlacementForRetry(client, key, patch, options, before, lost);
        if (!owner.ownsPlacement()) {
          return;
        }
        resend = retry.patch;
      } catch (error) {
        if (!owner.ownsPlacement()) {
          return;
        }
        if (host.snapshot().phase === "connected" || isRejectedSessionMutation(error)) {
          fail(error);
        } else {
          finishPlacementAfterReconnect(host, key, patch, options, owner, lost);
        }
        return;
      }
      try {
        await owner.resendPlacement(resend);
      } catch (error) {
        showToast({ severity: "error", message: formatUiError(error) });
      }
    },
  });
  if (!queued) {
    fail(lost);
  }
}

export async function reconcileConfirmedSessionConnection(
  host: SessionMutationsHost,
  scope: SessionConnectionScope,
  agentId?: string | null,
): Promise<boolean> {
  const replacement = host.connection.capture();
  if (!replacement || replacement.client !== scope.client) {
    return false;
  }
  let refreshError: string | undefined;
  try {
    const outcome = await host.reconcileMutation(agentId);
    refreshError = outcome.status === "failed" ? outcome.error : undefined;
  } catch (error) {
    refreshError = formatUiError(error);
  }
  if (!host.connection.isCurrent(replacement)) {
    return false;
  }
  host.publish(
    {
      ...host.readState(),
      error: refreshError
        ? t("connection.sessionOperationCompletedPreviousConnectionWithRefreshError", {
            error: refreshError,
          })
        : t("connection.sessionOperationCompletedPreviousConnection"),
    },
    "operation",
  );
  return true;
}

export type SessionPlacement = {
  identity: (row: import("../../api/types.ts").GatewaySessionRow) => string | null;
  rowPatches: Pick<
    ReturnType<typeof createOptimisticRowField>,
    "hasPending" | "observe" | "clear" | "applyRow"
  >[];
  roots?: ReturnType<typeof createRootPreviews>;
  pinnedMoves?: ReturnType<typeof createPinnedMovePreviews>;
};

function createRootPreviews(host: SessionMutationsHost, placement: SessionPlacement) {
  const pending = new Map<string, { sessionId: string; uncertain: boolean }>();
  placement.rowPatches.push({
    hasPending: (identity?: string) =>
      identity === undefined ? pending.size > 0 : pending.has(identity),
    applyRow: (row) => row,
    clear: () => pending.clear(),
    observe(row, names, identity) {
      const entry = identity && pending.get(identity);
      if (
        identity &&
        entry &&
        entry.uncertain &&
        entry.sessionId === row.sessionId &&
        names.includes("sidebarRoot")
      ) {
        pending.delete(identity);
      }
    },
  });
  return {
    /** Every fact preview() reads besides the row. */
    facts: () => [...pending].map(([identity, entry]) => `root\0${identity}\0${entry.sessionId}`),
    preview(row: import("../../api/types.ts").GatewaySessionRow) {
      if (!pending.size) {
        return false;
      }
      const identity = placement.identity(row);
      return Boolean(
        identity && row.sessionId && pending.get(identity)?.sessionId === row.sessionId,
      );
    },
    start(target: PendingRowTarget) {
      const entry = { sessionId: target.sessionId, uncertain: false };
      pending.set(target.identity, entry);
      host.notifyPendingChange();
      return (uncertain: boolean) => {
        if (pending.get(target.identity) !== entry) {
          return;
        }
        if (uncertain) {
          entry.uncertain = true;
          return;
        }
        pending.delete(target.identity);
        host.notifyPendingChange();
      };
    },
  };
}

function createPinnedMovePreviews(
  host: SessionMutationsHost,
  placement: SessionPlacement,
  snapshot: () => ReturnType<SessionMutationsHost["snapshot"]>,
) {
  const pending = new Map<string, { sessionId: string; uncertain: boolean }>();
  placement.rowPatches.push({
    hasPending: (identity?: string) =>
      identity === undefined ? pending.size > 0 : pending.has(identity),
    applyRow: (row) => row,
    clear: () => pending.clear(),
    observe(row, names, identity) {
      const entry = identity && pending.get(identity);
      if (
        identity &&
        entry &&
        entry.uncertain &&
        entry.sessionId === row.sessionId &&
        (names.includes("category") || names.includes("sidebarRoot"))
      ) {
        pending.delete(identity);
      }
    },
  });
  return {
    facts: () =>
      [...pending].map(([identity, entry]) => `pin-move\0${identity}\0${entry.sessionId}`),
    preview(row: { key: string; agentId?: string | null; sessionId?: string }): boolean {
      if (!pending.size || !row.sessionId) {
        return false;
      }
      const conversation = resolvePendingConversation(
        snapshot(),
        row.key,
        row.agentId ?? undefined,
      );
      const entry = conversation && pending.get(conversation.identity);
      return Boolean(entry && entry.sessionId === row.sessionId);
    },
    start(target: PendingRowTarget) {
      const entry = { sessionId: target.sessionId, uncertain: false };
      pending.set(target.identity, entry);
      host.notifyPendingChange();
      return (uncertain: boolean) => {
        if (pending.get(target.identity) !== entry) {
          return;
        }
        if (uncertain) {
          entry.uncertain = true;
          return;
        }
        pending.delete(target.identity);
        host.notifyPendingChange();
      };
    },
    retire(key: string, agentId?: string | null) {
      if (!pending.size) {
        return;
      }
      const conversation = resolvePendingConversation(snapshot(), key, agentId ?? undefined);
      if (conversation && pending.delete(conversation.identity)) {
        host.notifyPendingChange();
      }
    },
  };
}

export async function runSessionPatch(
  host: SessionMutationsHost,
  scope: SessionConnectionScope,
  key: string,
  patchParams: SessionPatch,
  options: SessionPatchOptions,
  owner: {
    hasSettingsPatch: boolean;
    patchSnapshot: ReturnType<SessionMutationsHost["snapshot"]>;
    pendingTarget: () => PendingRowTarget | null;
    startOptimisticPatch: () => void;
    settleOptimisticPatch: (completed: boolean, rowPatchConfirmed: boolean) => void;
    adoptPredecessorReceipt: () => void;
    unsubscribeReceipt: (() => void) | undefined;
    settingsTargetWasReplaced: () => boolean;
    canDispatchSettings: () => boolean;
    ownsSettingsPatch: () => boolean;
    placement: SessionPlacement;
    releaseUncertainCategory: () => void;
    ownsPlacement: () => boolean;
    placementBefore: GatewaySessionRow | undefined;
    resendPlacement: (patch: SessionPatch) => Promise<SessionPatchResult | null>;
    patchRowLocal: ReturnType<typeof createSessionRowLocalPatch>;
  },
): Promise<SessionPatchResult | null> {
  const {
    hasSettingsPatch,
    patchSnapshot,
    startOptimisticPatch,
    adoptPredecessorReceipt,
    unsubscribeReceipt,
    settingsTargetWasReplaced,
    canDispatchSettings,
    patchRowLocal,
  } = owner;
  const refreshCategory = (refreshScope: SessionConnectionScope, agentId?: string | null): void => {
    const foreground = host.readState();
    const ownsForeground = sessionListAgentMatcher(agentId)(foreground.agentId);
    const isErrorCurrent = () => {
      const current = host.readState();
      return (
        ownsForeground &&
        host.connection.isCurrent(refreshScope) &&
        current.agentId === foreground.agentId &&
        current.result === foreground.result &&
        current.resultCached === foreground.resultCached
      );
    };
    const report = (error: string) => {
      if (isErrorCurrent()) {
        host.publish(
          { ...host.readState(), error: t("connection.sessionMoveRefreshFailed", { error }) },
          "operation",
        );
      }
    };
    void host
      .reconcileMutation(agentId, isErrorCurrent)
      .then((outcome) => {
        if (outcome.status === "failed") {
          report(outcome.error);
        }
      })
      .catch((error: unknown) => report(formatUiError(error)));
  };
  const reportFailedPlacement = (error: unknown, agentId?: string | null): Error => {
    void host.reconcileMutation(agentId).catch(() => undefined);
    const failure = new Error(t("connection.sessionMoveFailed", { error: formatUiError(error) }));
    host.publish({ ...host.readState(), error: failure.message }, "operation");
    return failure;
  };
  let rowPatchConfirmed = false;
  let writeConfirmed = false;
  let savedPlacement = false;
  let permissionProjection: SessionPermissionClaim | undefined;
  let finishPreview: ((uncertain: boolean) => void) | undefined;
  let finishPinnedMove: ((uncertain: boolean) => void) | undefined;
  const settleOptimisticPatch = (completed: boolean) => {
    finishPreview?.(false);
    finishPinnedMove?.(false);
    finishPinnedMove = undefined;
    owner.settleOptimisticPatch(completed, rowPatchConfirmed);
  };
  try {
    if (options.waitFor) {
      await options.waitFor;
      if (!host.connection.isCurrent(scope)) {
        settleOptimisticPatch(false);
        return null;
      }
      adoptPredecessorReceipt();
      if (settingsTargetWasReplaced()) {
        settleOptimisticPatch(false);
        return null;
      }
    }
    let pendingTarget = owner.pendingTarget();
    if (options.canDispatch?.() === false) {
      settleOptimisticPatch(false);
      return null;
    }
    if (!host.connection.isCurrent(scope) || !canDispatchSettings()) {
      settleOptimisticPatch(false);
      return null;
    }
    startOptimisticPatch();
    if (
      options.previewSidebarRoot &&
      pendingTarget &&
      options.expectedSessionId === pendingTarget.sessionId &&
      patchParams.sidebarRoot === true &&
      Object.keys(patchParams).every(
        (field) => field === "sidebarRoot" || isPlacementExpectation(field),
      )
    ) {
      const roots = (owner.placement.roots ??= createRootPreviews(host, owner.placement));
      finishPreview = roots.start(pendingTarget);
    }
    if (
      options.previewPinnedMove &&
      pendingTarget &&
      options.expectedSessionId === pendingTarget.sessionId &&
      patchParams.category !== undefined
    ) {
      const pinnedMoves = (owner.placement.pinnedMoves ??= createPinnedMovePreviews(
        host,
        owner.placement,
        () => host.snapshot(),
      ));
      finishPinnedMove = pinnedMoves.start(pendingTarget);
    }
    if (Object.hasOwn(patchParams, "permissionMode")) {
      permissionProjection = host.claimPermissionProjection(
        key,
        options.agentId,
        options.expectedSessionId,
      );
    }
    const confirmFields = pendingTarget ? host.capturePatchFields(pendingTarget) : undefined;
    const requestOptions =
      hasSettingsPatch && pendingTarget
        ? { ...options, expectedSessionId: pendingTarget.sessionId }
        : options;
    const request = requestSessionPatch(scope.client, key, patchParams, requestOptions);
    const result = await (changesSessionPlacement(patchParams)
      ? request.catch(async (error: unknown) => {
          if (
            isRejectedSessionMutation(error) ||
            !host.connection.isCurrent(scope) ||
            !owner.ownsPlacement()
          ) {
            throw error;
          }
          const retry = await readPlacementForRetry(
            scope.client,
            key,
            patchParams,
            options,
            owner.placementBefore,
            error,
          );
          if (!owner.ownsPlacement()) {
            throw error;
          }
          return requestSessionPatch(scope.client, key, retry.patch, requestOptions).catch(
            (retryError: unknown) => {
              savedPlacement = retry.saved;
              throw retryError;
            },
          );
        })
      : request);
    writeConfirmed = true;
    if (!host.connection.isCurrent(scope)) {
      settleOptimisticPatch(false);
      return (await reconcileConfirmedSessionConnection(host, scope, options.agentId))
        ? result
        : null;
    }
    options.onConfirmed?.(result);
    pendingTarget = owner.pendingTarget();
    rowPatchConfirmed =
      pendingTarget !== null &&
      result.entry.sessionId === pendingTarget.sessionId &&
      resolvePendingConversation(patchSnapshot, result.key, pendingTarget.agentId)?.identity ===
        pendingTarget.identity;
    if (pendingTarget && rowPatchConfirmed) {
      const confirm = confirmFields ?? host.capturePatchFields(pendingTarget);
      const readCutoff = host.readRevision();
      const rowFields = projectSessionPatchRowFields(patchParams, result);
      for (const fields of rowFields) {
        confirm({
          key: pendingTarget.key,
          agentId: pendingTarget.agentId,
          sessionId: pendingTarget.sessionId,
          updatedAt: result.entry.updatedAt ?? null,
          readCutoff,
          fields,
        });
      }
    }
    if (permissionProjection) {
      const confirmation = permissionProjection.confirm({
        sessionId: result.entry?.sessionId,
        permissionMode: result.entry?.permissionMode,
        updatedAt: result.entry?.updatedAt,
      });
      if (confirmation === "superseded") {
        settleOptimisticPatch(true);
        return result;
      }
      const confirmedTarget = resolvePendingConversation(patchSnapshot, key, options.agentId);
      if (confirmation === "confirmed" && confirmedTarget && result.entry?.sessionId) {
        patchRowLocal(
          key,
          {
            permissionMode: result.entry?.permissionMode,
            ...(result.entry?.updatedAt === undefined ? {} : { updatedAt: result.entry.updatedAt }),
          },
          { agentId: confirmedTarget.agentId, sessionId: result.entry.sessionId },
        );
      }
    }
    if (
      patchParams.category !== undefined &&
      Object.keys(patchParams).every(
        (name) => name === "category" || name === "pinned" || isPlacementExpectation(name),
      )
    ) {
      settleOptimisticPatch(true);
      if (!options.deferListRefresh) {
        refreshCategory(scope, options.agentId);
      }
      return result;
    }
    let refreshOutcome: SessionRefreshOutcome = { status: "refreshed" };
    const confirmedRead =
      rowPatchConfirmed && patchParams.unread === false && Object.keys(patchParams).length === 1;
    if (!options.deferListRefresh && !confirmedRead) {
      if (Object.hasOwn(patchParams, "permissionMode")) {
        refreshOutcome = await host.reconcileMutation(
          options.agentId,
          permissionProjection?.isCurrent,
        );
      } else {
        await host.reconcileMutation(options.agentId);
      }
      if (!host.connection.isCurrent(scope)) {
        settleOptimisticPatch(false);
        return (await reconcileConfirmedSessionConnection(host, scope, options.agentId))
          ? result
          : null;
      }
      if (permissionProjection?.isCurrent() === false) {
        settleOptimisticPatch(true);
        return result;
      }
    }
    settleOptimisticPatch(true);
    return refreshOutcome.status === "failed"
      ? { ...result, listRefreshError: refreshOutcome.error }
      : result;
  } catch (error) {
    const uncertainPlacement =
      changesSessionPlacement(patchParams) && !writeConfirmed && !isRejectedSessionMutation(error);
    const superseded = !owner.ownsPlacement();
    if (uncertainPlacement) {
      finishPreview?.(true);
      finishPreview = undefined;
      finishPinnedMove?.(true);
      finishPinnedMove = undefined;
      owner.releaseUncertainCategory();
    }
    try {
      if (
        !writeConfirmed &&
        host.connection.isCurrent(scope) &&
        !settingsTargetWasReplaced() &&
        owner.ownsSettingsPatch()
      ) {
        options.onRejected?.(error);
      }
    } finally {
      settleOptimisticPatch(writeConfirmed);
    }
    if (!host.connection.isCurrent(scope)) {
      if (uncertainPlacement && !superseded) {
        finishPlacementAfterReconnect(host, key, patchParams, options, owner, error);
      }
      return null;
    }
    if (uncertainPlacement && (superseded || savedPlacement)) {
      void host.reconcileMutation(options.agentId).catch(() => undefined);
      return null;
    }
    if (uncertainPlacement) {
      throw reportFailedPlacement(error, options.agentId);
    }
    if (options.ownsModelOverride?.() !== false && !settingsTargetWasReplaced()) {
      host.publish({ ...host.readState(), error: formatUiError(error) }, "operation");
    }
    throw error;
  } finally {
    unsubscribeReceipt?.();
  }
}

export async function runSessionDeferredPatch(
  host: SessionMutationsHost,
  patch: SessionPatchRoute,
  preview: SessionPatchPreview,
  patchParams: SessionPatch,
  options: SessionPatchOptions,
): Promise<void> {
  const { target } = preview;
  try {
    const result = await patch(target.key, patchParams, {
      ...options,
      agentId: target.agentId,
      expectedSessionId: target.sessionId,
      deferListRefresh: false,
    });
    const error = host.readState().error;
    if (result === null && error) {
      showToast({ severity: "error", message: error });
    }
  } catch (error) {
    showToast({ severity: "error", message: formatUiError(error) });
  } finally {
    releaseSessionPatchPreview(preview);
    options.onDeferredSettled?.();
  }
}

export function runDeferredSessionDelete(
  record: Deletion,
  scope: SessionConnectionScope,
  host: SessionDeletionOperationsHost,
): Promise<void> {
  return import("./session-delete-operation.ts").then(
    ({ runDeferredSessionDelete: run }) => run(record, scope, host),
    (error: unknown) => {
      if (host.owns(record)) {
        host.rollback(record);
        host.reportError(formatUiError(error));
      }
    },
  );
}

export async function createSessionResult(
  host: SessionMutationsHost,
  scope: SessionConnectionScope,
  params: SessionCreateParams,
  options: SessionCreateRequestOptions & { reconciliation?: SessionCreateReconciliation },
  owner: {
    preparedWorkSessionKeys: Set<string>;
    modelOverrides: Pick<ReturnType<typeof createSessionModelOverrides>, "set">;
    reportError: (scope: SessionConnectionScope, error: unknown) => void;
  },
) {
  if (!host.connection.isCurrent(scope) || options.signal?.aborted) {
    return null;
  }
  const { currentSessionKey, ...requestParams } = params;
  const result = await requestSessionCreate(
    scope.client,
    {
      ...requestParams,
      ...resolveSessionCreateParams(currentSessionKey, params.agentId),
    },
    options,
  );
  if (!host.connection.isCurrent(scope)) {
    return (await reconcileConfirmedSessionConnection(host, scope, params.agentId)) ? result : null;
  }
  host.notifyCreated(result.key, result.entry, requestParams.agentId);
  if (requestParams.worktree === true || Boolean(requestParams.execNode?.trim())) {
    owner.preparedWorkSessionKeys.add(result.key.trim());
  }
  if (requestParams.model?.trim()) {
    owner.modelOverrides.set(result.key, requestParams.model, true);
  } else if (owner.preparedWorkSessionKeys.has(result.key)) {
    host.publish({ ...host.readState() });
  }
  const reconciliation = host.reconcileMutation(params.agentId, undefined, true);
  if (options.reconciliation === "background") {
    void reconciliation.catch((error: unknown) => owner.reportError(scope, error));
  } else {
    await reconciliation;
    if (!host.connection.isCurrent(scope)) {
      return (await reconcileConfirmedSessionConnection(host, scope, params.agentId))
        ? result
        : null;
    }
  }
  return result;
}

export async function patchSessionBatch(
  host: SessionMutationsHost,
  scope: SessionConnectionScope,
  snapshot: ReturnType<SessionMutationsHost["snapshot"]>,
  targets: SessionsPatchManyParams["targets"],
  patchParams: SessionsPatchManyParams["patch"],
): Promise<SessionsPatchManyResult | null> {
  if (!host.connection.isCurrent(scope)) {
    return null;
  }
  const { archived, pinned } = patchParams;
  const pin: SessionPinFields | { pinned: true } | undefined =
    pinned === true
      ? { pinned: true }
      : pinned === false
        ? { pinned: false, pinnedAt: undefined }
        : undefined;
  const fields =
    archived === undefined
      ? pin
      : { ...projectSessionArchiveFields(archived), ...(archived ? undefined : pin) };
  const confirmations = fields
    ? targets.map((target) => {
        const identity = resolvePendingConversation(snapshot, target.key, target.agentId);
        const sessionId = target.expectedSessionId?.trim();
        if (!identity || !sessionId) {
          return null;
        }
        const owned = { ...identity, sessionId };
        return { owned, confirm: host.capturePatchFields(owned) };
      })
    : [];
  const result = await requestSessionPatchMany(scope.client, { targets, patch: patchParams });
  if (!host.connection.isCurrent(scope)) {
    return result;
  }
  if (fields) {
    const readCutoff = host.readRevision();
    result.outcomes.forEach((outcome, index) => {
      const confirmation = confirmations[index];
      if (outcome.ok && confirmation) {
        confirmation.confirm({
          key: confirmation.owned.key,
          agentId: confirmation.owned.agentId,
          sessionId: confirmation.owned.sessionId,
          updatedAt: null,
          readCutoff,
          fields,
        });
      }
    });
  }
  return result;
}

export function requestSessionPatchMany(
  client: SessionRequestClient,
  params: SessionsPatchManyParams,
): Promise<SessionsPatchManyResult> {
  return params.patch.archived === true
    ? client.request<SessionsPatchManyResult>(
        "sessions.patchMany",
        params,
        SESSION_ARCHIVE_REQUEST_OPTIONS,
      )
    : client.request<SessionsPatchManyResult>("sessions.patchMany", params);
}

registerSessionMutationOperations({
  reconcileConfirmedSessionConnection,
  runSessionPatch,
  runSessionDeferredPatch,
  runDeferredSessionDelete,
  patchSessionBatch,
  createSessionResult,
});
