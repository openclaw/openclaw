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
    previous.sessionKey === next.sessionKey &&
    previous.archiveNotice?.key === next.archiveNotice?.key &&
    previous.archiveNotice?.label === next.archiveNotice?.label &&
    previous.runId === next.runId &&
    previous.soleActiveRunId === next.soleActiveRunId &&
    previous.gatewayStart?.runId === next.gatewayStart?.runId &&
    previous.gatewayStart?.gatewayStartedAt === next.gatewayStart?.gatewayStartedAt &&
    previous.gatewayStart?.source === next.gatewayStart?.source &&
    previous.gatewayStart?.startedAt === next.gatewayStart?.startedAt &&
    previous.compactionStatus === next.compactionStatus &&
    previous.locale === next.locale &&
    previous.projectAutomations === next.projectAutomations &&
    previous.messages === next.messages &&
    previous.toolMessages === next.toolMessages &&
    previous.guardianNotices === next.guardianNotices &&
    previous.liveContextHandoff === next.liveContextHandoff &&
    previous.liveContinuation === next.liveContinuation &&
    previous.fallbackRunError === next.fallbackRunError &&
    previous.streamSegments === next.streamSegments &&
    previous.streamStartedAt === next.streamStartedAt &&
    previous.reasoning?.runId === next.reasoning?.runId &&
    previous.showReasoning === next.showReasoning &&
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
    previous.queue === next.queue &&
    previous.initialTurnId === next.initialTurnId &&
    sameEntries(previous.pendingInputs, next.pendingInputs) &&
    previous.canResend === next.canResend &&
    previous.workspaceSyncPendingRunIds === next.workspaceSyncPendingRunIds &&
    previous.workerSetupPending === next.workerSetupPending &&
    previous.showToolCalls === next.showToolCalls &&
    previous.persistCommentary === next.persistCommentary &&
    previous.revealedMessageKeys === next.revealedMessageKeys &&
    (ignoreWorkingPhase ||
      (previous.runWorking === next.runWorking && previous.runFinalizing === next.runFinalizing)) &&
    previous.runActive === next.runActive &&
    previous.subagentWait?.startedAt === next.subagentWait?.startedAt &&
    previous.subagentWait?.runId === next.subagentWait?.runId &&
    (previous.subagentWait === undefined) === (next.subagentWait === undefined) &&
    previous.questionPrompts === next.questionPrompts &&
    (previous.loading === next.loading ||
      hasContentBeforeProgress ||
      (!next.runWorking && !next.subagentWait)) &&
    sameEntries(previous.replyPeople, next.replyPeople) &&
    previous.replyLocalPerson === next.replyLocalPerson &&
    previous.searchOpen === next.searchOpen &&
    previous.searchQuery?.query === next.searchQuery?.query &&
    previous.skillCommands === next.skillCommands &&
    previous.messageRecovery?.messages === next.messageRecovery?.messages &&
    previous.messageRecovery?.revision === next.messageRecovery?.revision &&
    previous.messageRecovery?.displayFacts === next.messageRecovery?.displayFacts &&
    previous.messageRecovery?.canFetchFullMessage === next.messageRecovery?.canFetchFullMessage &&
    previous.messageRecovery?.agentId === next.messageRecovery?.agentId
  );
}
