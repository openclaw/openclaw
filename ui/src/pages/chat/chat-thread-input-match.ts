import { activeChatReasoning } from "./chat-reasoning.ts";
import type { BuildChatItemsProps } from "./chat-thread-build.ts";

export function sameEntries<T>(previous?: readonly T[], next?: readonly T[]): boolean {
  return (
    previous === next ||
    (previous !== undefined &&
      next !== undefined &&
      previous.length === next.length &&
      previous.every((entry, index) => entry === next[index]))
  );
}

export function sameFields<T extends object>(
  previous: T | null | undefined,
  next: T | null | undefined,
  fields: readonly (keyof T)[],
): boolean {
  return fields.every((field) => previous?.[field] === next?.[field]);
}

const structuralFields = [
  "sessionKey",
  "runId",
  "soleActiveRunId",
  "compactionStatus",
  "locale",
  "projectAutomations",
  "messages",
  "toolMessages",
  "guardianNotices",
  "liveContextHandoff",
  "liveContinuation",
  "fallbackRunError",
  "streamSegments",
  "streamStartedAt",
  "showReasoning",
  "queue",
  "initialTurnId",
  "canResend",
  "workspaceSyncPendingRunIds",
  "workerSetupPending",
  "showToolCalls",
  "persistCommentary",
  "revealedMessageKeys",
  "runActive",
  "questionPrompts",
  "replyLocalPerson",
  "searchOpen",
  "skillCommands",
] as const;

export function sameChatItemsStructuralInput(
  previous: BuildChatItemsProps,
  next: BuildChatItemsProps,
  ignoreWorkingPhase = false,
  hasContentBeforeProgress = false,
): boolean {
  const previousReasoning = previous.reasoning?.items;
  const nextReasoning = next.reasoning?.items;
  const previousActive = activeChatReasoning(previous.reasoning);
  const nextActive = activeChatReasoning(next.reasoning);
  return (
    sameFields(previous, next, structuralFields) &&
    sameFields(previous.archiveNotice, next.archiveNotice, ["key", "label"]) &&
    sameFields(previous.gatewayStart, next.gatewayStart, [
      "runId",
      "gatewayStartedAt",
      "source",
      "startedAt",
    ]) &&
    previous.reasoning?.runId === next.reasoning?.runId &&
    previousReasoning?.length === nextReasoning?.length &&
    (previousReasoning?.every(
      (item, index) =>
        item === nextReasoning?.[index] ||
        (item === previousActive &&
          nextReasoning?.[index] === nextActive &&
          previousActive?.itemId === nextActive?.itemId &&
          previousActive?.startedAt === nextActive?.startedAt),
    ) ??
      true) &&
    sameEntries(previous.pendingInputs, next.pendingInputs) &&
    (ignoreWorkingPhase || sameFields(previous, next, ["runWorking", "runFinalizing"])) &&
    sameFields(previous.subagentWait, next.subagentWait, ["startedAt", "runId"]) &&
    (previous.subagentWait === undefined) === (next.subagentWait === undefined) &&
    (previous.loading === next.loading ||
      hasContentBeforeProgress ||
      (!next.runWorking && !next.subagentWait)) &&
    sameEntries(previous.replyPeople, next.replyPeople) &&
    previous.searchQuery?.query === next.searchQuery?.query &&
    sameFields(previous.messageRecovery, next.messageRecovery, [
      "messages",
      "revision",
      "displayFacts",
      "canFetchFullMessage",
      "agentId",
    ])
  );
}
