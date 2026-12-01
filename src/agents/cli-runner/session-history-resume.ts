import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveCliTranscriptResumeStart } from "../../config/sessions/cli-session-binding.js";
import type { CliSessionBinding } from "../../config/sessions/types.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";
import { isExcludedFromModelReplay } from "../../shared/transcript-only-openclaw-assistant.js";
import type { SessionEntry } from "../sessions/session-manager.js";

export function readTranscriptRunMetadata(message: object) {
  return asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
}

// A reset closes the chat window: only its retained prefix and later entries belong to it.
// Compaction does not; summarized turns are still earlier messages in this chat.
export function resolveResetWindowStart(entries: SessionEntry[]): number {
  const boundaryIndex = entries.findLastIndex((entry) => entry.type === "reset");
  const boundary = entries[boundaryIndex];
  if (boundary?.type !== "reset") {
    return 0;
  }
  const keptIndex = entries.findIndex((entry) => entry.id === boundary.firstKeptEntryId);
  return keptIndex >= 0 && keptIndex < boundaryIndex ? keptIndex : boundaryIndex + 1;
}

/** Select unseen entries from the already loaded branch; never read the live parent. */
export function selectCliResumeEntries(
  entries: SessionEntry[],
  binding: CliSessionBinding | undefined,
  localSessionId: string | undefined,
  lastOrdinaryReply: number | undefined,
  eligible: ReadonlySet<SessionEntry>,
  requesterUserEntryId?: string,
): SessionEntry[] {
  const start = resolveCliTranscriptResumeStart({
    entries,
    binding,
    localSessionId,
    lastOrdinaryReply,
    windowStart: resolveResetWindowStart(entries),
  });
  if (start === undefined) {
    return [];
  }
  if (!binding?.forkNextResume) {
    return entries.slice(start);
  }

  const stoppedInputs = new Set<string>();
  const turns: SessionEntry[] = [];
  // A stopped partial identifies its own prompt, not a queued neighbor.
  for (let i = entries.length - 1; i >= start; i--) {
    const entry = entries[i]!;
    if (entry.type !== "message" || !eligible.has(entry)) {
      continue;
    }
    const message = entry.message;
    if (message.role === "assistant" && !isExcludedFromModelReplay(message)) {
      const abort = asOptionalRecord(asOptionalRecord(message)?.openclawAbort);
      if (abort?.aborted === true && typeof abort.runId === "string") {
        stoppedInputs.add(buildRunUserTurnIdempotencyKey(abort.runId));
        turns.push(entry);
      }
    } else if (message.role === "user") {
      const key = asOptionalRecord(message)?.idempotencyKey;
      if (
        entry.id === requesterUserEntryId ||
        (typeof key === "string" && stoppedInputs.has(key))
      ) {
        turns.push(entry);
      }
    }
  }
  return turns.toReversed();
}
