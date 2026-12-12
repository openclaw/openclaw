import { isDeepStrictEqual } from "node:util";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { resolveAgentMainSessionKey } from "./main-session.js";
import { resolveSessionStorePathCore } from "./paths.js";
import { patchSessionEntryCore } from "./session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { sessionEntryCommitGuardOptions } from "./session-source-authority.js";
import {
  isRecoverableOrphanedTemplateInitialization,
  TEMPLATE_INITIALIZATION_RECOVERY_GRACE_MS,
} from "./template-initialization-state.js";
import type { InternalSessionEntry } from "./types.js";

const log = createSubsystemLogger("sessions/template-initialization");

export type TemplateInitializationScope = {
  agentId: string;
  sessionKey: string;
  storePath: string;
};

type InitializationMutationOptions = {
  assertCurrent?: () => void;
  now?: number;
};

function initializationScopeForAgent(
  cfg: OpenClawConfig,
  agentId: string,
): TemplateInitializationScope {
  return {
    agentId,
    sessionKey: resolveAgentMainSessionKey({ cfg, agentId }),
    storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
  };
}

function matchesExpectedInitialization(
  current: InternalSessionEntry,
  expected: InternalSessionEntry,
): boolean {
  return (
    current.sessionId === expected.sessionId &&
    current.lifecycleRevision === expected.lifecycleRevision &&
    current.initializationPending === true &&
    current.templateSetup === undefined &&
    isDeepStrictEqual(current.templateInitialization, expected.templateInitialization)
  );
}

/** Clear only a row that has no resumable continuation and no live Add owner. */
export async function clearOrphanedTemplateInitialization(
  scope: TemplateInitializationScope,
  expectedEntry: InternalSessionEntry,
  options: InitializationMutationOptions = {},
): Promise<InternalSessionEntry | undefined> {
  const assertCurrent = options.assertCurrent ?? (() => {});
  const now = options.now ?? Date.now();
  if (!isRecoverableOrphanedTemplateInitialization(expectedEntry, scope.agentId, now)) {
    return undefined;
  }
  return (
    (await patchSessionEntryCore(
      scope,
      (current) => {
        assertCurrent();
        if (
          !current ||
          !matchesExpectedInitialization(current, expectedEntry) ||
          !isRecoverableOrphanedTemplateInitialization(current, scope.agentId, now)
        ) {
          return null;
        }
        return {
          initializationPending: undefined,
          templateInitialization: undefined,
        };
      },
      {
        preserveActivity: true,
        requireWriteSuccess: true,
        ...sessionEntryCommitGuardOptions(assertCurrent),
      },
    )) ?? undefined
  );
}

/**
 * Session-start recovery for a pending Template row left by a previous Gateway
 * process. The live Add owner is registered in-process, so an active Add is
 * never cleared here.
 */
export async function recoverOrphanedAgentInitializationInWorker(
  cfg: OpenClawConfig,
  agentId: string,
  assertCurrent: () => void = () => {},
): Promise<InternalSessionEntry | undefined> {
  const scope = initializationScopeForAgent(cfg, agentId);
  const entry = await readSessionEntryReadOnlyInWorker(scope, assertCurrent);
  if (!entry || !isRecoverableOrphanedTemplateInitialization(entry, agentId)) {
    return entry;
  }
  try {
    const cleared = await clearOrphanedTemplateInitialization(scope, entry, { assertCurrent });
    if (cleared) {
      log.info("Cleared an orphaned Template initialization", {
        agentId,
        sessionKey: scope.sessionKey,
        pendingForMs: Date.now() - (entry.updatedAt ?? Date.now()),
        graceMs: TEMPLATE_INITIALIZATION_RECOVERY_GRACE_MS,
      });
      return cleared;
    }
  } catch (error) {
    // Work admission must not fail because the residue could not be cleaned; the
    // next attempt (or doctor) can try again.
    log.warn("Could not clear an orphaned Template initialization", {
      agentId,
      sessionKey: scope.sessionKey,
      error: formatErrorMessage(error),
    });
  }
  return entry;
}

/**
 * Explicit operator reset. Unlike automatic recovery this is immediate, but it
 * still refuses a row that has a setup continuation or a live Add owner.
 */
export async function resetTemplateInitialization(
  scope: TemplateInitializationScope,
  expectedEntry: InternalSessionEntry,
  options: InitializationMutationOptions = {},
): Promise<InternalSessionEntry | undefined> {
  const assertCurrent = options.assertCurrent ?? (() => {});
  if (expectedEntry.initializationPending !== true || expectedEntry.templateSetup !== undefined) {
    return undefined;
  }
  return (
    (await patchSessionEntryCore(
      scope,
      (current) => {
        assertCurrent();
        if (
          !current ||
          !matchesExpectedInitialization(current, expectedEntry) ||
          current.templateSetup !== undefined
        ) {
          return null;
        }
        return {
          initializationPending: undefined,
          templateInitialization: undefined,
        };
      },
      {
        preserveActivity: true,
        requireWriteSuccess: true,
        ...sessionEntryCommitGuardOptions(assertCurrent),
      },
    )) ?? undefined
  );
}

export { initializationScopeForAgent };
