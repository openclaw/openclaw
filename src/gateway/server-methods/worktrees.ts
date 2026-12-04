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
import { WorktreeRestoreError } from "../../agents/worktrees/errors.js";
import { WORKTREE_CHECKOUT_TIMEOUT_MS } from "../../agents/worktrees/git.js";
import {
  readLiveRegistryWorktreeByPath,
  readRegistryWorktree,
} from "../../agents/worktrees/registry-read.js";
import { captureWorktreeRunEndContext } from "../../agents/worktrees/run-end-lifecycle.js";
import { managedWorktrees, WorktreeSnapshotError } from "../../agents/worktrees/service.js";
import type { ManagedWorktreeRecord } from "../../agents/worktrees/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runGitReadOperation } from "../../infra/git-read-cache.js";
import { resolveRecordedProjectByRoot } from "../../projects/project-registry.js";
import { operatorRefusalText } from "../operator-refusal.js";
import { ADMIN_SCOPE } from "../operator-scopes.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import { requestGatewayWorktreeMaintenance } from "../worktree-maintenance.js";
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
import { resolveWorkspacePathContainment } from "./workspace-path-containment.js";

function publicWorktreeRecord(
  { gcRetry: _gcRetry, ...record }: ManagedWorktreeRecord,
  qualified = false,
) {
  if (!qualified) {
    delete record.gcProtection;
  }
  return record;
}

function invalidParams(respond: Parameters<GatewayRequestHandlers[string]>[0]["respond"]): void {
  respondError(respond, ErrorCodes.INVALID_REQUEST, "invalid worktrees parameters", {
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

/** Repository roots a write-scoped client may name; other host paths need operator.admin. */
async function resolveWriteScopedRepoRoot(
  repoRoot: string,
  cfg: OpenClawConfig,
): Promise<string | undefined> {
  const containment = await resolveWorkspacePathContainment(repoRoot, cfg);
  // A stored project row authorizes its canonical repo root for write-scoped clients.
  return containment?.path ?? (await resolveRecordedProjectByRoot(repoRoot))?.repoRoot;
}

/**
 * Admits a live managed worktree as a source checkout for a write-scoped client that could
 * create one from the same repository. Session-owned worktrees stay with their conversation,
 * so naming a path never borrows another chat's work.
 */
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
  return (await resolveWriteScopedRepoRoot(record.repoRoot, cfg)) ? record.path : undefined;
}

async function resolveAuthorizedRepoRoot(
  repoRoot: string,
  opts: Parameters<GatewayRequestHandlers[string]>[0],
): Promise<string | undefined> {
  const scopes = Array.isArray(opts.client?.connect.scopes) ? opts.client.connect.scopes : [];
  if (scopes.includes(ADMIN_SCOPE)) {
    return repoRoot;
  }
  const authorizedRoot = await resolveWriteScopedRepoRoot(
    repoRoot,
    opts.context.getRuntimeConfig(),
  );
  if (authorizedRoot) {
    return authorizedRoot;
  }
  // Shared structured missing-scope contract (same shape as fs.listDir and
  // sessions.groups.update) so clients can distinguish an authorization denial
  // from a repository inspection failure instead of parsing prose.
  opts.respond(
    false,
    undefined,
    missingScopeErrorShape({ missingScope: ADMIN_SCOPE, requiredScopes: [ADMIN_SCOPE] }),
  );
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
      // Repository hooks and .openclaw/worktree-setup.sh execute repo code.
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
    // Error replies that disclose a recorded removal need the same owner check as success.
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
        const removed = await managedWorktrees.removeIfLossless(id, guard);
        readingCleanupStatus = true;
        const cleanup = (await managedWorktrees.listRegistryRecords()).find(
          (record) => record.id === id,
        )?.runEndCleanup;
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
      // Snapshot failures are a structured outcome: clients decide whether
      // to retry with force instead of sniffing error strings.
      if (error instanceof WorktreeSnapshotError && !params.expectedOwnerId) {
        respond(true, { removed: false, snapshotError: error.snapshotError }, undefined);
        return;
      }
      const context = readingCleanupStatus
        ? "Cleanup status could not be read."
        : "Finalization reported an error.";
      const message = recorded
        ? `Worktree removal was recorded. ${context} ${String(error)}\nIf you need recovery, use openclaw worktrees list --json to look for a retained snapshot.`
        : String(error);
      respondError(recorded ? respondCurrent : respond, ErrorCodes.UNAVAILABLE, message, {
        ...(error instanceof WorktreeSnapshotError
          ? { details: { snapshotError: error.snapshotError } }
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
    if (opts.client?.connect && !opts.client.connect.scopes?.includes(ADMIN_SCOPE)) {
      // Admission lets operator.sessions.write through; only the owning session's writer restores.
      const record = await readRegistryWorktree(captureWorktreeRunEndContext(process.env), id);
      const owner =
        record?.ownerKind === "session"
          ? await resolveSessionMutationAuthorizationAsync({
              client: opts.client,
              context: opts.context,
              method: "worktrees.restore",
              requestParams: { sessionKey: record.ownerId },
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
        commitGuard,
        signal: opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal,
      });
      commitGuard?.();
      respond(true, publicWorktreeRecord(record, Boolean(params.expectedOwnerId)), undefined);
    } catch (error) {
      const reason = deadline.signal.aborted
        ? "timeout"
        : error instanceof WorktreeRestoreError
          ? error.reason
          : "restore-failed";
      respondError(
        respond,
        ErrorCodes.UNAVAILABLE,
        `Workspace restore failed (${reason}): ${String(error)}. Check the source repository, available disk space, and conflicting checkouts, then retry Restore or start a new conversation.`,
        { details: { restoreReason: reason }, retryable: false },
      );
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
    const receipt = requestGatewayWorktreeMaintenance(context.getRuntimeConfig, {
      jobId: params.jobId,
      retryDeferred: params.retryDeferred,
    });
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
