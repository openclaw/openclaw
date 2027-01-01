import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveCliTranscriptResumeStart } from "../../config/sessions/cli-session-binding.js";
import { readTranscriptRunMetadata } from "../../config/sessions/transcript-message-identity.js";
import type { CliSessionBinding } from "../../config/sessions/types.js";
import {
  normalizeInputProvenance,
  shouldPreserveUserFacingSessionStateForInputProvenance,
} from "../../sessions/input-provenance.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";
import {
  isSchedulerNoticeMessage,
  type TranscriptModelRow,
} from "../../shared/transcript-model-context.js";
import { isOpenClawAutomationResultMessage } from "../../shared/transcript-only-openclaw-assistant.js";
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
  const runId = readTranscriptRunMetadata(message)?.steerTargetRunId;
  return typeof runId === "string" ? buildRunUserTurnIdempotencyKey(runId) : undefined;
}

type CliReplayTurn = { entry: SessionMessageEntry; message: { role: string } };

/**
 * A quoted scheduler notice renders as user context from a mirror row; it stays with the input
 * that follows it and does not count toward a turn limit.
 */
function pairNoticesWithReplies<T extends CliReplayTurn>(turns: T[]) {
  const isNotice = (turn: T) =>
    turn.entry.message.role === "assistant" &&
    turn.message.role === "user" &&
    !isOpenClawAutomationResultMessage(turn.entry.message);
  const noticeFor = new Map<T, T>();
  turns.forEach((turn, index) => {
    const next = turns[index + 1];
    if (next && isNotice(turn)) {
      noticeFor.set(next, turn);
    }
  });
  // A quote is rendered only before a real reply, so a trailing one belongs to the current input,
  // which is supplied separately from these turns.
  const last = turns.at(-1);
  const trailing = last && isNotice(last) ? last : undefined;
  const notices = new Set(noticeFor.values());
  if (trailing) {
    notices.add(trailing);
  }
  return { noticeFor, notices, trailing };
}

/** The latest `limit` turns of an ordinary resume, each with its quoted notice. */
export function limitCliResumeTurns<T extends CliReplayTurn>(turns: T[], limit: number): T[] {
  const { noticeFor, notices, trailing } = pairNoticesWithReplies(turns);
  const kept = new Set<T>(trailing ? [trailing] : []);
  let count = 0;
  for (const turn of turns.toReversed()) {
    if (notices.has(turn)) {
      continue;
    }
    if (count === limit) {
      break;
    }
    count += 1;
    kept.add(turn);
    const notice = noticeFor.get(turn);
    if (notice) {
      kept.add(notice);
    }
  }
  return turns.filter((turn) => kept.has(turn));
}

export function limitCliForkReplayTurns<T extends CliReplayTurn>(
  turns: T[],
  openerId: string | undefined,
  limit: number,
): T[] {
  const { noticeFor, notices, trailing } = pairNoticesWithReplies(turns);
  const opener = turns.find(({ entry }) => entry.id === openerId);
  const openerNotice = opener && noticeFor.get(opener);
  const kept = new Set(
    [opener, openerNotice, trailing].filter((turn): turn is T => turn !== undefined),
  );
  const inputKeys = new Set(
    turns.flatMap(({ entry }) =>
      entry !== opener?.entry && entry.message.role === "user" && !steeredPromptKey(entry.message)
        ? [asOptionalRecord(entry.message)?.idempotencyKey]
        : [],
    ),
  );
  const exchanges = new Map<string | SessionMessageEntry, T[]>();
  for (const turn of turns.toReversed()) {
    if (turn === opener || notices.has(turn)) {
      continue;
    }
    const { message } = turn.entry;
    const steeringKey = steeredPromptKey(message);
    const inputKey =
      message.role === "assistant"
        ? stoppedPromptKey(message)
        : steeringKey && (exchanges.has(steeringKey) || inputKeys.has(steeringKey))
          ? steeringKey
          : asOptionalRecord(message)?.idempotencyKey;
    const key = typeof inputKey === "string" ? inputKey : turn.entry;
    const notice = noticeFor.get(turn);
    const grouped = notice ? [turn, notice] : [turn];
    const exchange = exchanges.get(key);
    if (exchange) {
      exchange.push(...grouped);
    } else {
      exchanges.set(key, grouped);
    }
  }
  const counted = (group: Iterable<T>) => [...group].filter((turn) => !notices.has(turn)).length;
  let keptCount = counted(kept);
  for (const exchange of exchanges.values()) {
    const size = counted(exchange);
    if (keptCount + size <= limit) {
      keptCount += size;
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
  fork: boolean,
  localSessionId: string | undefined,
  lastOrdinaryReply: number | undefined,
  eligible: ReadonlySet<SessionEntry>,
  isRequesterInput: (entry: SessionMessageEntry) => boolean,
  modelRow: (entry: SessionEntry) => TranscriptModelRow | undefined,
  currentTurn?: { entryId?: string },
): SessionEntry[] {
  const windowStart = resolveResetWindowStart(entries);
  const start =
    fork && !binding
      ? windowStart
      : resolveCliTranscriptResumeStart({
          entries,
          binding,
          localSessionId,
          lastOrdinaryReply,
          windowStart,
        });
  if (start === undefined) {
    return [];
  }
  if (!fork) {
    return entries.slice(start);
  }
  const cursorStart =
    binding?.forkNextResume && binding.transcriptCursor
      ? resolveCliTranscriptResumeStart({
          entries,
          binding: { ...binding, forkNextResume: undefined },
          localSessionId,
          windowStart,
        })
      : undefined;

  const stoppedInputs = new Set<string>();
  const answeredInputs = new Set<string>();
  for (const entry of entries.slice(start)) {
    const runId =
      entry.type === "message" && entry.message.role !== "user"
        ? readTranscriptRunMetadata(entry.message)?.runId
        : undefined;
    if (typeof runId === "string") {
      answeredInputs.add(buildRunUserTurnIdempotencyKey(runId));
    }
  }
  const turns: SessionEntry[] =
    cursorStart === undefined
      ? []
      : entries
          .slice(cursorStart, start)
          .filter(
            (entry) =>
              entry.type === "message" &&
              eligible.has(entry) &&
              modelRow(entry) === "replay" &&
              isOpenClawAutomationResultMessage(entry.message),
          );
  const steeredInputs = new Map<string, SessionEntry[]>();
  let followingInputSelected = false;
  let followingReply = false;
  let nextInputStarted =
    currentTurn !== undefined &&
    !entries.some((entry) => entry.id === currentTurn.entryId && eligible.has(entry));
  for (let i = entries.length - 1; i >= start; i--) {
    const entry = entries[i]!;
    if (entry.type !== "message" || !eligible.has(entry)) {
      continue;
    }
    const message = entry.message;
    const row = modelRow(entry);
    if (typeof row === "object") {
      // Quoted scheduler context travels with the selected input it precedes.
      if (followingInputSelected) {
        turns.push(entry);
      }
      followingInputSelected = false;
    } else if (message.role === "assistant") {
      followingReply ||=
        !isOpenClawAutomationResultMessage(message) && !isSchedulerNoticeMessage(message);
      if (row !== "replay") {
        continue;
      }
      followingInputSelected = false;
      const key = stoppedPromptKey(message);
      if (key !== undefined) {
        stoppedInputs.add(key);
      }
      if (key !== undefined || isOpenClawAutomationResultMessage(message)) {
        turns.push(entry);
      }
    } else if (message.role === "user") {
      const steeringKey = steeredPromptKey(message);
      const key = steeringKey ?? asOptionalRecord(message)?.idempotencyKey;
      const answered = followingReply || (typeof key === "string" && answeredInputs.has(key));
      const unanswered = !steeringKey && !answered && nextInputStarted && typeof key === "string";
      followingInputSelected =
        isRequesterInput(entry) ||
        (typeof key === "string" && (stoppedInputs.has(key) || unanswered));
      if (followingInputSelected) {
        turns.push(
          entry,
          ...(unanswered && typeof key === "string" ? (steeredInputs.get(key) ?? []) : []),
        );
      } else if (steeringKey) {
        steeredInputs.set(steeringKey, [...(steeredInputs.get(steeringKey) ?? []), entry]);
      }
      if (!steeringKey) {
        nextInputStarted = answered || followingInputSelected || entry.id === currentTurn?.entryId;
        followingReply = false;
      }
    } else if (message.role === "toolResult") {
      followingInputSelected = false;
      followingReply = true;
    }
  }
  const order = new Map(entries.map((entry, index) => [entry, index]));
  return turns.toSorted((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}
