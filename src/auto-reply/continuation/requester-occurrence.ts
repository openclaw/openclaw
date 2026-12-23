// Continuation (karmaterminal): the requester session occurrence a delegate claim is bound to.
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { getRuntimeConfig } from "../../config/config.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { captureSessionRecipientAuthority } from "../../config/sessions/session-accessor.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import { readSessionEntryWithOwnerAbsenceInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionRecipientAuthority } from "../../config/sessions/session-recipient-authority-types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import type {
  RequesterOccurrence,
  RequesterOccurrenceEntry,
} from "./requester-occurrence.types.js";

type OccurrenceState = {
  persistedChainState?: {
    expectedRequesterOccurrence?: { sessionId?: string; lifecycleRevision?: string };
  };
  claimedRequesterOccurrence?: RequesterOccurrence;
};

/** Capture and delivery must read the same row, so an unscoped key resolves its agent here for both. */
function resolveRequesterEntryScope(
  sessionKey: string,
  ownerAgentId: string | undefined,
  env?: NodeJS.ProcessEnv,
): RequesterEntryScope {
  const config = getRuntimeConfig();
  const agentId = resolveSessionAgentId({
    sessionKey,
    config,
    agentId: parseAgentSessionKey(sessionKey) ? undefined : ownerAgentId,
  });
  return {
    agentId,
    ...(env ? { env } : {}),
    sessionKey,
    storePath: resolveSessionStorePathCore(config.session?.store, {
      agentId,
      ...(env ? { env } : {}),
    }),
  };
}

export async function loadRequesterSessionEntryInWorker(
  sessionKey: string,
  ownerAgentId: string | undefined,
  assertCurrent: () => void,
  env?: NodeJS.ProcessEnv,
): Promise<RequesterOccurrenceEntry | undefined> {
  return await readRequesterOccurrenceEntryInWorker(
    resolveRequesterEntryScope(sessionKey, ownerAgentId, env),
    assertCurrent,
  );
}

type RequesterEntryScope = {
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  sessionKey: string;
  storePath: string;
};

/** The Gateway's main thread may not open a PostgreSQL store, so every requester read runs in the worker. */
export async function readRequesterOccurrenceEntryInWorker(
  scope: RequesterEntryScope,
  assertCurrent: () => void,
): Promise<RequesterOccurrenceEntry | undefined> {
  return toRequesterOccurrenceEntry(
    await readSessionEntryWithOwnerAbsenceInWorker(
      { ...scope, hydrateSkillPromptRefs: false, readConsistency: "latest" },
      assertCurrent,
    ),
  );
}

function toRequesterOccurrenceEntry({
  entry,
  ownerAbsent,
}: {
  entry: SessionEntry | undefined;
  ownerAbsent: boolean;
}): RequesterOccurrenceEntry | undefined {
  return (
    entry && {
      sessionId: entry.sessionId,
      ...(entry.lifecycleRevision ? { lifecycleRevision: entry.lifecycleRevision } : {}),
      ownerAbsent,
    }
  );
}

export function captureRequesterOccurrence(
  entry: RequesterOccurrenceEntry | undefined,
): RequesterOccurrence | undefined {
  if (!entry?.sessionId || (!entry.lifecycleRevision && !entry.ownerAbsent)) {
    return undefined;
  }
  return {
    sessionId: entry.sessionId,
    ...(entry.lifecycleRevision ? { lifecycleRevision: entry.lifecycleRevision } : {}),
    ...(entry.ownerAbsent ? { ownerAbsent: true as const } : {}),
  };
}

export function matchesRequesterOccurrence(
  entry: RequesterOccurrenceEntry | undefined,
  occurrence: RequesterOccurrence,
): boolean {
  if (!entry?.sessionId || (occurrence.ownerAbsent && !entry.ownerAbsent)) {
    return false;
  }
  return isSameSessionOccurrence(
    { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision },
    occurrence,
  );
}

/**
 * Bind an ownerless notice to the session it was written for, so every delivery boundary up to
 * prompt adoption refuses it once that session gains an owner or is replaced.
 */
export async function captureOwnerlessRequesterAuthority(
  scope: RequesterEntryScope,
  occurrence: RequesterOccurrence,
): Promise<SessionRecipientAuthority | undefined> {
  const { epoch, ownerlessOccurrence } = await captureSessionRecipientAuthority(scope, {
    includeNoticeTarget: true,
  });
  return ownerlessOccurrence && isSameSessionOccurrence(ownerlessOccurrence, occurrence)
    ? { state: "bound", epoch, ownerlessOccurrence }
    : undefined;
}

export async function captureOwnerlessNoticeAuthority(
  sessionKey: string,
  ownerAgentId: string | undefined,
  occurrence: RequesterOccurrence,
  env?: NodeJS.ProcessEnv,
): Promise<SessionRecipientAuthority | undefined> {
  return await captureOwnerlessRequesterAuthority(
    resolveRequesterEntryScope(sessionKey, ownerAgentId, env),
    occurrence,
  );
}

/** The planned occurrence wins; a claim for another session never stands in for it. */
export function resolveClaimedRequesterOccurrence(
  state: OccurrenceState | undefined,
): RequesterOccurrence | undefined {
  const planned = state?.persistedChainState?.expectedRequesterOccurrence;
  const claimed = state?.claimedRequesterOccurrence;
  if (!planned?.sessionId) {
    return claimed;
  }
  const sameSession = claimed?.sessionId === planned.sessionId;
  if (!planned.lifecycleRevision) {
    return sameSession ? claimed : undefined;
  }
  return {
    sessionId: planned.sessionId,
    lifecycleRevision: planned.lifecycleRevision,
    ...(sameSession && claimed?.ownerAbsent ? { ownerAbsent: true as const } : {}),
  };
}
