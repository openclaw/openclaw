import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readCliTranscriptRunMetadata,
  resolveCliTranscriptResumeStart,
} from "../../config/sessions/cli-session-binding.js";
import type { CliSessionBinding } from "../../config/sessions/types.js";
import {
  normalizeInputProvenance,
  shouldPreserveUserFacingSessionStateForInputProvenance,
} from "../../sessions/input-provenance.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";
import { isExcludedFromModelReplay } from "../../shared/transcript-only-openclaw-assistant.js";
import type { SessionEntry, SessionMessageEntry } from "../sessions/session-manager.js";

type CliTurnKind = "ordinary" | "preserved" | "background";
export type CliReply = {
  index: number;
  kind: CliTurnKind;
};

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
      const runId = readCliTranscriptRunMetadata(message)?.runId;
      const announced = typeof runId === "string" && runId.startsWith("announce:");
      replies.push({
        index,
        kind: announced ? "preserved" : kind,
      });
    }
  });
  return replies;
}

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

function steeredPromptKey(message: object): string | undefined {
  const runId = readCliTranscriptRunMetadata(message)?.steerTargetRunId;
  return typeof runId === "string" ? buildRunUserTurnIdempotencyKey(runId) : undefined;
}

export function limitCliForkReplayTurns<T extends { entry: SessionMessageEntry }>(
  turns: T[],
  openerId: string | undefined,
  limit: number,
): T[] {
  const opener = turns.find(({ entry }) => entry.id === openerId);
  const kept = new Set(opener ? [opener] : []);
  const stoppedInputs = new Set(turns.map(({ entry }) => stoppedPromptKey(entry.message)));
  const exchanges = new Map<string | SessionMessageEntry, T[]>();
  for (const turn of turns.toReversed()) {
    if (turn === opener) {
      continue;
    }
    const { message } = turn.entry;
    const steeringKey = steeredPromptKey(message);
    const inputKey =
      stoppedPromptKey(message) ??
      (steeringKey && stoppedInputs.has(steeringKey)
        ? steeringKey
        : asOptionalRecord(message)?.idempotencyKey);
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

export function selectCliResumeEntries(
  entries: SessionEntry[],
  binding: CliSessionBinding | undefined,
  localSessionId: string | undefined,
  lastOrdinaryReply: number | undefined,
  eligible: ReadonlySet<SessionEntry>,
  isRequesterInput: (entry: SessionMessageEntry) => boolean,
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

  const candidates = entries
    .slice(start)
    .filter(
      (entry): entry is SessionMessageEntry =>
        entry.type === "message" &&
        eligible.has(entry) &&
        (entry.message.role === "user" || entry.message.role === "assistant") &&
        !isExcludedFromModelReplay(entry.message),
    );
  const stoppedInputs = new Set(candidates.map(({ message }) => stoppedPromptKey(message)));
  const turns: SessionEntry[] = [];
  for (const entry of candidates) {
    const message = entry.message;
    if (message.role === "assistant") {
      const key = stoppedPromptKey(message);
      if (key !== undefined) {
        turns.push(entry);
      }
    } else if (message.role === "user") {
      const key =
        stoppedPromptKey(message) ??
        steeredPromptKey(message) ??
        asOptionalRecord(message)?.idempotencyKey;
      if (isRequesterInput(entry) || (typeof key === "string" && stoppedInputs.has(key))) {
        turns.push(entry);
      }
    }
  }
  return turns;
}
