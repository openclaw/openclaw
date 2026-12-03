import { CHAT_MESSAGE_MAX_CHARS } from "../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { GatewayClient } from "../gateway/client.js";

/** Gateway transcript message shape accepted by ACP replay extraction. */
type GatewayTranscriptMessage = {
  __openclaw?: { id?: string; truncated?: boolean; truncatedField?: "activity" | "details" };
  role?: unknown;
  content?: unknown;
};

export type GatewayChatContentBlock = {
  type?: string;
  text?: string;
  thinking?: string;
};

type ReplayChunk = {
  sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk";
  text: string;
};

export function extractReplayChunks(message: GatewayTranscriptMessage): ReplayChunk[] {
  const role = typeof message.role === "string" ? message.role : "";
  if (role !== "user" && role !== "assistant") {
    return [];
  }
  if (typeof message.content === "string") {
    return message.content.length > 0
      ? [
          {
            sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk",
            text: message.content,
          },
        ]
      : [];
  }
  if (!Array.isArray(message.content)) {
    return [];
  }

  const replayChunks: ReplayChunk[] = [];
  for (const block of message.content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      continue;
    }
    const typedBlock = block as GatewayChatContentBlock;
    if (typedBlock.type === "text" && typeof typedBlock.text === "string" && typedBlock.text) {
      replayChunks.push({
        sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk",
        text: typedBlock.text,
      });
      continue;
    }
    if (
      role === "assistant" &&
      typedBlock.type === "thinking" &&
      typeof typedBlock.thinking === "string" &&
      typedBlock.thinking
    ) {
      replayChunks.push({
        sessionUpdate: "agent_thought_chunk",
        text: typedBlock.thinking,
      });
    }
  }
  return replayChunks;
}

function needsFullText(message: GatewayTranscriptMessage): boolean {
  const meta = message["__openclaw"];
  return meta?.truncated === true && !meta.truncatedField;
}

export async function readSessionReplayChunks(gateway: GatewayClient, sessionKey: string) {
  const pages: ReplayChunk[][] = [];
  let cursor: string | undefined;
  do {
    const page = await gateway.request<{
      messages?: GatewayTranscriptMessage[];
      sessionId?: string;
      olderCursor?: string;
      windowReset?: boolean;
      hasMore?: boolean;
    }>("chat.history", { sessionKey, cursor, maxChars: 500_000 });
    if (page.windowReset) {
      throw new Error("Gateway history changed during replay");
    }
    const chunks: ReplayChunk[] = [];
    for (let message of page.messages ?? []) {
      if (message.role !== "user" && message.role !== "assistant") {
        continue;
      }
      if (needsFullText(message)) {
        const full = await gateway.request<{ ok: boolean; message?: GatewayTranscriptMessage }>(
          "chat.message.get",
          {
            sessionKey,
            sessionId: page.sessionId,
            messageId: message["__openclaw"]?.id,
            maxChars: CHAT_MESSAGE_MAX_CHARS,
          },
        );
        if (!full.ok || !full.message || needsFullText(full.message)) {
          throw new Error("Full Gateway message unavailable for replay");
        }
        message = full.message;
      }
      chunks.push(...extractReplayChunks(message));
    }
    pages.push(chunks);
    if ((cursor && cursor === page.olderCursor) || (page.hasMore && !page.olderCursor)) {
      throw new Error("Gateway history did not return a usable older page");
    }
    cursor = page.olderCursor;
  } while (cursor);
  // Finish the read before emitting: ACP cannot retract a partial or stale replay.
  return pages.reverse().flat();
}
