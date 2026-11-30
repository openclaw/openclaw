import {
  type MockOpenAiRequestKind,
  type ResponsesInputItem,
  QA_TELEGRAM_CURRENT_SESSION_STATUS_PROMPT_RE,
  QA_TELEGRAM_PREPARED_DELIVERY_RE,
  QA_TOOL_PROGRESS_PROMPT_RE,
} from "./mock-openai-contracts.js";
import { extractSlackProgressCommentaryDirectives } from "./mock-openai-directives.js";
import {
  extractAllRequestTexts,
  extractLastMatchingUserTurn,
  extractLastUserText,
  hasToolOutput,
  splitMockConversationContext,
} from "./mock-openai-input.js";

function isCompletedChannelFixtureCheck(input: ResponsesInputItem[]) {
  const latestUser = extractLastMatchingUserTurn(input);
  if (
    latestUser?.text !==
    "Continue unfinished work from the current results. If nothing can advance, don’t repeat the status."
  ) {
    return false;
  }
  // These fixtures have no remaining work; a visible reply would replace their final or repeat a tool.
  const checkedTurn = input.slice(0, latestUser.index);
  const last = checkedTurn.at(-1);
  if (last?.role !== "assistant" || last.phase === "commentary" || !hasToolOutput(checkedTurn)) {
    return false;
  }
  const prompt = splitMockConversationContext(extractLastUserText(checkedTurn)).current;
  return (
    QA_TELEGRAM_CURRENT_SESSION_STATUS_PROMPT_RE.test(prompt) ||
    QA_TELEGRAM_PREPARED_DELIVERY_RE.test(prompt) ||
    QA_TOOL_PROGRESS_PROMPT_RE.test(prompt) ||
    Boolean(extractSlackProgressCommentaryDirectives(prompt))
  );
}

export function classifyMockOpenAiRequest(
  input: ResponsesInputItem[],
  body: Record<string, unknown>,
): MockOpenAiRequestKind {
  const instructionText = extractAllRequestTexts(
    input.filter((item) => item.role === "developer" || item.role === "system"),
    body,
  );
  if (instructionText.startsWith("Write an Activity recap for someone scanning their tasks:")) {
    return "activity-summary";
  }
  if (
    /context summarization assistant[\s\S]*structured summary[\s\S]*do not continue/i.test(
      instructionText,
    )
  ) {
    return "compaction-summary";
  }
  if (isCompletedChannelFixtureCheck(input)) {
    return "fixture-completion-check";
  }
  return hasToolOutput(input) ? "tool-continuation" : "agent-initial";
}
