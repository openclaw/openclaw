import type {
  SessionOwner,
  SessionsAssignOwnerParams,
  SessionsAssignOwnerResult,
  SessionsPatchManyParams,
  SessionsPatchManyResult,
  SessionsSetInvolvementParams,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { formatUiError } from "../format-error.ts";
import type { SessionCreateParams, SessionCreateRequestOptions } from "./create.ts";
import {
  changesSessionPlacement,
  type SessionPatch,
  type SessionPatchOptions,
  type SessionPatchResult,
  type SessionPatchRoute,
} from "./patch.ts";
import { mapSessionResultRows } from "./reconcile.ts";
import { createSessionArchiveState } from "./session-archive-state.ts";
import { createOptimisticArchivePatches, deferSessionPatch } from "./session-deferred-patch.ts";
import { createHiddenRunReads } from "./session-hidden-run-reads.ts";
import { createSessionModelOverrides } from "./session-model-overrides.ts";
import { withSessionMutationOperations } from "./session-mutation-operations.ts";
import type { SessionMutationsHost } from "./session-mutations-host.ts";
import {
  capturePendingRowReplacement,
  createOptimisticCategoryPatches,
  createOptimisticRowField,
  createOptimisticPinPatches,
  createOptimisticSettingsPatches,
  optimisticSessionRowFields,
  resolvePendingConversation,
  resolvePendingRowTarget,
  resolvePredecessorRowTarget,
  pendingRowIdentity,
} from "./session-pending-rows.ts";
import { requestSessionReset } from "./session-requests.ts";
import { createSessionRowLocalPatch } from "./session-row-local-patch.ts";
import type {
  SessionConnectionScope,
  SessionArchiveVisibility,
  SessionCreateReconciliation,
  SessionResetOptions,
  SessionResetResult,
} from "./session-types.ts";

type SessionInvolvementWrite =
  typeof import("./session-involvement-write.runtime.ts").setSessionInvolvement;

export function createSessionMutations(host: SessionMutationsHost) {
  const reportError = (scope: SessionConnectionScope, error: unknown) => {
    if (host.connection.isCurrent(scope)) {
      host.publish({ ...host.readState(), error: formatUiError(error) }, "operation");
    }
  };
  const modelOverrides = createSessionModelOverrides(host);
  const archiveState = createSessionArchiveState(
    host.publishedRow,
    () => host.publish({ ...host.readState() }),
    host.archiveFields,
  );
  const preparedWorkSessionKeys = new Set<string>();
  const latestPlacements = new Map<string, symbol>();
  const claimPlacement = (key: string, patchParams: SessionPatch, agentId?: string | null) => {
    if (!changesSessionPlacement(patchParams)) {
      return () => true;
    }
    const target = JSON.stringify([agentId ?? null, key.trim()]);
    const claim = Symbol(target);
    latestPlacements.set(target, claim);
    return () => latestPlacements.get(target) === claim;
  };
  const patchRowLocal = createSessionRowLocalPatch(host);

  const optimisticPins = createOptimisticPinPatches(host);
  const optimisticCategories = createOptimisticCategoryPatches(host);
  const metadataFields = {
    label: createOptimisticRowField(host, "label"),
    icon: createOptimisticRowField(host, "icon"),
    color: createOptimisticRowField(host, "color"),
  };
  const optimisticSnooze = createOptimisticRowField(host, "snoozedUntil");
  const involvement = createOptimisticRowField(host, "hiddenFromInvolvingMe");
  const optimisticUnread = createOptimisticRowField(host, "unread");
  const acknowledgeHiddenRuns = createHiddenRunReads(host, optimisticUnread);
  const optimisticArchive = createOptimisticArchivePatches(host);
  const settingsPatches = createOptimisticSettingsPatches(host);
  const rowPatches: Array<
    Pick<
      ReturnType<typeof createOptimisticRowField>,
      "hasPending" | "applyRow" | "observe" | "clear"
    >
  > = [
    optimisticPins,
    optimisticCategories,
    involvement,
    optimisticUnread,
    optimisticSnooze,
    optimisticArchive,
    ...Object.values(metadataFields),
    ...settingsPatches.owners,
  ];
  const placement: import("./session-mutation-operations.runtime.ts").SessionPlacement = {
    rowPatches,
    identity: (row) => pendingRowIdentity(host.snapshot(), row),
  };
  const hasPendingRowPatches = (identity?: string) =>
    rowPatches.some((owner) => owner.hasPending(identity));
  const applyPendingRow = (
    row: GatewaySessionRow,
    sourceAgentId?: string | null,
  ): GatewaySessionRow => {
    if (!hasPendingRowPatches()) {
      return row;
    }
    const identity = pendingRowIdentity(host.snapshot(), row, sourceAgentId);
    return rowPatches.reduce((current, owner) => owner.applyRow(current, identity), row);
  };

  const reconcileConfirmedPreviousConnection = async (
    scope: SessionConnectionScope,
    agentId?: string | null,
  ) =>
    withSessionMutationOperations((runtime) =>
      runtime.reconcileConfirmedSessionConnection(host, scope, agentId),
    );

  const createResult = async (
    params: SessionCreateParams = {},
    options: SessionCreateRequestOptions & { reconciliation?: SessionCreateReconciliation } = {},
  ) => {
    const scope = host.connection.capture();
    if (!scope) {
      return null;
    }
    try {
      return await withSessionMutationOperations((runtime) =>
        runtime.createSessionResult(host, scope, params, options, {
          preparedWorkSessionKeys,
          modelOverrides,
          reportError,
        }),
      );
    } catch (error) {
      if (options.signal?.aborted || !host.connection.isCurrent(scope)) {
        return null;
      }
      reportError(scope, error);
      throw error;
    }
  };

  const create = async (
    params: SessionCreateParams = {},
    options?: SessionCreateRequestOptions,
  ) => {
    try {
      return (await createResult(params, options))?.key ?? null;
    } catch {
      return null;
    }
  };

  const patchNow = (
    key: string,
    patchParams: SessionPatch,
    options: SessionPatchOptions = {},
  ): Promise<SessionPatchResult | null> => {
    const scope = host.connection.capture();
    if (!scope) {
      return Promise.resolve(null);
    }
    const managesModelOverride = Object.hasOwn(patchParams, "model");
    const canDispatchSettings = () =>
      !settingsTargetWasReplaced() && options.canDispatch?.() !== false;
    const startSettingsPatch = settingsPatches.prepare(patchParams, canDispatchSettings);
    const hasSettingsPatch = managesModelOverride || startSettingsPatch !== null;
    const normalizedKey = key.trim();
    const patchSnapshot = host.snapshot();
    const pendingConversation =
      hasSettingsPatch ||
      patchParams.label !== undefined ||
      patchParams.icon !== undefined ||
      patchParams.color !== undefined ||
      changesSessionPlacement(patchParams) ||
      patchParams.snoozedUntil !== undefined ||
      patchParams.pinned !== undefined ||
      patchParams.unread === false ||
      patchParams.archived !== undefined ||
      patchParams.boardFace !== undefined ||
      patchParams.boardPresentation !== undefined
        ? resolvePendingConversation(patchSnapshot, normalizedKey, options.agentId)
        : null;
    let pendingTarget = resolvePendingRowTarget(
      host,
      patchSnapshot,
      pendingConversation,
      options.expectedSessionId,
    );
    const managesThinkingClaim = Object.hasOwn(patchParams, "thinkingLevel");
    let resumeThinkingClaim = managesThinkingClaim
      ? host.suspendThink(normalizedKey, options.agentId)
      : undefined;
    const settingsTargetWasReplaced = capturePendingRowReplacement(
      host,
      patchSnapshot,
      hasSettingsPatch ? pendingConversation : null,
      () => pendingTarget,
    );
    const settingsPatchTarget = pendingTarget ?? pendingConversation;
    const settingsPatchClaims = [
      [settingsPatchTarget, startSettingsPatch?.(settingsPatchTarget) ?? []] as const,
    ];
    const modelPatch = modelOverrides.preparePatch(key, patchParams, options, scope);
    const nextPinned = patchParams.pinned === true;
    let pinPatchToken: symbol | null = null;
    let snoozePatchToken: symbol | null = null;
    let unreadPatchToken: symbol | null = null;
    let categoryPatchToken: symbol | null = null;
    const displayClaims: Array<readonly [typeof metadataFields.label, symbol | null]> = [];
    const startOptimisticPatch = () => {
      if (displayClaims.length === 0 && pendingTarget) {
        for (const field of ["label", "icon", "color"] as const) {
          if (patchParams[field] !== undefined) {
            const owner = metadataFields[field];
            displayClaims.push([
              owner,
              owner.prepare(() => patchParams[field]?.trim() || undefined)(pendingTarget),
            ]);
          }
        }
      }
      if (patchParams.category !== undefined && !categoryPatchToken && pendingTarget) {
        categoryPatchToken = optimisticCategories.start(
          pendingTarget,
          patchParams.category?.trim() || undefined,
          Boolean(
            options.previewPinnedMove && options.expectedSessionId === pendingTarget.sessionId,
          ),
        );
      }
      if (patchParams.snoozedUntil !== undefined && !snoozePatchToken && pendingTarget) {
        snoozePatchToken = optimisticSnooze.prepare(() => patchParams.snoozedUntil ?? undefined)(
          pendingTarget,
        );
      }
      modelPatch.start();
      if (patchParams.pinned !== undefined && !pinPatchToken && pendingTarget) {
        pinPatchToken = optimisticPins.start(pendingTarget, nextPinned);
      }
      if (patchParams.unread === false && !unreadPatchToken && pendingTarget) {
        unreadPatchToken = optimisticUnread.prepare(() => false)(pendingTarget);
      }
    };
    const placementBefore = options.placementBefore ?? host.publishedRow(key);
    const ownsPlacement = claimPlacement(key, patchParams, options.agentId);
    if (!options.waitFor) {
      startOptimisticPatch();
    }
    const settleOptimisticPatch = (completed: boolean, rowPatchConfirmed: boolean) => {
      modelPatch.settle(completed);
      if (managesThinkingClaim) {
        if (completed) {
          host.clearThink(normalizedKey, options.agentId);
        } else {
          resumeThinkingClaim?.();
        }
        resumeThinkingClaim = undefined;
      }
      for (const [target, tokens] of [
        [
          pendingTarget,
          [
            [optimisticPins, pinPatchToken],
            [optimisticUnread, unreadPatchToken],
            [optimisticSnooze, snoozePatchToken],
            [optimisticCategories, categoryPatchToken],
            ...displayClaims,
          ],
        ],
        ...settingsPatchClaims,
      ] as const) {
        if (!target) {
          continue;
        }
        for (const [owner, token] of tokens) {
          if (token) {
            owner.settle(
              target,
              token,
              completed && rowPatchConfirmed,
              host.connection.isCurrent(scope),
            );
          }
        }
      }
    };
    const adoptPredecessorReceipt = () => {
      if (!host.connection.isCurrent(scope) || !hasSettingsPatch) {
        return;
      }
      const target = resolvePredecessorRowTarget(
        patchSnapshot,
        pendingConversation,
        pendingTarget,
        options,
      );
      if (target) {
        pendingTarget = target;
        if (canDispatchSettings()) {
          settingsPatchClaims.push([pendingTarget, startSettingsPatch?.(pendingTarget) ?? []]);
        }
      }
    };
    const ownsSettingsPatch = () =>
      settingsPatchClaims.some(
        ([target, tokens]) =>
          target && tokens.some(([owner, token]) => token && owner.owns(target, token)),
      );
    const unsubscribeReceipt = options.waitFor
      ? options.predecessorReceipt?.subscribe(adoptPredecessorReceipt)
      : undefined;
    if (options.waitFor) {
      adoptPredecessorReceipt();
    }
    const execution = withSessionMutationOperations(
      (runtime) =>
        runtime.runSessionPatch(host, scope, key, patchParams, options, {
          placement,
          hasSettingsPatch,
          patchSnapshot,
          pendingTarget: () => pendingTarget,
          startOptimisticPatch,
          settleOptimisticPatch,
          adoptPredecessorReceipt,
          unsubscribeReceipt,
          settingsTargetWasReplaced,
          canDispatchSettings,
          ownsSettingsPatch,
          placementBefore,
          ownsPlacement,
          resendPlacement: (resend) =>
            patchNow(key, resend, {
              ...options,
              placementBefore,
              waitFor: undefined,
              predecessorReceipt: undefined,
            }),
          releaseUncertainCategory() {
            if (categoryPatchToken && pendingTarget) {
              const wasPinnedMove =
                optimisticCategories.owns(pendingTarget, categoryPatchToken) &&
                optimisticCategories.read(pendingTarget.identity)?.next.pinnedMove === true;
              optimisticCategories.settle(pendingTarget, categoryPatchToken, false, false);
              categoryPatchToken = null;
              if (pinPatchToken) {
                optimisticPins.settle(pendingTarget, pinPatchToken, false, false);
                pinPatchToken = null;
              }
              if (wasPinnedMove) {
                host.notifyPendingChange();
              }
            }
          },
          patchRowLocal,
        }),
      async (error) => {
        try {
          if (
            host.connection.isCurrent(scope) &&
            !settingsTargetWasReplaced() &&
            ownsSettingsPatch()
          ) {
            options.onRejected?.(error);
          }
        } finally {
          settleOptimisticPatch(false, false);
          unsubscribeReceipt?.();
        }
        if (!host.connection.isCurrent(scope)) {
          return null;
        }
        if (options.ownsModelOverride?.() !== false && !settingsTargetWasReplaced()) {
          reportError(scope, error);
        }
        throw error;
      },
    );
    return Promise.resolve(execution);
  };

  const patch: SessionPatchRoute = async (key, patchParams, options = {}) => {
    const deferred = deferSessionPatch(
      host,
      metadataFields,
      optimisticCategories,
      optimisticArchive,
      patchNow,
      key,
      patchParams,
      options,
    );
    if (deferred) {
      claimPlacement(key, patchParams, options.agentId);
      return deferred;
    }
    return patchNow(key, patchParams, options);
  };

  const patchMany = async (
    targets: SessionsPatchManyParams["targets"],
    patchParams: SessionsPatchManyParams["patch"],
  ): Promise<SessionsPatchManyResult | null> => {
    const scope = host.connection.capture();
    if (!scope) {
      return null;
    }
    const snapshot = host.snapshot();
    return withSessionMutationOperations((runtime) =>
      runtime.patchSessionBatch(host, scope, snapshot, targets, patchParams),
    );
  };

  const reset = async (
    key: string,
    options: SessionResetOptions = {},
  ): Promise<SessionResetResult> => {
    const scope = host.connection.capture();
    if (!scope) {
      return "not-started";
    }
    try {
      await requestSessionReset(scope.client, key, options);
      return host.connection.isCurrent(scope) ? "completed" : "uncertain";
    } catch (error) {
      reportError(scope, error);
      return "uncertain";
    }
  };

  const assignOwner = async (
    key: string,
    owner: SessionsAssignOwnerParams["owner"],
    options: { agentId?: string | null } = {},
  ): Promise<SessionOwner | null> => {
    const scope = host.connection.capture();
    if (!scope) {
      return null;
    }
    const snapshot = host.snapshot();
    const conversation = resolvePendingConversation(snapshot, key, options.agentId);
    const row =
      conversation &&
      host.findRow(
        (candidate, agentId) =>
          pendingRowIdentity(snapshot, candidate, agentId) === conversation.identity,
      );
    const target =
      conversation && row?.sessionId
        ? { agentId: conversation.agentId, sessionId: row.sessionId }
        : undefined;
    try {
      const result = await scope.client.request<SessionsAssignOwnerResult>("sessions.assignOwner", {
        key,
        owner,
        ...(options.agentId ? { agentId: options.agentId } : {}),
      });
      if (!host.connection.isCurrent(scope)) {
        return null;
      }
      if (target) {
        patchRowLocal(result.key, { owner: result.owner }, target);
      }
      return result.owner;
    } catch (error) {
      if (!host.connection.isCurrent(scope)) {
        return null;
      }
      reportError(scope, error);
      throw error;
    }
  };

  const dispose = () => {
    modelOverrides.clear();
    for (const owner of rowPatches) {
      owner.clear();
    }
    archiveState.clearAll();
    preparedWorkSessionKeys.clear();
  };

  return {
    create,
    createResult,
    reconcileConfirmedPreviousConnection,
    retireDeletedSession(this: void, key: string) {
      host.retirePullRequestSummary(key);
      archiveState.clear(key);
      preparedWorkSessionKeys.delete(key.trim());
      modelOverrides.retire(key);
    },
    patch,
    patchNow,
    sidebarRootPreview(this: void, row: GatewaySessionRow) {
      return placement.roots?.preview(row) ?? false;
    },
    sidebarPinnedMovePreview(
      this: void,
      row: Pick<GatewaySessionRow, "key" | "agentId" | "sessionId">,
    ) {
      if (!optimisticCategories.hasPending() || !row.sessionId) {
        return false;
      }
      const conversation = resolvePendingConversation(
        host.snapshot(),
        row.key,
        row.agentId ?? undefined,
      );
      const current = conversation ? optimisticCategories.read(conversation.identity) : undefined;
      return Boolean(current?.next.pinnedMove && current.sessionId === row.sessionId);
    },
    hasPendingCategoryPatch(
      this: void,
      row: Pick<GatewaySessionRow, "key" | "agentId" | "sessionId">,
    ) {
      if (!optimisticCategories.hasPending()) {
        return false;
      }
      const conversation = resolvePendingConversation(
        host.snapshot(),
        row.key,
        row.agentId ?? undefined,
      );
      return Boolean(conversation && optimisticCategories.hasPending(conversation.identity));
    },
    retirePinnedMovePreview(this: void, key: string, agentId?: string | null) {
      if (!optimisticCategories.hasPending()) {
        return;
      }
      const conversation = resolvePendingConversation(host.snapshot(), key, agentId ?? undefined);
      if (conversation) {
        optimisticCategories.retirePinnedMove(conversation.identity);
      }
    },
    settingsPreview(this: void, key: string, agentId?: string) {
      const conversation = resolvePendingConversation(host.snapshot(), key, agentId);
      return conversation ? settingsPatches.read(conversation.identity) : undefined;
    },
    setInvolvement: (params: SessionsSetInvolvementParams, write: SessionInvolvementWrite) =>
      write(host, involvement, params),
    patchMany,
    acknowledgeHiddenRuns,
    assignOwner,
    patchRowLocal,
    applyRow: (row: GatewaySessionRow, sourceAgentId?: string | null) =>
      applyPendingRow(archiveState.applyRow(row), sourceAgentId),
    observePendingFields(
      row: GatewaySessionRow,
      sourceAgentId: string | null | undefined,
      fields?: readonly string[],
    ) {
      if (!hasPendingRowPatches()) {
        return;
      }
      const snapshot = host.snapshot();
      const identity = pendingRowIdentity(snapshot, row, sourceAgentId);
      if (!identity || !hasPendingRowPatches(identity)) {
        return;
      }
      const current = host.findRow(
        (candidate, agentId) =>
          candidate.sessionId === row.sessionId &&
          pendingRowIdentity(snapshot, candidate, agentId) === identity,
      );
      if (
        current?.updatedAt != null &&
        row.updatedAt != null &&
        row.updatedAt < current.updatedAt
      ) {
        return;
      }
      const names =
        fields ??
        (row.rowMode
          ? optimisticSessionRowFields.filter((field) => Object.hasOwn(row, field))
          : optimisticSessionRowFields);
      for (const owner of rowPatches) {
        owner.observe(row, names, identity);
      }
    },
    applyRows(
      result: SessionsListResult | null,
      sourceAgentId?: string | null,
    ): SessionsListResult | null {
      const archived = archiveState.apply(result);
      if (!archived || !hasPendingRowPatches()) {
        return archived;
      }
      return mapSessionResultRows(archived, (row) => applyPendingRow(row, sourceAgentId));
    },
    pendingInvolvement(key: string, agentId: string) {
      if (!involvement.hasPending()) {
        return undefined;
      }
      const target = resolvePendingConversation(host.snapshot(), key, agentId);
      return target ? involvement.read(target.identity) : undefined;
    },
    observeArchiveState: archiveState.observe,
    observeArchiveRead: archiveState.observeRead,
    confirmArchiveState: archiveState.confirm,
    reset,
    isModelPatchPending: modelOverrides.isPending,
    retireModelOverride: modelOverrides.retire,
    archiveVisibility(this: void, key: string): SessionArchiveVisibility | undefined {
      const target = optimisticArchive.hasPending()
        ? resolvePendingConversation(host.snapshot(), key)
        : null;
      const pending = target ? optimisticArchive.read(target.identity) : undefined;
      return pending
        ? pending.next.archived
          ? "archived"
          : undefined
        : archiveState.visibility(key);
    },
    beginArchive: archiveState.beginPending,
    isPreparedWorkSession: (key: string) => preparedWorkSessionKeys.has(key.trim()),
    /**
     * Every fact archiveVisibility(), isPreparedWorkSession() and sidebarRootPreview() read
     * besides the row.
     */
    sidebarFacts: () => [
      ...archiveState.facts(),
      ...optimisticArchive
        .current()
        .map(([identity, next]) => `optimistic\0${identity}\0${String(next.archived)}`),
      ...[...preparedWorkSessionKeys].map((key) => `prepared\0${key}`),
      ...(placement.roots?.facts() ?? []),
      ...optimisticCategories.facts(),
    ],
    settlePrepared(result: SessionsListResult | null) {
      for (const row of result?.sessions ?? []) {
        modelOverrides.settleCreated(row);
        if (row.worktree || row.execNode) {
          preparedWorkSessionKeys.delete(row.key);
        }
      }
    },
    retireConnection(retainDeferredIntents = false) {
      modelOverrides.clear();
      for (const owner of rowPatches) {
        if (
          !retainDeferredIntents ||
          (owner !== optimisticArchive &&
            owner !== optimisticCategories &&
            !Object.values(metadataFields).some((metadata) => metadata === owner))
        ) {
          owner.clear();
        }
      }
      archiveState.clearAll();
      preparedWorkSessionKeys.clear();
      const state = host.readState();
      host.publish({ ...state, modelOverrides: {} });
    },
    dispose,
  };
}
