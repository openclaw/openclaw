import type { InternalSessionEntry } from "./types.js";

/**
 * A pending Template initialization is only a work barrier while its owner is
 * alive. The Add flow registers its canonical agent here before it persists the
 * pending session, and releases it when the session settles or rolls back.
 *
 * A Gateway restart drops this process-local set, which is exactly what makes a
 * pending row from the previous process recoverable.
 */
const ACTIVE_INITIALIZATION_TTL_MS = 30 * 60_000;
const activeInitializations = new Map<string, { expiresAt: number; token: object }>();

export type TemplateInitializationActivity = {
  /** Extend the owned lease without replacing the token (for long installs). */
  refresh: () => void;
  /** Release only the registration this handle created. */
  release: () => void;
};

export function markTemplateInitializationActive(agentId: string): TemplateInitializationActivity {
  const token = {};
  const registration = { expiresAt: Date.now() + ACTIVE_INITIALIZATION_TTL_MS, token };
  activeInitializations.set(agentId, registration);
  return {
    refresh: () => {
      if (activeInitializations.get(agentId) === registration) {
        registration.expiresAt = Date.now() + ACTIVE_INITIALIZATION_TTL_MS;
      }
    },
    release: () => {
      if (activeInitializations.get(agentId) === registration) {
        activeInitializations.delete(agentId);
      }
    },
  };
}

export function isTemplateInitializationActive(agentId: string, now = Date.now()): boolean {
  const registration = activeInitializations.get(agentId);
  if (!registration) {
    return false;
  }
  if (registration.expiresAt <= now) {
    activeInitializations.delete(agentId);
    return false;
  }
  return true;
}

/**
 * A small guard against a cross-process Add that has written the pending row but
 * has not reached its next checkpoint yet. The row's `updatedAt` is creation
 * activity, not the Add's heartbeat, so this only covers the first minute.
 */
export const TEMPLATE_INITIALIZATION_RECOVERY_GRACE_MS = 60_000;

type RecoverableInitializationEntry = Partial<
  Pick<
    InternalSessionEntry,
    "initializationPending" | "templateInitialization" | "templateSetup" | "createdAt" | "updatedAt"
  >
>;

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * The pending row's age is its earliest durable timestamp. `updatedAt` is not a
 * creation fact: ordinary session activity (an inbound message, a touch on
 * admission) rewrites it, so using it alone would restart the grace window on
 * every attempt and keep an orphan blocked forever.
 */
function resolvePendingSince(entry: RecoverableInitializationEntry): number | undefined {
  const timestamps = [entry.createdAt, entry.updatedAt].filter(validTimestamp);
  return timestamps.length > 0 ? Math.min(...timestamps) : undefined;
}

function hasInitializationCheckpoint(entry: RecoverableInitializationEntry): boolean {
  const initialization = entry.templateInitialization;
  return (
    initialization?.preparing !== undefined ||
    initialization?.configured !== undefined ||
    (typeof initialization?.source?.packageName === "string" &&
      typeof initialization.workspaceIdentity === "string" &&
      initialization.agentConfig !== undefined)
  );
}

/**
 * True when the pending marker has no continuation an Add could resume from and
 * no live owner in this process. Such a row can never settle on its own; session
 * start clears it instead of blocking every message forever.
 */
export type OrphanRecoveryOptions = {
  /**
   * Offline commands own the state exclusively, so no cross-process Add can be
   * inside the writer's grace window; they may skip the time gate.
   */
  ignoreGrace?: boolean;
};

export function isRecoverableOrphanedTemplateInitialization(
  entry: RecoverableInitializationEntry | null | undefined,
  agentId: string,
  now = Date.now(),
  options: OrphanRecoveryOptions = {},
): boolean {
  const pendingSince = entry ? resolvePendingSince(entry) : undefined;
  return (
    entry?.initializationPending === true &&
    entry.templateInitialization !== undefined &&
    !hasInitializationCheckpoint(entry) &&
    entry.templateSetup === undefined &&
    !isTemplateInitializationActive(agentId, now) &&
    (options.ignoreGrace === true ||
      pendingSince === undefined ||
      now - pendingSince >= TEMPLATE_INITIALIZATION_RECOVERY_GRACE_MS)
  );
}
