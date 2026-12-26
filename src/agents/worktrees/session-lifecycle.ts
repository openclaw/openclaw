import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { SessionWorkStartInvalidatedError } from "../../config/sessions/work-start-error.js";
import { emitAgentRunStatusEvent } from "../../infra/agent-run-status-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { captureAgentWorkspaceReadiness } from "../workspace-readiness.js";
import { WorktreeRestoreError, WorktreeSlotLimitError } from "./errors.js";
import { worktreePathExists, WORKTREE_CHECKOUT_TIMEOUT_MS } from "./git.js";
import { oweRecreatedNotice, readOwedRecreatedNotice } from "./recreated-notice.js";
import { captureWorktreeRegistryReadGuard, readRegistryWorktree } from "./registry-read.js";
import {
  isWorktreeStorageAvailable,
  retireMissingRegistryWorktree,
} from "./registry-retirement.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import {
  observeMissingSessionWorktree,
  type SessionWorktreeRecoveryTarget,
} from "./session-recovery.js";
import type { ManagedWorktreeRecord } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");

export type SessionWorktreeAvailability =
  | "ready"
  | "removed-snapshot"
  | "removed-fresh"
  | "unavailable";

export type SessionWorktreeObservation = {
  record: ManagedWorktreeRecord | undefined;
  missing?: true;
  freshRestorable?: true;
  restoreBlockedBy?: "storage-unavailable" | "local-workspace-projection";
};

export function sessionWorktreeAvailability(
  observation: SessionWorktreeObservation | null | undefined,
  sessionKey?: string,
): SessionWorktreeAvailability | undefined {
  if (observation?.restoreBlockedBy === "local-workspace-projection") {
    return "unavailable";
  }
  if (observation?.restoreBlockedBy === "storage-unavailable") {
    return undefined;
  }
  const record = observation?.record;
  if (!record && sessionKey && captureAgentWorkspaceReadiness(sessionKey)?.isReady?.() === false) {
    return undefined;
  }
  if (record && record.removedAt === undefined && !observation?.missing) {
    return "ready";
  }
  if (record?.snapshotRef) {
    return "removed-snapshot";
  }
  if (record || observation?.freshRestorable) {
    return "removed-fresh";
  }
  return "unavailable";
}

export type SessionWorktreeRestore = {
  signal?: AbortSignal;
  runId?: string;
  onStart?: () => Promise<void> | void;
};

function describeSession(label: string | undefined) {
  return label
    ? `Session "${truncateWithMarker(label, 40, { marker: "…", reserve: 1, trimEnd: true })}": its`
    : "This session's";
}

class SessionWorktreeRestoreFailedError extends SessionWorkStartInvalidatedError {
  constructor(id: string, label: string | undefined, timedOut: boolean, cause: unknown) {
    const detail = timedOut
      ? "The restore timed out."
      : cause instanceof WorktreeRestoreError || cause instanceof WorktreeSlotLimitError
        ? `${cause.message.replace(/[.\s]+$/u, "")}.`
        : "Check the source repository and free disk space on the Gateway host.";
    super(
      `${describeSession(label)} worktree was removed and could not be restored. ${detail} Send another message to retry, or start a new session.`,
      { cause },
    );
    log.warn("Session worktree restore failed", {
      worktreeId: id,
      reason: timedOut
        ? "timeout"
        : cause instanceof WorktreeRestoreError
          ? cause.reason
          : "restore-failed",
      error: String(cause),
    });
  }
}

export class SessionWorktreeUnavailableError extends SessionWorkStartInvalidatedError {
  constructor(
    id: string,
    label: string | undefined,
    availability: Exclude<SessionWorktreeAvailability, "ready">,
    blockedBy: SessionWorktreeObservation["restoreBlockedBy"],
  ) {
    const session = describeSession(label);
    super(
      blockedBy === "local-workspace-projection"
        ? `${session} worktree was removed. A local copy may contain unsaved changes. Ask an admin to recover those files before continuing, or start a new session.`
        : blockedBy === "storage-unavailable"
          ? `${session} worktree storage is temporarily unavailable. Reconnect or mount the original storage, then retry. The registered checkout is retained.`
          : availability === "unavailable"
            ? `${session} worktree was removed. OpenClaw can't restore it automatically. Ask an admin to recover the original workspace, or start a new session.`
            : `${session} worktree was removed. Send a message in ${label ? "that" : "this"} session to restore it.`,
    );
    log.warn("Session worktree unavailable", {
      worktreeId: id,
      reason: blockedBy ?? (availability === "unavailable" ? "unavailable" : "restore-required"),
    });
  }
}

export async function reconcileSessionWorktreeAvailability(
  record: ManagedWorktreeRecord | undefined,
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
  recoveryTarget?: SessionWorktreeRecoveryTarget,
): Promise<SessionWorktreeObservation> {
  if (record && record.removedAt === undefined && !(await worktreePathExists(record.path))) {
    assertCurrent();
    const { hasLocalWorkspaceProjection } =
      await import("../../gateway/worker-environments/local-workspace-store.js");
    const protectedByProjection = await hasLocalWorkspaceProjection(record.id, env);
    assertCurrent();
    if (protectedByProjection) {
      const online = await isWorktreeStorageAvailable(record);
      assertCurrent();
      return {
        record,
        missing: true,
        restoreBlockedBy: online ? "local-workspace-projection" : "storage-unavailable",
      };
    }
    const retirement = await retireMissingRegistryWorktree(env, record, Date.now(), assertCurrent);
    if (retirement.protection === "checkout-reappeared") {
      return { record: retirement.record };
    }
    return {
      record: retirement.record,
      missing: true,
      restoreBlockedBy: retirement.protection,
    };
  }
  if (!record && recoveryTarget) {
    if (captureAgentWorkspaceReadiness(recoveryTarget.sessionKey)?.isReady?.() === false) {
      return { record: undefined };
    }
    try {
      return await observeMissingSessionWorktree(recoveryTarget, env, assertCurrent);
    } catch (error) {
      assertCurrent();
      log.warn("Could not recover the missing worktree record", {
        worktreeId: recoveryTarget.binding.id,
        error: String(error),
      });
      return { record: undefined };
    }
  }
  return { record };
}

export async function resolveSessionWorktree(params: {
  binding: NonNullable<SessionEntry["worktree"]>;
  label: string | undefined;
  sessionKey: string;
  noticeSessionKey?: string;
  createdAt?: number;
  updatedAt?: number;
  assertCurrent: () => void;
  turn?: boolean;
  deferRestore?: boolean;
  restore?: SessionWorktreeRestore;
}) {
  const { binding, sessionKey, noticeSessionKey = sessionKey } = params;
  const context = captureWorktreeRunEndContext(process.env);
  const accept = params.turn
    ? undefined
    : captureWorktreeRegistryReadGuard(context, "lifecycle", {
        id: binding.id,
        ownerKind: "session",
        ownerId: sessionKey,
      });
  let worktree = await readRegistryWorktree(context, binding.id);
  const initiallyMissing = !worktree;
  let assertOwner = accept?.(worktree);
  let assertCurrent = assertOwner
    ? composeSessionSourceAssertion([params.assertCurrent], (assertSource) => {
        assertSource();
        assertOwner?.();
      })
    : params.assertCurrent;
  assertCurrent();
  if (!worktree && params.turn) {
    const readiness = captureAgentWorkspaceReadiness(sessionKey);
    if (readiness?.isReady?.() === false) {
      readiness.assertCurrent();
      return undefined;
    }
  }
  if (
    worktree &&
    (worktree.ownerKind !== "session" ||
      worktree.ownerId !== sessionKey ||
      worktree.repoRoot !== binding.repoRoot ||
      worktree.branch !== binding.branch)
  ) {
    throw new Error("Session worktree owner changed");
  }
  const observation = await reconcileSessionWorktreeAvailability(
    worktree,
    context.environment,
    params.assertCurrent,
    {
      sessionKey,
      binding,
      createdAt: params.createdAt,
      updatedAt: params.updatedAt,
    },
  );
  worktree = observation.record;
  if (initiallyMissing && worktree && !params.turn) {
    assertOwner = captureWorktreeRegistryReadGuard(context, "lifecycle", worktree)(worktree);
    assertCurrent = composeSessionSourceAssertion([params.assertCurrent], (assertSource) => {
      assertSource();
      assertOwner?.();
    });
  }
  const availability = sessionWorktreeAvailability(observation);
  if (
    params.deferRestore &&
    (availability === "removed-snapshot" ||
      availability === "removed-fresh" ||
      observation.restoreBlockedBy === "local-workspace-projection")
  ) {
    return undefined;
  }
  if (params.restore && availability !== "ready" && !observation.restoreBlockedBy) {
    const recreated = !worktree?.snapshotRef || observation.missing === true;
    assertCurrent();
    await params.restore.onStart?.();
    assertCurrent();
    const live = await readRegistryWorktree(context, binding.id);
    if (
      live?.ownerKind === "session" &&
      live.ownerId === sessionKey &&
      live.removedAt === undefined &&
      (await worktreePathExists(live.path))
    ) {
      assertCurrent();
      return {
        worktree: live,
        assertCurrent,
        context,
        notice: readOwedRecreatedNotice(noticeSessionKey, live.id),
      };
    }
    worktree = await restoreSessionWorktree({
      ...params,
      noticeSessionKey,
      restore: params.restore,
      registered: worktree !== undefined,
      recreated,
    });
    return {
      worktree,
      assertCurrent,
      context,
      notice: readOwedRecreatedNotice(noticeSessionKey, worktree.id),
    };
  }
  if (!worktree || availability !== "ready") {
    if (observation.missing && worktree?.removedAt === undefined) {
      emitSessionLifecycleEvent({ sessionKey, reason: "workspace" });
    }
    throw new SessionWorktreeUnavailableError(
      binding.id,
      params.label,
      availability && availability !== "ready" ? availability : "unavailable",
      observation.restoreBlockedBy,
    );
  }
  return {
    worktree,
    assertCurrent,
    context,
    notice: readOwedRecreatedNotice(noticeSessionKey, worktree.id),
  };
}

async function restoreSessionWorktree(params: {
  binding: NonNullable<SessionEntry["worktree"]>;
  label: string | undefined;
  sessionKey: string;
  noticeSessionKey: string;
  createdAt?: number;
  updatedAt?: number;
  assertCurrent: () => void;
  restore: SessionWorktreeRestore;
  registered: boolean;
  recreated: boolean;
}): Promise<ManagedWorktreeRecord> {
  const { assertCurrent, binding, restore, sessionKey } = params;
  assertCurrent();
  if (restore.runId) {
    emitAgentRunStatusEvent({ runId: restore.runId, sessionKey, phase: "preparing_workspace" });
  }
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error("Worktree restore timed out")),
    WORKTREE_CHECKOUT_TIMEOUT_MS,
  );
  timer.unref();
  try {
    const { managedWorktrees } = await import("./service.js");
    const restored = await managedWorktrees.restore({
      id: binding.id,
      ...(params.registered
        ? {
            workerAuthority: {
              assertCurrent,
              predicates: [{ kind: "session-owner", id: binding.id, sessionKey }],
            },
          }
        : {
            sessionRecovery: {
              sessionKey,
              binding,
              createdAt: params.createdAt,
              updatedAt: params.updatedAt,
            },
          }),
      signal: restore.signal ? AbortSignal.any([restore.signal, deadline.signal]) : deadline.signal,
      commitGuard: assertCurrent,
    });
    if (params.recreated) {
      oweRecreatedNotice(sessionKey, restored.id);
      oweRecreatedNotice(params.noticeSessionKey, restored.id);
    }
    assertCurrent();
    log.info("Session worktree restored", { worktreeId: binding.id });
    return restored;
  } catch (error) {
    restore.signal?.throwIfAborted();
    assertCurrent();
    throw new SessionWorktreeRestoreFailedError(
      binding.id,
      params.label,
      deadline.signal.aborted,
      error,
    );
  } finally {
    clearTimeout(timer);
    emitSessionLifecycleEvent({ sessionKey, reason: "workspace" });
  }
}
