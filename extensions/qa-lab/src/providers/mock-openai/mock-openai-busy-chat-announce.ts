import type { ResponsesInputItem, StreamEvent } from "./mock-openai-contracts.js";
import { hasToolDefinition } from "./mock-openai-directives.js";
import { buildAssistantEvents } from "./mock-openai-events.js";
import { countCurrentToolOutputs } from "./mock-openai-input.js";

const QA_BUSY_CHAT_QUESTION_RE = /Busy chat announce QA question (\S+)/i;
const QA_BUSY_CHAT_REPORT_RE = /Busy chat announce QA report (\S+)/i;
const QA_BUSY_CHAT_TURN_SECONDS = 12;

/**
 * Scripts a chat question whose answer takes a while (one shell wait, then the answer) and an
 * isolated report that answers at once, so the report's announce is ready while the chat's
 * turn is still running.
 */
export function planBusyChatAnnounceTurn(params: {
  prompt: string;
  input: ResponsesInputItem[];
  body: Record<string, unknown>;
  buildToolCall: (name: string, args: Record<string, unknown>) => StreamEvent[];
}): StreamEvent[] | null {
  const report = QA_BUSY_CHAT_REPORT_RE.exec(params.prompt)?.[1];
  if (report) {
    return buildAssistantEvents(`QA-BUSY-CHAT-REPORT-${report}`);
  }
  const question = QA_BUSY_CHAT_QUESTION_RE.exec(params.prompt)?.[1];
  if (!question) {
    return null;
  }
  if (countCurrentToolOutputs(params.input) > 0) {
    return buildAssistantEvents(`QA-BUSY-CHAT-ANSWER-${question}`);
  }
  const command = `sleep ${QA_BUSY_CHAT_TURN_SECONDS}; echo checked`;
  return hasToolDefinition(params.body, "exec_command")
    ? params.buildToolCall("exec_command", { cmd: command })
    : params.buildToolCall("exec", { command });
}
