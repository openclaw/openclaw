import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveCliTranscriptResumeStart } from "../../config/sessions/cli-session-binding.js";
import type { CliSessionBinding } from "../../config/sessions/types.js";
import {
  normalizeInputProvenance,
  shouldPreserveUserFacingSessionStateForInputProvenance,
} from "../../sessions/input-provenance.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";
import { isExcludedFromModelReplay } from "../../shared/transcript-only-openclaw-assistant.js";
import type { SessionEntry, SessionMessageEntry } from "../sessions/session-manager.js";

export function readTranscriptRunMetadata(message: object) {
  return asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
}

type CliTurnKind = "ordinary" | "preserved" | "background";
export type CliReply = {
  index: number;
  kind: CliTurnKind;
};

// Legacy bindings use ordinary replies as their boundary; announcements may save only a reply.
export function classifyCliReplies(entries: SessionEntry[], provider: string | undefined) {
  const replies: CliReply[] = [];
  let kind: CliTurnKind = "ordinary";
  entries.forEach((entry, index) => {
    if (entry.type !== "message") {
      return;
    }
    const { message } = entry;
    if (message.role === "user") {
      const provenance = normalizeInputProvenance(
        "provenance" in message ? message.provenance : undefined,
      );
      kind = !shouldPreserveUserFacingSessionStateForInputProvenance(provenance)
        ? "ordinary"
        : provenance?.kind === "inter_session"
          ? "preserved"
          : "background";
    } else if (message.role === "assistant" && message.provider === provider) {
      const runId = readTranscriptRunMetadata(message)?.runId;
      const announced = typeof runId === "string" && runId.startsWith("announce:");
      replies.push({
        index,
        kind: announced ? "preserved" : kind,
      });
    }
  });
  return replies;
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

function stoppedPromptKey(message: object): string | undefined {
  const abort = asOptionalRecord(asOptionalRecord(message)?.openclawAbort);
  return abort?.aborted === true && typeof abort.runId === "string"
    ? buildRunUserTurnIdempotencyKey(abort.runId)
    : undefined;
}

/** Keep the opener first in the budget and count a stopped prompt and reply together. */
export function limitCliForkReplayTurns<T extends { entry: SessionMessageEntry }>(
  turns: T[],
  openerId: string | undefined,
  limit: number,
): T[] {
  const opener = turns.find(({ entry }) => entry.id === openerId);
  const kept = new Set(opener ? [opener] : []);
  const exchanges = new Map<string | SessionMessageEntry, T[]>();
  for (const turn of turns.toReversed()) {
    if (turn === opener) {
      continue;
    }
    const { message } = turn.entry;
    const inputKey =
      message.role === "assistant"
        ? stoppedPromptKey(message)
        : asOptionalRecord(message)?.idempotencyKey;
    const key = typeof inputKey === "string" ? inputKey : turn.entry;
    const exchange = exchanges.get(key);
    if (exchange) {
      exchange.push(turn);
    } else {
      exchanges.set(key, [turn]);
    }
  }
  for (const exchange of exchanges.values()) {
    if (kept.size + exchange.length <= limit) {
      for (const turn of exchange) {
        kept.add(turn);
      }
    }
  }
  return turns.filter((turn) => kept.has(turn));
}

/** Select unseen entries from the already loaded branch; never read the live parent transcript. */
export function selectCliResumeEntries(
  entries: SessionEntry[],
  binding: CliSessionBinding | undefined,
  localSessionId: string | undefined,
  lastOrdinaryReply: number | undefined,
  eligible: ReadonlySet<SessionEntry>,
  requesterUserEntryId?: string,
  liveForkRequesterRunId?: string,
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

  const requesterRunId =
    liveForkRequesterRunId &&
    entries.some(
      (entry) =>
        entry.id === requesterUserEntryId &&
        entry.type === "message" &&
        entry.message.role === "user" &&
        eligible.has(entry),
    )
      ? liveForkRequesterRunId
      : undefined;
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
      const key = stoppedPromptKey(message);
      if (key !== undefined) {
        stoppedInputs.add(key);
        turns.push(entry);
      }
    } else if (message.role === "user") {
      const key = asOptionalRecord(message)?.idempotencyKey;
      if (
        entry.id === requesterUserEntryId ||
        (requesterRunId !== undefined &&
          readTranscriptRunMetadata(message)?.steerTargetRunId === requesterRunId) ||
        (typeof key === "string" && stoppedInputs.has(key))
      ) {
        turns.push(entry);
      }
    }
  }
  return turns.toReversed();
}
