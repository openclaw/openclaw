import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { snapshotTranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import type { SessionTranscriptTargetBinding } from "../config/sessions/transcript-target-binding.js";
import type { SessionEntry, SessionIdleSummary } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isIdleSummaryDisabled } from "./prompt-cache-idle-compaction.js";
import {
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "./prompt-cache-keep-warm-candidates.js";

const log = createSubsystemLogger("agents/prompt-cache-idle-summary");

type SessionRow = NonNullable<PromptCacheIdleCompaction["row"]>;

// One session's writes land in order, so a release never overtakes the hold it ends.
const pending = new Map<string, Promise<void>>();

function enqueue(row: SessionRow, write: () => Promise<unknown>): Promise<void> {
  const key = `${row.agentId}\u0000${row.sessionKey}`;
  const next = (pending.get(key) ?? Promise.resolve()).then(write).then(
    () => undefined,
    (error: unknown) => {
      log.warn(`Idle summary store write failed: ${formatErrorMessage(error)}`);
    },
  );
  pending.set(key, next);
  void next.then(() => {
    if (pending.get(key) === next) {
      pending.delete(key);
    }
  });
  return next;
}

function storedIdleSummary(idle: PromptCacheIdleCompaction): SessionIdleSummary {
  const { source, route, expiresAt, endedAt, result } = idle;
  return {
    source: snapshotTranscriptEntryAnchor(source),
    route: {
      provider: route.provider,
      model: route.model,
      ...(route.authProfileId ? { authProfileId: route.authProfileId } : {}),
    },
    expiresAt,
    endedAt,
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
  const { row } = idle;
  if (!row) {
    return Promise.resolve();
  }
  return enqueue(row, () =>
    applySessionEntryOperation(
      row,
      {
        kind: "fields",
        patch: { idleSummary: storedIdleSummary(idle) },
        expected: { sessionId: idle.source.sessionId },
      },
      { preserveActivity: true, skipMaintenance: true, result: "none" },
    ),
  );
}

/** Removes this summary from its session row; a newer summary stays. */
export function releaseIdleSummary(idle: PromptCacheIdleCompaction): Promise<void> {
  const { row } = idle;
  if (!row) {
    return Promise.resolve();
  }
  return enqueue(row, () =>
    applySessionEntryOperation(
      row,
      {
        kind: "idle-summary-clear",
        sessionId: idle.source.sessionId,
        entryId: idle.source.entryId,
      },
      { preserveActivity: true, skipMaintenance: true, result: "none" },
    ),
  );
}

/**
 * The summary held for this session, restored from its row when the Gateway restarted since
 * keep-warm made it. Callers still check it against the transcript before reading it.
 */
export function restoreHeldIdleSummary(params: {
  key: string;
  target: SessionTranscriptTargetBinding | undefined;
  entry: Pick<SessionEntry, "sessionId" | "idleSummary"> | undefined;
  row: SessionRow;
  config: OpenClawConfig | undefined;
}): PromptCacheIdleCompaction | undefined {
  const { held } = promptCacheKeepWarmState;
  const { key, target, entry, row } = params;
  const current = held.get(key, target);
  const stored = entry?.idleSummary;
  if (current || !stored || !target) {
    return current;
  }
  const idle: PromptCacheIdleCompaction = { ...stored, row };
  if (
    isIdleSummaryDisabled(params.config) ||
    stored.source.sessionId !== entry.sessionId ||
    stored.source.sessionId !== target.sessionId ||
    stored.source.sessionKey !== target.sessionKey ||
    stored.source.agentId !== target.agentId
  ) {
    // A summary of an earlier session generation, or one kept after idle summaries were turned
    // off, can never apply.
    if (stored.source.sessionId !== entry.sessionId || isIdleSummaryDisabled(params.config)) {
      void releaseIdleSummary(idle);
    }
    return undefined;
  }
  {
    using preparation = held.prepare(key, target);
    preparation.hold(idle);
  }
  return held.get(key, target);
}
