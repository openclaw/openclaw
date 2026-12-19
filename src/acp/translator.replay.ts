import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { GatewayProtocolRequestError } from "../../packages/gateway-client/src/protocol-request.js";
import { CHAT_MESSAGE_MAX_CHARS } from "../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ChatHistoryCursorResult } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { missingMessageBoundarySeparator } from "../agents/cli-output-records.js";
import type { GatewayClient } from "../gateway/client.js";

type GatewayTranscriptMessage = {
  __openclaw?: {
    id?: string;
    kind?: string;
    seq?: number;
    truncated?: boolean;
    truncatedField?: "activity" | "details";
  };
  role?: unknown;
  endTurn?: unknown;
  excludeFromContext?: unknown;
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

/** One transcript message's chunks; ACP clients group chunks by a shared messageId. */
type ReplayMessage = {
  messageId?: string;
  chunks: ReplayChunk[];
  /** Set for commentary/narration rows; separators go between different rows. */
  narrationRow?: GatewayTranscriptMessage;
};

/**
 * Stored entry ID first, then the Gateway's visible-message ordinal. Both are
 * fixed by the stored transcript, not by which page delivered the row.
 */
function storedMessageId(message: GatewayTranscriptMessage): string | undefined {
  const meta = message["__openclaw"];
  if (typeof meta?.id === "string" && meta.id.trim()) {
    return meta.id;
  }
  return typeof meta?.seq === "number" && Number.isFinite(meta.seq) ? `seq:${meta.seq}` : undefined;
}

function extractReplayChunks(message: GatewayTranscriptMessage): ReplayChunk[] {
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

type ReplayPage = {
  messages?: GatewayTranscriptMessage[];
  sessionId?: string;
  deltaCursor?: string;
  totalMessages?: number;
  olderCursor?: string;
  windowReset?: boolean;
  hasMore?: boolean;
  nextOffset?: number;
};

function replayPageContents(page: ReplayPage) {
  const messages = page.messages?.map((message) => {
    const kind = message["__openclaw"]?.kind;
    const marker = message.role === "system" && (kind === "compaction" || kind === "reset");
    return marker || needsFullText(message) ? { ...message, timestamp: undefined } : message;
  });
  return [
    messages,
    page.hasMore ?? false,
    page.nextOffset,
    page.olderCursor,
    page.totalMessages,
    page.windowReset ?? false,
  ];
}

export async function requestChatHistory<T>(
  gateway: GatewayClient,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await gateway.request<T>("chat.history", params, { signal });
  } catch (error) {
    if (
      !(error instanceof GatewayProtocolRequestError) ||
      !error.retryable ||
      error.retryAfterMs === undefined
    ) {
      throw error;
    }
    await delay(error.retryAfterMs, undefined, { signal });
    return await gateway.request<T>("chat.history", params, { signal });
  }
}

export async function readSessionReplayChunks(gateway: GatewayClient, sessionKey: string) {
  const readPage = (window: { cursor?: string; offset?: number } = {}) =>
    requestChatHistory<ReplayPage>(gateway, { sessionKey, maxChars: 500_000, ...window });
  const first = await readPage();
  let useOffsets = !first.olderCursor;
  const rechecks: (() => Promise<boolean>)[] = [];
  const readForReplay = async <T>(read: () => Promise<T>, contents: (value: T) => unknown) => {
    const result = await read();
    if (useOffsets && first.hasMore && !first.deltaCursor) {
      const digest = sha256StableValue(contents(result)).digest;
      rechecks.push(async () => sha256StableValue(contents(await read())).digest === digest);
    }
    return result;
  };
  const pages: ReplayMessage[][] = [];
  let page = first;
  let offset = 0;
  let cursor: string | undefined;
  let readFullMessage = false;
  for (;;) {
    if (page.windowReset) {
      throw new Error("Gateway history changed during replay");
    }
    if (!useOffsets && page.hasMore && !page.olderCursor && (first.nextOffset ?? 0) > 0) {
      useOffsets = true;
      pages.length = 0;
      page = first;
    }
    const rows = (page.messages ?? []).filter((m) => m.role === "user" || m.role === "assistant");
    const references = new Set(rows.filter(needsFullText).map((m) => m["__openclaw"]?.id));
    const emitted = new Set<string>();
    const messages: ReplayMessage[] = [];
    for (let message of rows) {
      // A full read may omit list metadata, so identify the row as listed.
      const messageId = storedMessageId(message);
      const id = message["__openclaw"]?.id;
      if (id && references.has(id)) {
        if (emitted.has(id)) {
          continue;
        }
        const params = {
          sessionKey,
          sessionId: page.sessionId,
          messageId: id,
          maxChars: CHAT_MESSAGE_MAX_CHARS,
        };
        const full = await readForReplay(
          () =>
            gateway.request<{ ok: boolean; message?: GatewayTranscriptMessage }>(
              "chat.message.get",
              params,
            ),
          (result) => [result.ok, result.message],
        );
        if (!full.ok || !full.message || needsFullText(full.message)) {
          throw new Error("Full Gateway message unavailable for replay");
        }
        message = full.message;
        emitted.add(id);
        readFullMessage = true;
      }
      const chunks = extractReplayChunks(message);
      if (chunks.length > 0) {
        messages.push({
          messageId,
          chunks,
          ...(message.endTurn === false && message.excludeFromContext === true
            ? { narrationRow: message }
            : {}),
        });
      }
    }
    pages.push(messages);
    const nextOffset = page.nextOffset;
    if (!useOffsets && page.olderCursor && page.olderCursor !== cursor) {
      cursor = page.olderCursor;
      page = await readPage({ cursor });
    } else if (page.hasMore && nextOffset !== undefined && nextOffset > offset) {
      useOffsets = true;
      offset = nextOffset;
      page = await readForReplay(() => readPage({ offset: nextOffset }), replayPageContents);
    } else if (page.hasMore || page.olderCursor) {
      throw new Error("Gateway history did not advance during replay");
    } else {
      break;
    }
  }
  if (pages.length > 1 || readFullMessage) {
    if (first.deltaCursor) {
      const check = await requestChatHistory<ChatHistoryCursorResult>(gateway, {
        sessionKey,
        cursor: first.deltaCursor,
      });
      if (check.kind !== "delta" || (offset > 0 && check.deltaCursor !== first.deltaCursor)) {
        throw new Error("Gateway history could not confirm the replay window");
      }
    } else {
      const tail = await readPage();
      if (
        tail.olderCursor !== first.olderCursor ||
        tail.totalMessages !== first.totalMessages ||
        (useOffsets && !isDeepStrictEqual(replayPageContents(first), replayPageContents(tail)))
      ) {
        throw new Error("Gateway history could not confirm the replay window");
      }
      for (const matches of rechecks) {
        if (!(await matches())) {
          throw new Error("Gateway history could not confirm the replay window");
        }
      }
    }
  }
  // Rows without stored identity are numbered in the complete oldest-first replay,
  // so the same transcript yields the same IDs however it was paged.
  const replay = pages
    .toReversed()
    .flat()
    .flatMap(({ messageId, chunks, narrationRow }, index) =>
      chunks.map((chunk) => ({
        chunk: { ...chunk, messageId: messageId ?? `replay:${index + 1}` },
        narrationRow,
      })),
    );
  // Narration rows are separate assistant messages; keep their text from running together.
  let previous: (typeof replay)[number] | undefined;
  for (const entry of replay) {
    if (entry.chunk.sessionUpdate === "agent_thought_chunk") {
      continue;
    }
    if (
      previous?.chunk.sessionUpdate === "agent_message_chunk" &&
      entry.chunk.sessionUpdate === "agent_message_chunk" &&
      previous.narrationRow !== entry.narrationRow
    ) {
      entry.chunk.text =
        missingMessageBoundarySeparator(previous.chunk.text, entry.chunk.text) + entry.chunk.text;
    }
    previous = entry;
  }
  return replay.map(({ chunk }) => chunk);
}
