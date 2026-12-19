import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { SessionWorkStartInvalidatedError } from "../../config/sessions/work-start-error.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { captureAgentWorkspaceReadiness } from "../workspace-readiness.js";
import { worktreePathExists } from "./git.js";
import { captureWorktreeRegistryReadGuard, readRegistryWorktree } from "./registry-read.js";
import { retireMissingRegistryWorktree } from "./registry-retirement.js";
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
};

/** Lifecycle availability is shared by session projections and turn admission. */
export function sessionWorktreeAvailability(
  observation: SessionWorktreeObservation | null | undefined,
  sessionKey?: string,
): SessionWorktreeAvailability | undefined {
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

class SessionWorktreeUnavailableError extends SessionWorkStartInvalidatedError {
  constructor(
    id: string,
    label: string | undefined,
    availability: Exclude<SessionWorktreeAvailability, "ready">,
  ) {
    // Parents usually hit this on a child lane the person never opened, so name the session.
    // The label is capped because the chat error keeps only the first 240 characters.
    const session = label
      ? `Session "${truncateWithMarker(label, 40, { marker: "…", reserve: 1, trimEnd: true })}": its`
      : "This session's";
    super(
      availability === "unavailable"
        ? `${session} worktree was removed. OpenClaw can't restore it automatically. Ask an admin to recover the original workspace, or start a new session.`
        : `${session} worktree was removed. Agents can't restore it. Its creator or an admin can open ${label ? "that" : "this"} session and choose Restore workspace (admins: Settings > Worktrees), or start a new session.`,
    );
    log.warn("Session worktree unavailable", {
      worktreeId: id,
      reason: availability === "unavailable" ? "unavailable" : "restore-required",
    });
  }
}

/** Observe missing directories once at the lifecycle boundary, then publish the removal fact. */
export async function reconcileSessionWorktreeAvailability(
  record: ManagedWorktreeRecord | undefined,
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
  recoveryTarget?: SessionWorktreeRecoveryTarget,
): Promise<SessionWorktreeObservation> {
  if (record && record.removedAt === undefined && !(await worktreePathExists(record.path))) {
    assertCurrent();
    // A protected projection keeps its registry row and unique bytes, but cannot supply a checkout.
    const { hasLocalWorkspaceProjection } =
      await import("../../gateway/worker-environments/local-workspace-store.js");
    const protectedByProjection = await hasLocalWorkspaceProjection(record.id, env);
    assertCurrent();
    if (protectedByProjection) {
      return { record, missing: true };
    }
    return {
      record: (await retireMissingRegistryWorktree(env, record, Date.now(), assertCurrent)).record,
      missing: true,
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

/** Turns and passive Review refuse removed checkouts; only explicit restore provisions them. */
export async function resolveSessionWorktree(params: {
  binding: NonNullable<SessionEntry["worktree"]>;
  /** The session's list name (label or display name), shown in the refusal. */
  label: string | undefined;
  sessionKey: string;
  createdAt?: number;
  updatedAt?: number;
  assertCurrent: () => void;
  turn?: boolean;
}) {
  const { binding, sessionKey } = params;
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
      // The admitted creation owns this unpublished checkout and gates workspace effects.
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
  if (!worktree || availability !== "ready") {
    if (observation.missing && worktree?.removedAt === undefined) {
      // Retirement could not publish a removal; refresh the existing conversation projection.
      emitSessionLifecycleEvent({ sessionKey, reason: "workspace" });
    }
    throw new SessionWorktreeUnavailableError(
      binding.id,
      params.label,
      availability && availability !== "ready" ? availability : "unavailable",
    );
  }
  return { worktree, assertCurrent, context };
}
