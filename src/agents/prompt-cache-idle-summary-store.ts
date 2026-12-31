import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { storedTranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import type { SessionTranscriptTargetBinding } from "../config/sessions/transcript-target-binding.js";
import type { SessionEntry, SessionIdleSummary } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isIdleSummaryDisabled } from "./prompt-cache-idle-compaction.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "./prompt-cache-keep-warm-candidates.js";

const log = createSubsystemLogger("agents/prompt-cache-idle-summary");

type SessionRow = NonNullable<PromptCacheIdleCompaction["row"]>;

function write(row: SessionRow, patch: Pick<SessionEntry, "idleSummary">): Promise<void> {
  return applySessionEntryOperation(
    row,
    { kind: "fields", patch },
    { preserveActivity: true, skipMaintenance: true, result: "none" },
  ).then(
    () => undefined,
    (error: unknown) => {
      log.warn(`Idle summary store write failed: ${formatErrorMessage(error)}`);
    },
  );
}

function storedIdleSummary(
  idle: PromptCacheIdleCompaction,
): SessionIdleSummary & { deferredRecovery: true } {
  const { source, route, expiresAt, endedAt, result } = idle;
  return {
    deferredRecovery: true,
    source: storedTranscriptEntryAnchor(source),
    route: {
      provider: route.provider,
      model: route.model,
      ...(route.authProfileId ? { authProfileId: route.authProfileId } : {}),
    },
    expiresAt,
    endedAt,
    ...(idle.notesDue === "return" ? { notesOwed: true } : {}),
    result: {
      summary: result.summary,
      firstKeptEntryId: result.firstKeptEntryId,
      tokensBefore: result.tokensBefore,
      ...(result.details === undefined ? {} : { details: result.details }),
    },
  };
}

/** Saves a held summary on its session row, so a Gateway restart keeps it. */
export function persistIdleSummary(idle: PromptCacheIdleCompaction): Promise<void> {
  return idle.row && idle.notesDue !== true
    ? write(idle.row, { idleSummary: storedIdleSummary(idle) })
    : Promise.resolve();
}

/** Stores a held summary once no notes attempt remains: saved, not needed or given up. */
export async function settleIdleSummaryNotes(
  key: string,
  target: SessionTranscriptTargetBinding,
): Promise<void> {
  const idle = promptCacheKeepWarmState.held.get(key, target);
  if (idle?.notesDue) {
    delete idle.notesDue;
    await persistIdleSummary(idle);
  }
}

/** Removes a summary no longer held from its session row. */
export function releaseIdleSummary(idle: PromptCacheIdleCompaction): Promise<void> {
  return idle.row ? write(idle.row, { idleSummary: undefined }) : Promise.resolve();
}

/** Leaves an applied summary on its session row until the turn's notes are saved. */
export function persistAppliedIdleSummary(idle: PromptCacheIdleCompaction): Promise<void> {
  if (!idle.row) {
    return Promise.resolve();
  }
  const { agentId, sessionKey } = idle.source;
  promptCacheKeepWarmState.owedNotes.add(promptCacheKeepWarmCandidateKey(agentId, sessionKey));
  return write(idle.row, { idleSummary: { ...storedIdleSummary(idle), applied: true } });
}

/** The history an applied summary replaced, while its notes are still due. */
export function readOwedNotesSource(entry: { idleSummary?: unknown } | undefined) {
  const stored = entry?.idleSummary;
  return isStoredIdleSummary(stored) && stored.applied ? stored.source : undefined;
}

/** Whether a turn of this process applied an idle summary whose notes are still due. */
export function owesIdleSummaryNotes(agentId: string, sessionKey: string): boolean {
  return promptCacheKeepWarmState.owedNotes.has(
    promptCacheKeepWarmCandidateKey(agentId, sessionKey),
  );
}

export function clearOwedNotes(key: string, row: SessionRow): Promise<void> {
  promptCacheKeepWarmState.owedNotes.delete(key);
  return write(row, { idleSummary: undefined });
}

// A row written before the key was reserved may hold another value under it; that one stays put.
function isStoredIdleSummary(value: unknown): value is SessionIdleSummary {
  return (
    isRecord(value) &&
    isRecord(value.source) &&
    isRecord(value.route) &&
    isRecord(value.result) &&
    typeof value.result.summary === "string"
  );
}

/**
 * The summary held for this session, restored from its row when the Gateway restarted since
 * keep-warm made it. Callers still check it against the transcript before reading it.
 */
export function restoreHeldIdleSummary(params: {
  key: string;
  target: SessionTranscriptTargetBinding | undefined;
  entry: { idleSummary?: unknown } | undefined;
  row: SessionRow;
  config: OpenClawConfig | undefined;
}): PromptCacheIdleCompaction | undefined {
  const { held } = promptCacheKeepWarmState;
  const { key, target, entry, row } = params;
  const current = held.get(key, target);
  const stored = entry?.idleSummary;
  // Settings that turn idle summaries off retire a held or stored one even when no request
  // boundary runs; a summary mid-append settles through its own recovery.
  if (isIdleSummaryDisabled(params.config) && !current?.pendingAppend) {
    if (current) {
      held.discard(key, current);
    }
    if (!current?.row && isStoredIdleSummary(stored) && !stored.applied) {
      void write(row, { idleSummary: undefined });
    }
    return undefined;
  }
  if (current || !target || !isStoredIdleSummary(stored) || stored.applied) {
    return current;
  }
  // Older transient checkpoints can name tools the returning agent cannot
  // call. Leave them unused until the next idle run replaces them.
  if (!("deferredRecovery" in stored) || stored.deferredRecovery !== true) {
    return undefined;
  }
  const idle: PromptCacheIdleCompaction = {
    ...stored,
    row,
    notesDue: stored.notesOwed ? "return" : "restored",
  };
  {
    using preparation = held.prepare(key, target);
    preparation.hold(idle);
  }
  return held.get(key, target);
}
