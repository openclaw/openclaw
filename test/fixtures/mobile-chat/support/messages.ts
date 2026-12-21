import { isRecord } from "../../../../packages/normalization-core/src/record-coerce.ts";
import { stripInboundMetadata } from "../../../../src/auto-reply/reply/strip-inbound-meta.ts";

export const chatModel = "mobile-chat";
export type Message = { id: string; prompt: string; reply: string };

export function conversation() {
  const runId = process.env.OC_RUN_ID;
  if (!runId || !/^[a-f0-9]{8}$/.test(runId)) {
    throw new Error("Use the mobile chat launcher");
  }

  function message(turn: number, text: string): Message {
    const id = `${runId}-${turn}`;
    const reply = `${id}-${text}`;
    return { id, prompt: `Reply exactly ${reply}.`, reply };
  }

  return {
    firstMessage: message(1, "Hello"),
    secondMessage: message(2, "Ready"),
    followUpMessage: message(3, "Reconnected"),
  };
}

export async function submittedMessages(baseUrl = process.env.OC_MOCK_URL) {
  const response = await fetch(`${baseUrl}/debug/requests`);
  const requests: unknown = await response.json();
  const prompts: string[] = [];
  let malformed = 0;
  for (const request of Array.isArray(requests) ? requests : []) {
    if (!isRecord(request) || typeof request.model !== "string") {
      malformed += 1;
    } else if (request.model === chatModel) {
      if (typeof request.prompt === "string") {
        prompts.push(stripInboundMetadata(request.prompt).trim());
      } else {
        malformed += 1;
      }
    }
  }
  return { readable: response.ok && Array.isArray(requests), malformed, prompts };
}
