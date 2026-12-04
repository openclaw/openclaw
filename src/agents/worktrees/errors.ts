import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import type { PreservedSessionWorktree } from "../../../packages/gateway-protocol/src/schema/sessions-delete.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import type { GitResult } from "./git.js";
import type { PreparedWorktreeTemplate } from "./template-cache.js";
import type { WorktreeRegistryPredicate } from "./types.js";

/** Worker and child-process uncertainty both retain artifacts until native settlement. */
export function hasWorktreeUnknownOutcome(error: unknown): boolean {
  return (
    hasCommandProcessCleanupError(error) ||
    collectNestedErrorCandidates(error).some(
      (cause) => extractErrorCode(cause) === "outcome-unknown",
    )
  );
}

export async function releaseCheckoutTemplateReader(
  reader: Pick<PreparedWorktreeTemplate, "release"> | undefined,
  outcome: { result: GitResult } | { error: unknown },
): Promise<void> {
  try {
    await reader?.release("error" in outcome ? outcome.error : undefined);
  } catch (releaseError) {
    const result = "result" in outcome ? outcome.result : undefined;
    // Preserve native settlement and lease errors, even if their cause is a database lock.
    if (
      result?.termination === "exit" &&
      result.code !== null &&
      result.code !== 0 &&
      result.cleanup !== "uncertain" &&
      isSqliteLockError(releaseError) &&
      !hasWorktreeUnknownOutcome(releaseError)
    ) {
      throw new Error(
        `Git checkout exited with code ${result.code} and template reader release failed`,
        {
          cause: releaseError,
        },
      );
    }
    throw releaseError;
  }
}

export class WorktreeRepositoryError extends Error {
  readonly reason?: "unborn";

  constructor(message: string, options?: ErrorOptions & { reason?: "unborn" }) {
    super(message, options);
    this.name = "WorktreeRepositoryError";
    this.reason = options?.reason;
  }
}

export type WorktreePreservationReason =
  | "nested-repository"
  | "repository-corrupt"
  | "permission-denied";

/** The code survives the existing Git worker error transport. */
export class WorktreePreservationError extends Error {
  constructor(
    readonly code: WorktreePreservationReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class WorktreeRemovalContentionError extends Error {
  constructor(
    readonly kind: "busy" | "finalized",
    message: string,
    readonly blockedByRun?: { worktreeId: string; pid: number },
  ) {
    super(message);
    this.name = "WorktreeRemovalContentionError";
  }
}

export class WorktreeRemovalLockError extends Error {
  constructor(
    readonly kind: "busy" | "foreign-lock",
    message: string,
  ) {
    super(message);
    this.name = "WorktreeRemovalLockError";
  }
}

export class SessionWorktreeSourceChangedError extends Error {}

/** The id names no managed worktree record that the requested operation can act on. */
export class WorktreeRecordNotFoundError extends Error {}

export class WorktreeRestoreError extends Error {
  constructor(
    readonly reason: "snapshot-invalid" | "base-invalid" | "conflict",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class SessionWorktreeLifecycleError extends Error {
  constructor(
    message: string,
    readonly reason: PreservedSessionWorktree["reason"] | "restore-failed" | "session-changed",
  ) {
    super(message);
  }
}

export class WorktreePendingContentionError extends Error {
  constructor(
    readonly worktreeId: string,
    readonly capacityLimit?: () => number,
  ) {
    super(
      "The previous checkout is still reserved. Wait and try again. If it stays reserved, ask an operator to check whether setup is still running.",
    );
    this.name = "WorktreePendingContentionError";
  }
}

export function registryAuthorityChanged(
  kind: WorktreeRegistryPredicate["kind"] | "lifecycle" | "publication",
): Error {
  switch (kind) {
    case "publication":
      return new SessionWorktreeSourceChangedError("The GitHub publication worktree changed");
    case "snapshot-retirement":
      return new Error("Worktree snapshot retirement identity changed");
    case "exact-snapshot":
      return new Error(
        "Exact-state recovery owner or lifecycle changed; source and snapshot preserved",
      );
    case "exact-owner":
      return new Error("Worktree exact-state owner or lifecycle changed; checkout preserved");
    case "activity":
      return new WorktreeRemovalLockError("busy", "worktree activity changed during cleanup");
    case "session-owner":
      return new SessionWorktreeLifecycleError(
        "Session worktree ownership changed; retry cleanup.",
        "owner-mismatch",
      );
    case "source-record":
      return new SessionWorktreeSourceChangedError(
        "Accepted managed source changed during preparation",
      );
    case "source-owner":
      return new SessionWorktreeSourceChangedError(
        "Spawn parent managed worktree changed; retry from its current session",
      );
    case "projection":
      return new Error("Managed projection owner changed during settlement");
    case "record":
      return new Error(
        "Worktree registry changed during recovery; remaining source and original snapshot preserved",
      );
    default:
      return new WorktreeRemovalContentionError(
        "busy",
        "Worktree owner or binding changed; checkout preserved",
      );
  }
}
