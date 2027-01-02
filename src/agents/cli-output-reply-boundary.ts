import {
  missingMessageBoundarySeparator,
  preferStreamedClaudeTextOverResult,
} from "./cli-output-records.js";

export function createClaudeReplyBoundary() {
  let pendingMessageSeparator = false;
  let sawToolUseSinceText = false;
  let currentMessageHadToolUse = false;
  let previousMessageHadToolUse = false;
  let currentMessageStart = 0;
  let segmentStart = 0;
  let preserveFrom = 0;
  let textDropped = false;

  const settleText = (assistantText: string, delta: string): string => {
    const boundaryPending = pendingMessageSeparator || sawToolUseSinceText;
    const isToolSplitBoundary = pendingMessageSeparator
      ? previousMessageHadToolUse
      : sawToolUseSinceText;
    const separator =
      boundaryPending && assistantText ? missingMessageBoundarySeparator(assistantText, delta) : "";
    if (boundaryPending && assistantText) {
      currentMessageStart = assistantText.length + separator.length;
      if (!isToolSplitBoundary) {
        preserveFrom = currentMessageStart;
      }
    }
    pendingMessageSeparator = false;
    sawToolUseSinceText = false;
    return separator;
  };

  return {
    settleText,
    dropText(assistantText: string, delta: string, settle: boolean): void {
      textDropped = true;
      if (settle) {
        settleText(assistantText, delta);
      }
    },
    beginMessage(): void {
      pendingMessageSeparator = true;
      previousMessageHadToolUse = currentMessageHadToolUse;
      currentMessageHadToolUse = false;
    },
    markToolUse(): void {
      sawToolUseSinceText = true;
      currentMessageHadToolUse = true;
    },
    markToolUseWithoutMessage(): void {
      sawToolUseSinceText = true;
    },
    messageBoundaryPending(): boolean {
      return pendingMessageSeparator;
    },
    boundaryPending(): boolean {
      return pendingMessageSeparator || sawToolUseSinceText;
    },
    get finalMessageStart(): number {
      return currentMessageStart;
    },
    clearBoundary(): void {
      pendingMessageSeparator = false;
      sawToolUseSinceText = false;
    },
    startFinalMessageSegment(offset: number): void {
      currentMessageStart = offset;
    },
    startFinalMessageSegmentAfterToolUse(offset: number): void {
      if (!sawToolUseSinceText) {
        return;
      }
      currentMessageStart = offset;
      sawToolUseSinceText = false;
    },
    rebase(offset: number): void {
      textDropped = false;
      segmentStart = offset;
      currentMessageStart = offset;
      preserveFrom = offset;
      pendingMessageSeparator = false;
      sawToolUseSinceText = false;
      currentMessageHadToolUse = false;
      previousMessageHadToolUse = false;
    },
    resolveReplyText(params: {
      assistantText: string;
      resultText: string;
      fallbackText: () => string;
    }) {
      const { assistantText, resultText } = params;
      const streamedText = assistantText.slice(segmentStart).trim();
      const postBudget = joinPostBudgetReplyText({
        textDropped,
        assistantText,
        preserveFrom,
        currentMessageStart,
        resultText,
      });
      if (postBudget !== undefined) {
        return { candidate: postBudget.trim(), keepStreamed: true, streamedText, segmentStart };
      }
      const preservedCandidate = assistantText.slice(preserveFrom).trim();
      const keepStreamed = preferStreamedClaudeTextOverResult({
        streamedText: preservedCandidate,
        finalMessageText: assistantText.slice(currentMessageStart).trim(),
        resultText: resultText.trim(),
      });
      const candidate = (
        keepStreamed ? preservedCandidate : resultText || streamedText || params.fallbackText()
      ).trim();
      return { candidate, keepStreamed, streamedText, segmentStart };
    },
  };
}

function joinPostBudgetReplyText(params: {
  textDropped: boolean;
  assistantText: string;
  preserveFrom: number;
  currentMessageStart: number;
  resultText: string;
}): string | undefined {
  if (!params.textDropped || !params.resultText) {
    return undefined;
  }
  const connected = params.assistantText
    .slice(params.preserveFrom, params.currentMessageStart)
    .trim();
  if (!connected || params.resultText.startsWith(connected)) {
    return params.resultText;
  }
  const separator = missingMessageBoundarySeparator(connected, params.resultText);
  return `${connected}${separator}${params.resultText}`;
}
