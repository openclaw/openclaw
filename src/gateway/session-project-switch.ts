import { requireGitBuffer, worktreePathExists } from "../agents/worktrees/git.js";
import {
  getRegistryWorktreeProvisionedPaths,
  readRegistryWorktree,
} from "../agents/worktrees/registry-read.js";
import { captureWorktreeRunEndContext } from "../agents/worktrees/run-end-lifecycle.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import { removeSessionWorktree } from "../sessions/session-worktree-lifecycle.js";

/** Ignored files that leaving this checkout would delete: snapshots do not keep them. */
export async function listUnsavedIgnoredFiles(id: string): Promise<string[]> {
  const record = await readRegistryWorktree(captureWorktreeRunEndContext(process.env), id);
  if (!record || record.removedAt !== undefined || !(await worktreePathExists(record.path))) {
    return [];
  }
  const provisioned = new Set(await getRegistryWorktreeProvisionedPaths(process.env, id));
  const output = await requireGitBuffer(record.path, [
    "-c",
    "core.fsmonitor=false",
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "--no-empty-directory",
  ]);
  return output
    .toString("utf8")
    .split("\0")
    .filter((file) => file && !provisioned.has(file));
}

async function parkCheckout(id: string, sessionKey: string, assertCurrent: () => void) {
  return await removeSessionWorktree({
    id,
    sessionKey,
    reason: "session-project-switch",
    commitGuard: assertCurrent,
  });
}

async function unparkCheckout(id: string, sessionKey: string, assertCurrent: () => void) {
  const record = await readRegistryWorktree(captureWorktreeRunEndContext(process.env), id);
  assertCurrent();
  if (!record || (record.removedAt !== undefined && !record.snapshotRef)) {
    return "expired" as const;
  }
  if (record.removedAt !== undefined) {
    await managedWorktrees.restore({
      id,
      commitGuard: assertCurrent,
      workerAuthority: {
        assertCurrent,
        predicates: [{ kind: "session-owner", id, sessionKey }],
      },
    });
  }
  return "restored" as const;
}

export class SessionCheckoutNotSavedError extends Error {}

/**
 * A session owns one live checkout, so leaving a project saves and removes its
 * checkout, and returning restores it. A failure before the new binding puts the
 * previous checkout back.
 */
export async function withParkedSessionCheckout<T>(params: {
  sessionKey: string;
  currentId: string;
  returningId: string | undefined;
  assertCurrent: () => void;
  isStillBound: () => Promise<boolean>;
  bind: (returning: "restored" | "expired" | undefined) => Promise<T>;
}): Promise<T> {
  const { sessionKey, currentId, returningId, assertCurrent } = params;
  const park = async (id: string, guard: () => void) => {
    const kept = await parkCheckout(id, sessionKey, guard);
    if (kept) {
      throw new SessionCheckoutNotSavedError(
        `The checkout on ${kept.branch} could not be saved (${kept.reason}); nothing was moved.`,
      );
    }
  };
  await park(currentId, assertCurrent);
  let restoredId: string | undefined;
  try {
    // A switch interrupted before binding can leave this session a second checkout.
    const stray = await managedWorktrees.findLiveByOwner("session", sessionKey);
    if (stray) {
      await park(stray.id, assertCurrent);
    }
    const returning = returningId
      ? await unparkCheckout(returningId, sessionKey, assertCurrent)
      : undefined;
    restoredId = returning === "restored" ? returningId : undefined;
    return await params.bind(returning);
  } catch (error) {
    if (await params.isStillBound()) {
      try {
        // Cancellation must not stop the previous checkout from coming back.
        if (restoredId) {
          await park(restoredId, () => {});
        }
        await unparkCheckout(currentId, sessionKey, () => {});
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          "The move failed and the previous checkout is still saved. Send a message to restore it.",
          { cause: restoreError },
        );
      }
    }
    throw error;
  }
}
