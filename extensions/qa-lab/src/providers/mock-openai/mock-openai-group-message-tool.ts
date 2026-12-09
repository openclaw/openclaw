import {
  QA_GROUP_BATCHED_SEND_PROMPT_RE,
  QA_GROUP_PROGRESS_THEN_EMPTY_PROMPT_RE,
  QA_GROUP_VISIBLE_REPLY_TOOL_PROMPT_RE,
  type StreamEvent,
} from "./mock-openai-contracts.js";
import {
  extractExactMarkerDirective,
  extractExactReplyDirective,
  hasDeclaredTool,
} from "./mock-openai-directives.js";
import { buildAssistantEvents } from "./mock-openai-events.js";
import { extractLatestScenarioFamilyPrompt } from "./mock-openai-input.js";
import { MockResponseStream } from "./mock-openai-stream.js";
import { buildMockFunctionCall, buildToolCallEventsWithArgs } from "./mock-openai-tooling.js";

/**
 * Scripts group turns that reply through the message tool: a plain visible reply, a
 * progress send followed by an empty stop, and a progress send batched with a read.
 */
export function planGroupMessageToolTurn(params: {
  userTexts: string[];
  body: Record<string, unknown>;
  marker: string | null;
  hasCompletedToolOutput: boolean;
  isSettledToolContinuation: boolean;
}): StreamEvent[] | null {
  const canSend = !params.hasCompletedToolOutput && hasDeclaredTool(params.body, "message");
  if (extractLatestScenarioFamilyPrompt(params.userTexts, QA_GROUP_VISIBLE_REPLY_TOOL_PROMPT_RE)) {
    const marker = params.marker ?? "QA-GROUP-TOOL-OK";
    return canSend
      ? buildToolCallEventsWithArgs("message", { action: "send", message: marker })
      : buildAssistantEvents("");
  }
  if (extractLatestScenarioFamilyPrompt(params.userTexts, QA_GROUP_BATCHED_SEND_PROMPT_RE)) {
    const marker = params.marker ?? "QA-GROUP-BATCHED-OK";
    if (params.hasCompletedToolOutput) {
      return buildToolCallEventsWithArgs("message", { action: "send", message: marker });
    }
    if (!canSend || !hasDeclaredTool(params.body, "read")) {
      return buildAssistantEvents("");
    }
    // One assistant message: a progress send without `final` plus the read the reply needs.
    const send = buildMockFunctionCall("message", {
      action: "send",
      message: "Checking the evidence file now. QA-GROUP-BATCHED-PROGRESS",
    });
    const stream = new MockResponseStream(send.responseId);
    stream.tool(send.item);
    stream.tool(buildMockFunctionCall("read", { path: "QA_GROUP_BATCHED_EVIDENCE.txt" }).item);
    return stream.complete(32);
  }
  const progressPrompt = extractLatestScenarioFamilyPrompt(
    params.userTexts,
    QA_GROUP_PROGRESS_THEN_EMPTY_PROMPT_RE,
  );
  if (!progressPrompt) {
    return null;
  }
  if (params.isSettledToolContinuation) {
    return buildAssistantEvents(
      extractExactReplyDirective(progressPrompt) ??
        extractExactMarkerDirective(progressPrompt) ??
        "Sent one progress message.",
    );
  }
  return canSend
    ? buildToolCallEventsWithArgs("message", {
        action: "send",
        message: "Checking. QA-GROUP-PROGRESS-OK",
        final: false,
      })
    : buildAssistantEvents("");
}
