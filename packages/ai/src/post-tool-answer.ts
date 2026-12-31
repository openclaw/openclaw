import type { AssistantMessage, TextContent } from "@openclaw/llm-core/types";
import { joinSelectedReplyBlocks } from "../../markdown-core/src/reply-blocks.js";
import { resolveReplyDisposition } from "../../markdown-core/src/reply-disposition.js";
import { readAnthropicProgressUpdateSignature } from "./providers/anthropic-progress-update.js";
import { parseOpenAIResponsesTextSignature } from "./utils/text-signature.js";

export function isUnphasedText(block: AssistantMessage["content"][number] | undefined): boolean {
  return block?.type === "text" && !parseOpenAIResponsesTextSignature(block.textSignature)?.phase;
}

export function hasUnphasedAnswerBesideCommentary(message: AssistantMessage): boolean {
  if (message.stopReason !== "stop" || message.endTurn === false) {
    return false;
  }
  let commentary = false;
  let answer = false;
  for (const block of message.content) {
    if (block.type === "toolCall") {
      return false;
    }
    if (block.type !== "text") {
      continue;
    }
    const phase = parseOpenAIResponsesTextSignature(block.textSignature)?.phase;
    if (phase === "final_answer") {
      return false;
    }
    if (phase === "commentary" || readAnthropicProgressUpdateSignature(block.textSignature)) {
      commentary = true;
    } else if (block.text.trim()) {
      answer = true;
    }
  }
  return commentary && answer;
}

export function splitReplyDisplayContent(
  content: AssistantMessage["content"],
  phase: "commentary" | "final_answer",
) {
  return content.map((block) => {
    if (block.type !== "text") {
      return block;
    }
    const narration = readAnthropicProgressUpdateSignature(block.textSignature);
    const signature = narration
      ? undefined
      : parseOpenAIResponsesTextSignature(block.textSignature);
    if (signature?.phase === "commentary") {
      return block;
    }
    return {
      type: "text" as const,
      text: block.text,
      textSignature: JSON.stringify({
        v: 1,
        id: signature?.id,
        phase: narration ? "commentary" : phase,
      }),
    };
  });
}

export function resolvePostToolReply(
  message: Pick<AssistantMessage, "content" | "stopReason" | "endTurn" | "openclawDelivery">,
  enforceFinalTag = false,
):
  | {
      kind?: "final_answer" | "unphased" | "silent" | "media";
      displayContent?: AssistantMessage["content"];
    }
  | undefined {
  if (
    message.endTurn === false ||
    (message.stopReason !== "stop" && message.stopReason !== "toolUse")
  ) {
    return undefined;
  }
  const commentary = "phase" in message && message.phase === "commentary";
  const lastCall = message.content.findLastIndex((block) => block.type === "toolCall");
  const content = message.content.slice(lastCall + 1);
  const answer: TextContent[] = [];
  const display: AssistantMessage["content"] | undefined = enforceFinalTag ? [] : undefined;
  let answerPosition = 0;
  let marked = false;
  for (const block of content) {
    if (block.type !== "text" || readAnthropicProgressUpdateSignature(block.textSignature)) {
      display?.push(block);
      continue;
    }
    const phase = parseOpenAIResponsesTextSignature(block.textSignature)?.phase;
    if (phase === "commentary") {
      display?.push(block);
      continue;
    }
    if ((marked || commentary) && !phase) {
      continue;
    }
    if (phase === "final_answer" && !marked) {
      answer.length = 0;
      marked = true;
    }
    if (!answer.length && display) {
      answerPosition = display.length;
    }
    answer.push(block);
  }
  const source = joinSelectedReplyBlocks(
    content,
    answer,
    (block) => block.text,
    (block) => parseOpenAIResponsesTextSignature(block.textSignature)?.id,
    enforceFinalTag,
  );
  const reply = resolveReplyDisposition(source, enforceFinalTag);
  if (reply.disposition === "visible") {
    const kind = marked ? "final_answer" : "unphased";
    if (display && reply.text !== source) {
      display.splice(answerPosition, 0, {
        type: "text",
        text: reply.text,
        textSignature: answer[0]?.textSignature,
      });
      const narration = display.some(
        (block) =>
          block.type === "text" && readAnthropicProgressUpdateSignature(block.textSignature),
      );
      return {
        kind,
        displayContent: narration ? splitReplyDisplayContent(display, "final_answer") : display,
      };
    }
    return { kind };
  }
  if (message.openclawDelivery?.mediaUrls?.some((url) => url.trim())) {
    return { kind: "media", displayContent: display };
  }
  if (reply.disposition === "silent") {
    return { kind: "silent" };
  }
  return display ? { displayContent: display } : undefined;
}

export function hasFinalAnswerAfterToolCalls(
  message: Pick<AssistantMessage, "content" | "stopReason" | "endTurn" | "openclawDelivery">,
  enforceFinalTag = false,
): boolean {
  return resolvePostToolReply(message, enforceFinalTag)?.kind !== undefined;
}
