import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsPatchParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { captureSessionMcpRuntimeRetirement } from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import { stopSessionExecProcesses } from "../../agents/bash-process-control.js";
import type { ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import { SessionWorktreeLifecycleError } from "../../agents/worktrees/errors.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { SessionAccessScope } from "../../config/sessions/session-accessor.js";
import {
  captureSessionEntryMetadataRead,
  captureSessionEntrySourceAssertion,
  prepareSessionEntrySourceAssertions,
} from "../../config/sessions/session-entry-source-authority.js";
import type { PreparedSessionSourceAuthority } from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveMissingAgentHarnessSessionError } from "../../sessions/agent-harness-session-key.js";
import { restoreSessionWorktree } from "../../sessions/session-worktree-lifecycle.js";
import type { UserModelAccountSelection } from "../model-account-authority.js";
import { ModelAccountConnectAuthorityError } from "../model-account-connect-errors.js";
import { resolvePluginSessionOwnershipError } from "../session-plugin-ownership.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "../session-request-agent.js";
import { SessionMutationAuthorizationChangedError } from "../session-sharing.js";
import { withGatewaySessionEntryReadOnly } from "../session-utils-read-lifetime.js";
import type { GatewaySessionStoreTargetWithStore } from "../session-utils-store.types.js";
import { projectSessionsPatchEntry } from "../sessions-patch.js";
import { WorkerInferenceSessionDrainBusyError } from "../worker-environments/inference-control-internal.js";
import {
  prepareSessionWorkerPlacementArchiveCheckAsync,
  prepareSessionWorkerPlacementMutationCheck,
  SessionWorkerPlacementStopError,
} from "../worker-environments/session-placement-lifecycle.js";
import {
  prepareSessionLifecycleDrain,
  SessionLifecycleDrainError,
} from "./sessions-lifecycle-drain.js";
import type {
  SessionPatchArchivePreparation,
  SessionPatchArchiveTarget,
} from "./sessions-patch-archive.types.js";
import type { SessionPatchDiagnostics } from "./sessions-patch-diagnostics.js";
import {
  sessionChangedError as archiveChangedError,
  unexpectedPatchError,
} from "./sessions-patch-errors.js";
import { resolveSessionPatchTargetError } from "./sessions-patch-expectations.js";
import type {
  MutationOutcome,
  MutationTarget,
  PreparedPatchTarget,
} from "./sessions-patch-types.js";
import {
  resolveProtectedSessionVisibilityError,
  prepareSessionWorkerPlacementPatchValidation,
  sessionLog,
} from "./sessions-shared.js";
import type { GatewayRequestContext } from "./types.js";

export async function prepareSessionPatchArchives(
  params: Pick<
    SessionPatchArchiveParams,
    "cfg" | "context" | "personalModelSelection" | "pluginOwnerId" | "assertDrainStartAllowed"
  > & {
    targets: readonly PreparedPatchTarget[];
    mutationTargets: readonly MutationTarget[];
    outcomes: (MutationOutcome | undefined)[];
    loadCatalog: (agentId: string) => Promise<ModelCatalogSnapshot>;
  },
) {
  const archiveTargets = params.targets.filter((target) => target.fullPatch.archived === true);
  if (archiveTargets.length === 0) {
    return;
  }
  const prefetchedSources = new Map<
    number,
    { ok: true; value: PreparedSessionSourceAuthority } | { ok: false; error: unknown }
  >();
  if (archiveTargets.length > 1) {
    const sessionIds = archiveTargets
      .map((target) => target.initialEntry?.sessionId)
      .filter((id): id is string => Boolean(id));
    const placementWarmup =
      sessionIds.length > 0
        ? params.context.workerSessionPlacementService
            ?.getManyAsync?.(sessionIds)
            .catch(() => undefined)
        : undefined;
    const batchTargets: PreparedPatchTarget[] = [];
    const batchRequests: Array<Parameters<typeof prepareSessionEntrySourceAssertions>[0][number]> =
      [];
    for (const target of archiveTargets) {
      const commitGuard = params.mutationTargets[target.index]!.commitGuard;
      const metadata = captureSessionEntryMetadataRead(
        {
          agentId: target.requestedAgentId,
          sessionKey: target.canonicalKey,
          storePath: target.storePath,
        },
        () => {
          const error = commitGuard();
          if (error) {
            throw new SessionMutationAuthorizationChangedError(error);
          }
        },
      );
      if (metadata) {
        continue;
      }
      batchTargets.push(target);
      batchRequests.push(
        buildArchiveSourceAssertionRequest({
          target,
          commitGuard,
          personalModelSelection: params.personalModelSelection,
        }),
      );
    }
    const [preparedBatch] = await Promise.all([
      batchRequests.length > 0
        ? prepareSessionEntrySourceAssertions(batchRequests)
        : Promise.resolve([]),
      placementWarmup,
    ]);
    for (const [offset, target] of batchTargets.entries()) {
      prefetchedSources.set(target.index, preparedBatch[offset]!);
    }
  }
  await Promise.all(
    archiveTargets.map(async (target) => {
      try {
        const result = await prepareSessionPatchArchive({
          cfg: params.cfg,
          context: params.context,
          personalModelSelection: params.personalModelSelection,
          pluginOwnerId: params.pluginOwnerId,
          target,
          commitGuard: params.mutationTargets[target.index]!.commitGuard,
          assertDrainStartAllowed: params.assertDrainStartAllowed,
          loadGatewayModelCatalogSnapshot: () => params.loadCatalog(target.targetAgentId),
          preparedSource: prefetchedSources.get(target.index),
        });
        if (result.ok) {
          target.archivePreparation = result.value;
        } else {
          params.outcomes[target.index] = result;
        }
      } catch (error) {
        params.outcomes[target.index] = {
          ok: false,
          error: unexpectedPatchError(target.key, error),
        };
      }
    }),
  );
}

export async function releaseSessionPatchArchive(
  preparation?: SessionPatchArchivePreparation,
): Promise<void> {
  try {
    try {
      preparation?.drain.release();
    } finally {
      await preparation?.releaseSource?.();
    }
  } catch (error) {
    sessionLog.warn(
      `sessions.patch: archive drain release failed for ${preparation?.canonicalKey}: ${formatErrorMessage(error)}`,
    );
  }
}

function archiveTargetChanged(params: {
  baselineEntry: SessionEntry | undefined;
  currentEntry: SessionEntry | undefined;
  patch: SessionsPatchParams;
}): boolean {
  const { baselineEntry, currentEntry, patch } = params;
  return (
    (patch.expectedSessionId !== undefined &&
      currentEntry?.sessionId !== patch.expectedSessionId) ||
    (patch.expectedLifecycleRevision !== undefined &&
      (currentEntry?.lifecycleRevision ?? null) !== patch.expectedLifecycleRevision) ||
    (baselineEntry === undefined) !== (currentEntry === undefined) ||
    currentEntry?.sessionId !== baselineEntry?.sessionId ||
    currentEntry?.lifecycleRevision !== baselineEntry?.lifecycleRevision
  );
}

type SessionPatchArchiveParams = {
  assertDrainStartAllowed?: () => void;
  commitGuard: () => ErrorShape | undefined;
  cfg: OpenClawConfig;
  context: GatewayRequestContext;
  loadGatewayModelCatalogSnapshot: () => Promise<ModelCatalogSnapshot>;
  personalModelSelection?: UserModelAccountSelection;
  pluginOwnerId?: string;
  preparedSource?:
    | { ok: true; value: PreparedSessionSourceAuthority }
    | { ok: false; error: unknown };
  target: SessionPatchArchiveTarget;
};

const archivePolicyFields = [
  "sessionId",
  "lifecycleRevision",
  "archivedAt",
  "sandbox",
  "sandboxMode",
  "permissionMode",
  "nativeRuntimeConsent",
  "agentHarnessId",
  "pluginOwnerId",
  "agentRuntimeOverride",
  "authProfileOverride",
  "modelSelectionLocked",
  "toolOverrides",
  "modelOverride",
  "providerOverride",
  "modelOverrideRouteResolution",
  "modelOverrideFallbackOriginProvider",
  "modelOverrideFallbackOriginModel",
] as const;

function buildArchiveSourceAssertionRequest(params: {
  target: SessionPatchArchiveTarget;
  commitGuard: () => ErrorShape | undefined;
  personalModelSelection?: UserModelAccountSelection;
}) {
  const selected = params.target.initialTarget;
  return {
    scope: {
      agentId: selected.agentId,
      sessionKey: selected.canonicalKey,
      storePath: selected.storePath,
    },
    readSource: selected.capturedReadSource,
    expected: params.target.initialEntry,
    fields: [
      ...archivePolicyFields,
      ...(params.target.fullPatch.expectedSidebarRoot !== undefined
        ? ["sidebarRoot" as const]
        : []),
      ...(params.target.fullPatch.expectedSidebarParentKey !== undefined
        ? ["$sidebarParentKey" as const]
        : []),
      ...(params.target.fullPatch.expectedCategory !== undefined ? ["category" as const] : []),
    ],
    assertCurrent: () => {
      params.personalModelSelection?.assertCurrent();
      const error = params.commitGuard();
      if (error) {
        throw new SessionMutationAuthorizationChangedError(error);
      }
    },
    refuse: () => {
      throw new SessionMutationAuthorizationChangedError(archiveChangedError(params.target.key));
    },
  };
}

async function prepareSessionPatchArchive(
  params: SessionPatchArchiveParams,
): Promise<Result<SessionPatchArchivePreparation, ErrorShape>> {
  if (!params.preparedSource) {
    const metadata = captureSessionEntryMetadataRead(
      {
        agentId: params.target.requestedAgentId,
        sessionKey: params.target.canonicalKey,
        storePath: params.target.storePath,
      },
      () => {
        const error = params.commitGuard();
        if (error) {
          throw new SessionMutationAuthorizationChangedError(error);
        }
      },
    );
    if (metadata) {
      return withGatewaySessionEntryReadOnly(
        { cfg: params.cfg, key: params.target.key, agentId: params.target.requestedAgentId },
        async (selected) =>
          prepareSessionPatchArchiveFromSource(params, {
            selected,
            readCurrent: () => metadata.readCurrent(),
          }),
      );
    }
  }
  const selected = params.target.initialTarget;
  let source: PreparedSessionSourceAuthority;
  if (params.preparedSource) {
    if (!params.preparedSource.ok) {
      throw params.preparedSource.error;
    }
    source = params.preparedSource.value;
  } else {
    source = await captureSessionEntrySourceAssertion(
      buildArchiveSourceAssertionRequest(params),
    ).prepareSessionSource();
  }
  let transferred = false;
  try {
    const result = await prepareSessionPatchArchiveFromSource(params, {
      selected,
      readCurrent: () => params.target.initialEntry,
      isCurrent: () => {
        source.assertCurrent();
        return true;
      },
    });
    if (result.ok) {
      result.value.releaseSource = source.release;
      transferred = true;
    }
    return result;
  } finally {
    if (!transferred) {
      await source.release?.();
    }
  }
}

async function prepareSessionPatchArchiveFromSource(
  params: SessionPatchArchiveParams,
  source: {
    selected: GatewaySessionStoreTargetWithStore;
    readCurrent: () => SessionEntry | undefined;
    isCurrent?: () => boolean;
  },
): Promise<Result<SessionPatchArchivePreparation, ErrorShape>> {
  const { cfg, target } = params;
  const selected = source.selected;
  const canonicalKey = selected.canonicalKey;
  const resolveCurrent = (): Result<SessionEntry | undefined, ErrorShape> => {
    if (source.isCurrent?.() === false || selected.storePath !== target.storePath) {
      return err(archiveChangedError(target.key));
    }
    const entry = source.readCurrent();
    const ownershipError = resolvePluginSessionOwnershipError({
      action: "patch",
      entry,
      key: canonicalKey,
      pluginOwnerId: params.pluginOwnerId,
    });
    if (ownershipError) {
      return err(ownershipError);
    }
    if (
      canonicalKey !== target.canonicalKey ||
      archiveTargetChanged({
        currentEntry: entry,
        baselineEntry: target.initialEntry,
        patch: target.fullPatch,
      }) ||
      archivePolicyFields.some(
        (field) => !isDeepStrictEqual(entry?.[field], selected.store[canonicalKey]?.[field]),
      )
    ) {
      return err(archiveChangedError(target.key));
    }
    const expectationError = resolveSessionPatchTargetError(entry, target);
    if (expectationError) {
      return err(expectationError);
    }
    const missingHarnessSessionError = resolveMissingAgentHarnessSessionError(canonicalKey, entry);
    if (missingHarnessSessionError) {
      return err(errorShape(ErrorCodes.INVALID_REQUEST, missingHarnessSessionError));
    }
    const protectedError = resolveProtectedSessionVisibilityError(cfg, canonicalKey, "archive");
    if (protectedError) {
      return err(protectedError);
    }
    return ok(entry);
  };
  const resolved = resolveCurrent();
  if (!resolved.ok) {
    return resolved;
  }
  const entry = resolved.value;
  const planningEntry = selected.store[canonicalKey];
  const candidateKeys = new Set(selected.storeKeys);
  const preview = await projectSessionsPatchEntry({
    cfg,
    existingEntry: planningEntry,
    isLabelInUse: (label) =>
      Object.entries(selected.store).some(
        ([sessionKey, candidate]) => !candidateKeys.has(sessionKey) && candidate.label === label,
      ),
    storeKey: canonicalKey,
    agentId: target.requestedAgentId,
    patch: target.fullPatch,
    archivedBy: target.archiveActor,
    loadGatewayModelCatalogSnapshot: params.loadGatewayModelCatalogSnapshot,
    personalModelSelection: params.personalModelSelection,
  });
  if (!preview.ok) {
    return err(preview.error);
  }
  const placementValidation = await prepareSessionWorkerPlacementPatchValidation({
    agentId: selected.agentId,
    cfg,
    context: params.context,
    entry: preview.entry,
    previousEntry: entry,
    key: target.key,
    patch: target.fullPatch,
    sessionKey: canonicalKey,
    validateModelRuntime: true,
  });
  const assertCurrent = () => {
    params.personalModelSelection?.assertCurrent();
    const authorizationError = params.commitGuard();
    if (authorizationError) {
      throw new SessionMutationAuthorizationChangedError(authorizationError);
    }
    const placementError = placementValidation.validate();
    if (placementError) {
      throw new SessionMutationAuthorizationChangedError(
        errorShape(ErrorCodes.INVALID_REQUEST, placementError),
      );
    }
    const current = resolveCurrent();
    if (!current.ok) {
      throw new SessionMutationAuthorizationChangedError(current.error);
    }
  };
  const sessionKeys = Array.from(
    new Set([
      target.key,
      target.canonicalKey,
      ...target.initialTarget.storeKeys,
      canonicalKey,
      ...selected.storeKeys,
    ]),
  );
  let transferred = false;
  let stoppingProcesses = false;
  try {
    const drain = await prepareSessionLifecycleDrain({
      action: "archive",
      authorize: assertCurrent,
      onPrepared: params.assertDrainStartAllowed,
      context: params.context,
      storePath: target.storePath,
      sessionKeys,
      sessionId: entry?.sessionId,
      session: {
        ok: true,
        value: {
          cfg,
          storePath: target.storePath,
          entry,
          canonicalKey,
          agentId: selected.agentId,
        },
      },
      sessionKey: canonicalKey,
      agentId: selected.agentId,
      defaultAgentId: tryResolveSessionCompatibilityOwnerAgentId(cfg, canonicalKey),
      lifecycleIdentities: target.lifecycleIdentities.filter((identity): identity is string =>
        Boolean(identity),
      ),
    });
    stoppingProcesses = true;
    try {
      await stopSessionExecProcesses(
        entry?.sessionId ? [...sessionKeys, entry.sessionId] : sessionKeys,
        assertCurrent,
      );
      if (entry?.sessionId) {
        assertCurrent();
        await captureSessionMcpRuntimeRetirement({ sessionId: entry.sessionId })?.retire(
          assertCurrent,
        );
      }
    } catch (error) {
      drain.release();
      throw error;
    }
    transferred = true;
    return ok({
      canonicalKey,
      drain: {
        ...drain,
        release: () => {
          try {
            drain.release();
          } finally {
            placementValidation.release();
          }
        },
      },
      ...(planningEntry ? { entry: planningEntry } : {}),
    });
  } catch (error) {
    const blocker = error instanceof AggregateError ? error.cause : error;
    if (blocker instanceof SessionLifecycleDrainError) {
      if (!blocker.error.details) {
        sessionLog.warn(
          `sessions.patch: archive drain failed for ${target.canonicalKey}: ${formatErrorMessage(error)}`,
        );
      }
      return err(blocker.error);
    }
    if (blocker instanceof WorkerInferenceSessionDrainBusyError) {
      return err(
        errorShape(
          ErrorCodes.UNAVAILABLE,
          `Session ${target.key} is already being stopped by another archive or delete request. Wait for that request to finish.`,
          { retryable: true },
        ),
      );
    }
    if (blocker instanceof SessionWorkerPlacementStopError) {
      return err(errorShape(ErrorCodes.UNAVAILABLE, blocker.message, { retryable: true }));
    }
    if (
      blocker instanceof SessionMutationAuthorizationChangedError ||
      blocker instanceof ModelAccountConnectAuthorityError
    ) {
      return err(unexpectedPatchError(target.key, blocker));
    }
    sessionLog.warn(
      `sessions.patch: archive drain failed for ${target.canonicalKey}: ${formatErrorMessage(error)}`,
    );
    return err(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        stoppingProcesses
          ? "Archive couldn't confirm command or MCP server shutdown. Check the session's running processes and ask a Gateway administrator to inspect cleanup errors."
          : `Archive couldn't confirm cleanup for session ${target.key}. Ask a Gateway administrator to check the logs for this session.`,
        { retryable: false },
      ),
    );
  } finally {
    if (!transferred) {
      placementValidation.release();
    }
  }
}

export function validateSessionPatchArchiveProjection(params: {
  cfg: OpenClawConfig;
  existingEntry: SessionEntry | undefined;
  fullPatch: SessionsPatchParams;
  key: string;
  pluginOwnerId?: string;
  preparation: SessionPatchArchivePreparation;
  primaryKey: string;
}): ErrorShape | undefined {
  if (params.preparation.drain.hasAuthoritativeWork()) {
    return errorShape(
      ErrorCodes.UNAVAILABLE,
      `Session ${params.key} is still active. Wait for its work to finish before archiving.`,
      { retryable: true },
    );
  }
  if (
    params.primaryKey !== params.preparation.canonicalKey ||
    archiveTargetChanged({
      currentEntry: params.existingEntry,
      baselineEntry: params.preparation.entry,
      patch: params.fullPatch,
    })
  ) {
    return archiveChangedError(params.key);
  }
  return (
    resolveProtectedSessionVisibilityError(params.cfg, params.primaryKey, "archive") ??
    resolvePluginSessionOwnershipError({
      action: "patch",
      entry: params.existingEntry,
      key: params.primaryKey,
      pluginOwnerId: params.pluginOwnerId,
    })
  );
}

export async function prepareSessionPatchArchiveTransition(params: {
  archived: boolean;
  existingCheckoutOnly: boolean;
  entry: SessionEntry;
  context: GatewayRequestContext;
  scope: SessionAccessScope;
  authorize: () => ErrorShape | undefined;
  preparation?: SessionPatchArchivePreparation;
}): Promise<{
  assertCommitAllowed: () => void;
}> {
  const placementTarget = {
    context: params.context,
    sessionId: params.entry.sessionId,
  };
  const placement = await prepareSessionWorkerPlacementArchiveCheckAsync(placementTarget);
  let assertWorktreeMutationAllowed: (() => void) | undefined;
  const commitGuard = () => {
    const authorizationError = params.authorize();
    if (authorizationError) {
      throw new SessionMutationAuthorizationChangedError(authorizationError);
    }
    placement.assertCurrent();
    assertWorktreeMutationAllowed?.();
    if (params.preparation?.drain.hasAuthoritativeWork()) {
      throw new SessionWorktreeLifecycleError(
        "Session worktree is still active; retry the archive after work settles.",
        "busy",
      );
    }
  };
  return {
    assertCommitAllowed: params.archived
      ? commitGuard
      : await restoreSessionWorktree({
          entry: params.entry,
          scope: params.scope,
          commitGuard,
          assertRestoreAllowed: (effect) => {
            if (params.existingCheckoutOnly && effect === "recreate") {
              throw new SessionMutationAuthorizationChangedError(
                errorShape(
                  ErrorCodes.INVALID_REQUEST,
                  "Archive Undo cannot recreate a removed checkout. Use Restore on the archived thread instead.",
                  {
                    details: {
                      reason: "ARCHIVE_UNDO_REQUIRES_RESTORE",
                      archivedAt: params.entry.archivedAt,
                      lifecycleRevision: params.entry.lifecycleRevision,
                    },
                  },
                ),
              );
            }
            assertWorktreeMutationAllowed =
              prepareSessionWorkerPlacementMutationCheck(placementTarget);
          },
        }),
  };
}

export async function prepareTargetArchiveTransition(params: {
  target: PreparedPatchTarget;
  entry: SessionEntry | undefined;
  primaryKey: string;
  context: GatewayRequestContext;
  diagnostics?: SessionPatchDiagnostics;
  authorize: () => ErrorShape | undefined;
  existingCheckoutOnly: boolean;
}) {
  const { target, entry } = params;
  const archived = target.fullPatch.archived;
  if (
    !entry ||
    typeof archived !== "boolean" ||
    !(entry.worktree || entry.archivedAt !== undefined || archived)
  ) {
    return undefined;
  }
  const timing = params.diagnostics?.scope(archived ? "archivePlacement" : "worktree");
  try {
    return await prepareSessionPatchArchiveTransition({
      archived,
      existingCheckoutOnly: params.existingCheckoutOnly,
      entry,
      context: params.context,
      scope: {
        agentId: target.targetAgentId,
        sessionKey: params.primaryKey,
        storePath: target.storePath,
      },
      authorize: params.authorize,
      preparation: target.archivePreparation,
    });
  } finally {
    timing?.finish();
  }
}
