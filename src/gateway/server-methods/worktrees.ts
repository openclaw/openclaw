import fs from "node:fs/promises";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  buildMissingScopeErrorDetails,
  errorShape,
  missingScopeErrorShape,
  validateWorktreesBranchesParams,
  validateWorktreesCreateParams,
  validateWorktreesGcParams,
  validateWorktreesListParams,
  validateWorktreesRecoverFileParams,
  validateWorktreesRecoverRemovalParams,
  validateWorktreesRemoveParams,
  validateWorktreesRestoreParams,
  validateWorktreesRetireSnapshotParams,
  validateWorktreesSessionOwnersParams,
  type WorktreesSessionOwnersResult,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  WorktreeRecordNotFoundError,
  WorktreeRestoreError,
} from "../../agents/worktrees/errors.js";
import { withReportedCleanupReason } from "../../agents/worktrees/gc-removal.js";
import { WORKTREE_CHECKOUT_TIMEOUT_MS } from "../../agents/worktrees/git.js";
import {
  readLiveRegistryWorktreeByPath,
  readRegistryWorktree,
} from "../../agents/worktrees/registry-read.js";
import { WorktreePendingMergeError } from "../../agents/worktrees/removal-errors.js";
import { captureWorktreeRunEndContext } from "../../agents/worktrees/run-end-lifecycle.js";
import { managedWorktrees, WorktreeSnapshotError } from "../../agents/worktrees/service.js";
import type { SessionWorktreeRecoveryTarget } from "../../agents/worktrees/session-recovery.js";
import type {
  ManagedWorktreeRecord,
  ManagedWorktreeRunEndCleanup,
} from "../../agents/worktrees/types.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runGitReadOperation } from "../../infra/git-read-cache.js";
import { resolveRecordedProjectByRoot } from "../../projects/project-registry.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { operatorRefusalText } from "../operator-refusal.js";
import { ADMIN_SCOPE } from "../operator-scopes.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import {
  resolveAuthorizedWorktreeRepository,
  resolveWriteScopedWorktreeRepository,
} from "../worktree-authorization.js";
import {
  requestGatewayWorktreeMaintenance,
  WorktreeCleanupRetryConflictError,
} from "../worktree-maintenance.js";
import {
  captureLocalStateMutationGuard,
  localStateOwnerChangedError,
} from "./local-state-owner.js";
import { respondError } from "./response.js";
import type {
  GatewayRequestHandler,
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
} from "./types.js";
import type { Validator } from "./validation.js";

function publicWorktreeRecord(
  { gcRetry: _gcRetry, ...record }: ManagedWorktreeRecord,
  qualified = false,
) {
  if (!qualified) {
    delete record.gcProtection;
  }
  return record;
}

function invalidParams(
  respond: Parameters<GatewayRequestHandlers[string]>[0]["respond"],
  message = "invalid worktrees parameters",
): void {
  respondError(respond, ErrorCodes.INVALID_REQUEST, message, {
    details: { mutationAccepted: false },
  });
}

function captureWorktreeMutationGuard(
  expectedOwnerId: string | undefined,
  opts: Parameters<GatewayRequestHandlers[string]>[0],
  target?: { path: string; identity: string },
): (() => void) | undefined | null {
  if (!expectedOwnerId) {
    return undefined;
  }
  if (!opts.client?.connect.scopes?.includes(ADMIN_SCOPE)) {
    opts.respond(
      false,
      undefined,
      errorShape(ErrorCodes.FORBIDDEN, `missing scope: ${ADMIN_SCOPE}`, {
        details: {
          ...buildMissingScopeErrorDetails({
            missingScope: ADMIN_SCOPE,
            requiredScopes: [ADMIN_SCOPE],
          }),
          mutationAccepted: false,
        },
      }),
    );
    return null;
  }
  try {
    return captureLocalStateMutationGuard(expectedOwnerId, opts, target);
  } catch (error) {
    opts.respond(false, undefined, localStateOwnerChangedError(error));
    return null;
  }
}

export async function resolveWriteScopedManagedWorktree(
  requestedPath: string,
  cfg: OpenClawConfig,
): Promise<string | undefined> {
  const canonicalPath = path.isAbsolute(requestedPath)
    ? await fs.realpath(requestedPath).catch(() => undefined)
    : undefined;
  const record = canonicalPath
    ? await readLiveRegistryWorktreeByPath(captureWorktreeRunEndContext(process.env), canonicalPath)
    : undefined;
  if (!record || record.ownerKind === "session") {
    return undefined;
  }
  return (await resolveWriteScopedWorktreeRepository(record.repoRoot, cfg))
    ? record.path
    : undefined;
}

async function resolveAuthorizedRepoRoot(
  repoRoot: string,
  opts: Parameters<GatewayRequestHandlers[string]>[0],
): Promise<string | undefined> {
  const scopes = Array.isArray(opts.client?.connect.scopes) ? opts.client.connect.scopes : [];
  const authorizedRoot = await resolveAuthorizedWorktreeRepository(
    repoRoot,
    opts.context.getRuntimeConfig(),
    scopes,
  );
  if (authorizedRoot) {
    return authorizedRoot;
  }
  opts.respond(
    false,
    undefined,
    missingScopeErrorShape({ missingScope: ADMIN_SCOPE, requiredScopes: [ADMIN_SCOPE] }),
  );
  return undefined;
}

async function resolveMissingSessionWorktreeRecoveryTarget(
  opts: GatewayRequestHandlerOptions,
  id: string,
  requestedSessionKey?: string,
): Promise<SessionWorktreeRecoveryTarget | undefined> {
  if (!opts.context) {
    return undefined;
  }
  const cfg = opts.context.getRuntimeConfig();
  if (requestedSessionKey) {
    if (isIncognitoSessionKey(requestedSessionKey)) {
      const source = captureSessionActorStorageOwner(
        { sessionKey: requestedSessionKey, env: process.env },
        { assertCurrent() {}, authorize() {} },
      );
      const entry = source ? readCapturedSessionActorEntry(source, requestedSessionKey) : undefined;
      if (entry?.worktree?.id === id) {
        return {
          sessionKey: requestedSessionKey,
          binding: entry.worktree,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        };
      }
      return undefined;
    }
    const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg,
      key: requestedSessionKey,
      projection: "full",
    }).catch(() => undefined);
    if (loaded?.entry?.worktree?.id === id) {
      return {
        sessionKey: loaded.canonicalKey,
        binding: loaded.entry.worktree,
        createdAt: loaded.entry.createdAt,
        updatedAt: loaded.entry.updatedAt,
      };
    }
    return undefined;
  }
  const projection = getSessionRowProjection(opts.context);
  if (!projection) {
    return undefined;
  }
  try {
    await projection.prepareSelection();
    const match = projection
      .selectEntries({ sortBy: null })
      .find((row) => row.entry.worktree?.id === id);
    if (match?.entry.worktree) {
      return {
        sessionKey: match.key,
        binding: match.entry.worktree,
        createdAt: match.entry.createdAt,
        updatedAt: match.entry.updatedAt,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function worktreeHandler<T>(
  validate: Validator<T>,
  run: (options: GatewayRequestHandlerOptions, params: T) => ReturnType<GatewayRequestHandler>,
): GatewayRequestHandler {
  return (options) => {
    const { params, respond } = options;
    if (!validate(params)) {
      invalidParams(respond);
      return;
    }
    return run(options, params);
  };
}

export const worktreesHandlers: GatewayRequestHandlers = {
  "worktrees.list": worktreeHandler(validateWorktreesListParams, async ({ respond, client }) => {
    respond(
      true,
      {
        worktrees: (await managedWorktrees.list()).map((record) =>
          publicWorktreeRecord(record, client?.connect.scopes?.includes(ADMIN_SCOPE)),
        ),
      },
      undefined,
    );
  }),
  "worktrees.sessionOwners": worktreeHandler(
    validateWorktreesSessionOwnersParams,
    async ({ respond, client, context }, { keys }) => {
      const { readWorktreeSessionOwners } = await import("./worktree-session-owners.js");
      await readWorktreeSessionOwners(
        context,
        client,
        keys,
        (result: WorktreesSessionOwnersResult) => {
          respond(true, result);
        },
      );
    },
  ),
  "worktrees.create": worktreeHandler(validateWorktreesCreateParams, async (opts, params) => {
    const { respond } = opts;
    if (params.expectedRepoIdentity && !params.expectedOwnerId) {
      invalidParams(respond);
      return;
    }
    const scopes = Array.isArray(opts.client?.connect.scopes) ? opts.client.connect.scopes : [];
    const commitGuard = captureWorktreeMutationGuard(
      params.expectedOwnerId,
      opts,
      params.expectedRepoIdentity
        ? { path: params.repoRoot, identity: params.expectedRepoIdentity }
        : undefined,
    );
    if (commitGuard === null) {
      return;
    }
    let repoRoot: string | undefined;
    try {
      repoRoot = await resolveAuthorizedRepoRoot(params.repoRoot, opts);
      if (!repoRoot) {
        return;
      }
      commitGuard?.();
    } catch (error) {
      respond(false, undefined, localStateOwnerChangedError(error));
      return;
    }
    const record = await managedWorktrees.create({
      repoRoot,
      name: params.name,
      baseRef: params.baseRef,
      ...(params.profiles?.length ? { profiles: params.profiles } : {}),
      ...(commitGuard ? { commitGuard, signal: opts.signal } : {}),
      ownerKind: "manual",
      runSetupScript: scopes.includes(ADMIN_SCOPE),
    });
    commitGuard?.();
    respond(true, publicWorktreeRecord(record, Boolean(params.expectedOwnerId)), undefined);
  }),
  "worktrees.remove": worktreeHandler(validateWorktreesRemoveParams, async (opts, params) => {
    const { respond } = opts;
    if (
      [params.force, params.ifLossless, params.exactState].filter(Boolean).length > 1 ||
      (params.ifLossless && params.retryPreserved)
    ) {
      invalidParams(respond);
      return;
    }
    if (params.ownerCleanup && !params.ifLossless) {
      invalidParams(respond, "ownerCleanup requires ifLossless: true");
      return;
    }
    if (
      params.ownerCleanup &&
      params.ownerCleanup.terminalBefore > Date.now() - 24 * 60 * 60 * 1000
    ) {
      invalidParams(respond, "ownerCleanup.terminalBefore must be at least 24 hours in the past");
      return;
    }
    const commitGuard = captureWorktreeMutationGuard(params.expectedOwnerId, opts);
    if (commitGuard === null) {
      return;
    }
    const id = normalizeOptionalString(params.id) ?? params.id;
    let recorded = false;
    let readingCleanupStatus = false;
    const guard = {
      ...(commitGuard ? { commitGuard, signal: opts.signal } : {}),
      onRemovalRecorded: () => {
        recorded = true;
      },
    };
    const respondCurrent: typeof respond = (...args) => {
      try {
        commitGuard?.();
      } catch (error) {
        respondError(respond, ErrorCodes.UNAVAILABLE, String(error), { retryable: false });
        return;
      }
      respond(...args);
    };
    let payload: Parameters<typeof respond>[1];
    try {
      if (params.ifLossless) {
        let cleanup: ManagedWorktreeRunEndCleanup | undefined;
        const removed = await managedWorktrees.removeIfLossless(id, {
          ...guard,
          ...(params.ownerCleanup ? { ownerCleanup: params.ownerCleanup } : {}),
          onCleanup: (outcome) => {
            cleanup = outcome;
          },
        });
        if (!params.ownerCleanup) {
          readingCleanupStatus = true;
          cleanup = withReportedCleanupReason(
            (await readRegistryWorktree(captureWorktreeRunEndContext(process.env), id))
              ?.runEndCleanup,
            cleanup,
          );
        }
        payload = { removed, ...(cleanup ? { cleanup } : {}) };
      } else {
        const result = await managedWorktrees.remove({
          id,
          reason: "manual-delete",
          allowSnapshotLoss: params.force,
          retryPreserved: params.retryPreserved,
          ...(params.exactState ? { exactState: params.exactState } : {}),
          ...guard,
        });
        payload = params.expectedOwnerId
          ? result
          : {
              removed: result.removed,
              ...(result.preserved ? { preserved: result.preserved } : {}),
              ...(result.snapshotRef ? { snapshotRef: result.snapshotRef } : {}),
              ...(result.snapshotError ? { snapshotError: result.snapshotError } : {}),
            };
      }
    } catch (error) {
      if (error instanceof WorktreeSnapshotError && !params.expectedOwnerId) {
        respond(true, { removed: false, snapshotError: error.snapshotError }, undefined);
        return;
      }
      const { UnstagedWorkspacePathError } =
        await import("../worker-environments/local-workspace-checkpoint.js");
      const context = readingCleanupStatus
        ? "Cleanup status could not be read."
        : "Finalization reported an error.";
      const message = recorded
        ? `Worktree removal was recorded. ${context} ${String(error)}\nIf you need recovery, check the worktree list on this Gateway for a retained snapshot.`
        : String(error);
      // A pending integration refusal can follow sandbox runtime retirement, so it carries
      // its code but no mutationAccepted: false.
      respondError(recorded ? respondCurrent : respond, ErrorCodes.UNAVAILABLE, message, {
        ...(error instanceof WorktreeSnapshotError
          ? { details: { snapshotError: error.snapshotError } }
          : !recorded && error instanceof UnstagedWorkspacePathError
            ? { details: { code: "WORKSPACE_STAGE_CURRENT_PATH_UNSAFE" } }
            : !recorded && error instanceof WorktreePendingMergeError
              ? { details: { code: "WORKSPACE_INTEGRATION_PENDING" } }
              : {}),
        retryable: false,
      });
      return;
    }
    respondCurrent(true, payload, undefined);
  }),
  "worktrees.restore": worktreeHandler(validateWorktreesRestoreParams, async (opts, params) => {
    const { respond } = opts;
    const commitGuard = captureWorktreeMutationGuard(params.expectedOwnerId, opts);
    if (commitGuard === null) {
      return;
    }
    const id = normalizeOptionalString(params.id) ?? params.id;
    const requestedSessionKey = normalizeOptionalString(params.sessionKey);
    const nonAdminClient = Boolean(
      opts.client?.connect && !opts.client.connect.scopes?.includes(ADMIN_SCOPE),
    );
    const existingRecord =
      nonAdminClient || opts.context
        ? await readRegistryWorktree(captureWorktreeRunEndContext(process.env), id)
        : undefined;
    const sessionRecovery =
      !existingRecord && !params.recoverExactState
        ? await resolveMissingSessionWorktreeRecoveryTarget(opts, id, requestedSessionKey)
        : undefined;
    if (nonAdminClient) {
      const ownerSessionKey =
        existingRecord?.ownerKind === "session"
          ? existingRecord.ownerId
          : !existingRecord
            ? sessionRecovery?.sessionKey
            : undefined;
      const owner = ownerSessionKey
        ? await resolveSessionMutationAuthorizationAsync({
            client: opts.client,
            context: opts.context,
            method: "worktrees.restore",
            requestParams: { sessionKey: ownerSessionKey },
            sessionScope: "operator.sessions.write",
          })
        : undefined;
      owner?.authorization?.release?.();
      if (owner?.error || !owner?.authorization?.admittedTarget) {
        respondError(
          respond,
          ErrorCodes.FORBIDDEN,
          operatorRefusalText("workspace-not-owned", "restore this workspace"),
          { details: { mutationAccepted: false } },
        );
        return;
      }
    }
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new Error("Worktree restore timed out")),
      WORKTREE_CHECKOUT_TIMEOUT_MS,
    );
    timer.unref();
    try {
      const record = await managedWorktrees.restore({
        id,
        ...(params.recoverExactState ? { recoverExactState: params.recoverExactState } : {}),
        ...(sessionRecovery ? { sessionRecovery } : {}),
        commitGuard,
        signal: opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal,
      });
      commitGuard?.();
      if (
        existingRecord?.removedAt === undefined &&
        record.ownerKind === "session" &&
        record.ownerId
      ) {
        sessionChanges.emit({ sessionKey: record.ownerId, factsInvalidated: true });
      }
      respond(true, publicWorktreeRecord(record, Boolean(params.expectedOwnerId)), undefined);
    } catch (error) {
      const reason = deadline.signal.aborted
        ? "timeout"
        : error instanceof WorktreeRestoreError
          ? error.reason
          : "restore-failed";
      const message =
        error instanceof WorktreeRecordNotFoundError
          ? `Workspace restore failed (${reason}): ${String(error)}. This workspace is no longer available and can't be restored. Start a new conversation.`
          : `Workspace restore failed (${reason}): ${String(error)}. Check the source repository, available disk space, and conflicting checkouts, then retry Restore or start a new conversation.`;
      respondError(respond, ErrorCodes.UNAVAILABLE, message, {
        details: { restoreReason: reason },
        retryable: false,
      });
    } finally {
      clearTimeout(timer);
    }
  }),
  "worktrees.branches": worktreeHandler(validateWorktreesBranchesParams, async (opts, params) => {
    const { respond } = opts;
    const repoRoot = await resolveAuthorizedRepoRoot(params.repoRoot, opts);
    if (!repoRoot) {
      return;
    }
    const cfg = opts.context.getRuntimeConfig();
    const branches = runGitReadOperation(
      {
        type: "repository.branches",
        input: { repoRoot, includeRepositoryStatus: params.includeRepositoryStatus },
      },
      {
        snapshot: true,
        signal: opts.signal,
        onRefresh: () => {
          if (
            opts.client?.connId &&
            opts.hasCurrentClientAuthority?.() !== false &&
            opts.context.getRuntimeConfig() === cfg
          ) {
            opts.context.broadcastToConnIds(
              "worktrees.branches.changed",
              { repoRoot: params.repoRoot },
              new Set([opts.client.connId]),
            );
          }
        },
      },
    );
    const [result, clone] = await Promise.all([
      branches,
      params.includeRepositoryStatus
        ? resolveRecordedProjectByRoot(repoRoot, { source: "cloned" })
        : undefined,
    ]);
    respond(true, clone ? { ...result, requiresWorktree: true } : result, undefined);
  }),
  "worktrees.gc": worktreeHandler(validateWorktreesGcParams, async (opts, params) => {
    const { respond, context } = opts;
    const commitGuard = captureWorktreeMutationGuard(params.expectedOwnerId, opts);
    if (commitGuard === null) {
      return;
    }
    commitGuard?.();
    let receipt;
    try {
      receipt = requestGatewayWorktreeMaintenance(context.getRuntimeConfig, {
        jobId: params.jobId,
        retryDeferred: params.retryDeferred,
      });
    } catch (error) {
      if (!(error instanceof WorktreeCleanupRetryConflictError)) {
        throw error;
      }
      respondError(respond, ErrorCodes.UNAVAILABLE, error.message, {
        details: { mutationAccepted: false },
        retryable: false,
      });
      return;
    }
    respond(true, receipt, undefined);
  }),
  "worktrees.recoverFile": worktreeHandler(
    validateWorktreesRecoverFileParams,
    async (opts, params) => {
      const commitGuard = captureWorktreeMutationGuard(params.expectedOwnerId, opts);
      if (!commitGuard) {
        return;
      }
      const { recoverLocalWorkspaceFile } =
        await import("../worker-environments/local-workspace-recovery.js");
      const result = await recoverLocalWorkspaceFile({
        ...params,
        cfg: opts.context.getRuntimeConfig(),
        signal: opts.signal,
        assertCurrent: commitGuard,
      });
      commitGuard();
      opts.respond(true, result, undefined);
    },
  ),
  "worktrees.recoverRemoval": worktreeHandler(
    validateWorktreesRecoverRemovalParams,
    async (opts, params) => {
      const { respond } = opts;
      const commitGuard = captureWorktreeMutationGuard(params.expectedOwnerId, opts);
      if (!commitGuard) {
        return;
      }
      const result = await managedWorktrees.recoverRemoval({
        id: normalizeOptionalString(params.id) ?? params.id,
        snapshot: params.snapshot,
        commitGuard,
        signal: opts.signal,
      });
      commitGuard();
      respond(true, result, undefined);
    },
  ),
  "worktrees.retireSnapshot": worktreeHandler(
    validateWorktreesRetireSnapshotParams,
    async (opts, params) => {
      const { respond } = opts;
      const commitGuard = captureWorktreeMutationGuard(params.expectedOwnerId, opts);
      if (!commitGuard) {
        return;
      }
      const { expectedOwnerId: _expectedOwnerId, ...input } = params;
      const result = await managedWorktrees.retireSnapshot({
        ...input,
        commitGuard,
        signal: opts.signal,
      });
      commitGuard();
      respond(true, result, undefined);
    },
  ),
};
