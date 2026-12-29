import type { ResponsesInputItem, StreamEvent } from "./mock-openai-contracts.js";
import { hasToolDefinition } from "./mock-openai-directives.js";
import { buildAssistantEvents } from "./mock-openai-events.js";
import { countCurrentToolOutputs, extractToolOutput } from "./mock-openai-input.js";

const QA_BUSY_CHAT_QUESTION_RE = /Busy chat announce QA question (\S+)/i;
const QA_BUSY_CHAT_REPORT_RE = /Busy chat announce QA report (\S+)/i;
const QA_BUSY_CHAT_TURN_SECONDS = 12;

export function planBusyChatAnnounceTurn(params: {
  prompt: string;
  input: ResponsesInputItem[];
  body: Record<string, unknown>;
  buildToolCall: (name: string, args: Record<string, unknown>) => StreamEvent[];
}): StreamEvent[] | null {
  const force = /Busy chat announce QA force (\S+) (\S+)/i.exec(params.prompt);
  if (force) {
    if (!countCurrentToolOutputs(params.input)) {
      return params.buildToolCall("automations", {
        action: "run",
        jobId: force[1],
        runMode: "force",
      });
    }
    return buildAssistantEvents(
      /"enqueued"\s*:\s*true/.test(extractToolOutput(params.input))
        ? `QA-BUSY-CHAT-ANSWER-${force[2]}`
        : "QA-FORCE-FAILED",
    );
  }
  const report = QA_BUSY_CHAT_REPORT_RE.exec(params.prompt)?.[1];
  if (report) {
    return buildAssistantEvents(`QA-BUSY-CHAT-REPORT-${report}`);
  }
  const question = QA_BUSY_CHAT_QUESTION_RE.exec(params.prompt)?.[1];
  if (!question) {
    return null;
  }
  // The cadence case needs an answer that outlasts the job's next run.
  if (countCurrentToolOutputs(params.input) >= (question.startsWith("cadence") ? 3 : 1)) {
    return buildAssistantEvents(`QA-BUSY-CHAT-ANSWER-${question}`);
  }
  const command = `sleep ${QA_BUSY_CHAT_TURN_SECONDS}; echo checked`;
  return hasToolDefinition(params.body, "exec_command")
    ? params.buildToolCall("exec_command", { cmd: command })
    : params.buildToolCall("exec", { command });
}
