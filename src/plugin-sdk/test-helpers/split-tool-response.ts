import type { AssistantMessage, Message, TextContent } from "@openclaw/llm-core";
import {
  captureAgent,
  makeAssistantMessage,
  makeCall,
  makeTool,
  reply,
} from "../../../packages/agent-core/src/agent-loop.test-support.js";
import { setInternalToolRepeatPolicy } from "../../../packages/agent-core/src/internal-hooks.js";

export function captureBlockedReply(
  text: string | (string | TextContent)[],
  enforceFinalTag: boolean,
  answer: string,
  followUp?: string | TextContent[],
  mediaUrls?: string[],
) {
  const reads: string[] = [];
  const turns: AssistantMessage["content"][] = [
    Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
    [
      makeCall("read", "blocked"),
      ...(typeof text === "string" ? [text] : text).map((part): TextContent =>
        typeof part === "string" ? { type: "text", text: part } : part,
      ),
    ],
    Array.isArray(followUp)
      ? followUp
      : [
          {
            type: "text",
            text: followUp ?? (enforceFinalTag ? "<final>" + answer + "</final>" : answer),
          },
        ],
  ];
  let index = 0;
  const { agent, requests } = captureAgent([makeTool("read", reads)], {
    streamFn: () => {
      const content = turns[index++];
      if (!content) {
        throw new Error("Unexpected provider request after recovery");
      }
      const message = makeAssistantMessage(content);
      if (index === 2 && mediaUrls) {
        message.openclawDelivery = { mediaUrls };
      }
      return reply(message);
    },
  });
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1, enforceFinalTag });
  return { agent, requests, reads };
}

export async function runSplitToolResponse(
  asyncCall: boolean,
  persist?: (message: Message) => Promise<void>,
) {
  const lead = { type: "text" as const, text: "Checking the counter." };
  const draft = { type: "text" as const, text: "The counter might be closed." };
  const answer = { type: "text" as const, text: "Counter B is open." };
  const call = {
    ...makeCall("lookup", "lookup_1"),
    ...(asyncCall ? { async: true as const } : {}),
  };
  const partial = makeAssistantMessage([lead]);
  const prefix = makeAssistantMessage([lead, call]);
  const first = {
    ...makeAssistantMessage([lead, call, draft]),
    responseId: "first-response",
    endTurn: true,
    usage: { ...partial.usage, output: 8, totalTokens: 8 },
  };
  const { agent, requests } = captureAgent([makeTool("lookup")], {
    streamFn: () =>
      requests.length === 1
        ? reply(first, [
            { type: "start", partial },
            { type: "text_end", contentIndex: 0, content: lead.text, partial },
            { type: "toolcall_end", contentIndex: 1, toolCall: call, partial: prefix },
          ])
        : reply(
            makeAssistantMessage([
              requests.length === 2 ? answer : { type: "text", text: "It is near the entrance." },
            ]),
          ),
  });
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  agent.subscribe(async (event) => {
    if (
      event.type === "message_end" &&
      (event.message.role === "user" ||
        event.message.role === "assistant" ||
        event.message.role === "toolResult")
    ) {
      await persist?.(event.message);
    }
  });
  await agent.prompt("Check the counter.");
  await agent.prompt("Where is it?");
  return requests;
}
