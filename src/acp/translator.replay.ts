import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { GatewayProtocolRequestError } from "../../packages/gateway-client/src/protocol-request.js";
import { CHAT_MESSAGE_MAX_CHARS } from "../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ChatHistoryCursorResult } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { missingMessageBoundarySeparator } from "../agents/cli-output-records.js";
import { cliAssistantItemId } from "../agents/cli-runner/assistant-identity.js";
import type { GatewayClient } from "../gateway/client.js";

type GatewayTranscriptMessage = {
  __openclaw?: {
    id?: string;
    runId?: string;
    idempotencyKey?: string;
    seq?: number;
    kind?: string;
    truncated?: boolean;
    truncatedField?: "activity" | "details";
  };
  openclawStreamFallback?: { source?: string; itemId?: string };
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
  messageId: string;
  fallbackKey?: string;
};

function extractReplayChunks(message: GatewayTranscriptMessage, messageId: string): ReplayChunk[] {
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
            messageId,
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
        messageId,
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
        messageId,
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

export async function requestReplayPage(
  gateway: GatewayClient,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ReplayPage> {
  const page = await requestChatHistory<ReplayPage>(gateway, params, signal);
  if (!Array.isArray(page.messages)) {
    return page;
  }
  const messages = page.messages.map((message) => {
    const runId = message["__openclaw"]?.runId;
    const fallback = message.openclawStreamFallback;
    const itemId =
      fallback?.source === "segment"
        ? fallback.itemId
        : !fallback && needsFullText(message)
          ? message["__openclaw"]?.idempotencyKey
          : undefined;
    if (message.role !== "assistant" || !runId || typeof itemId !== "string") {
      return message;
    }
    const prefix = `${cliAssistantItemId(runId)}:narration:`;
    if (!itemId.startsWith(prefix) || !/^-?\d+$/u.test(itemId.slice(prefix.length))) {
      return message;
    }
    const { openclawStreamFallback: _segment, ...row } = message;
    return { ...row, endTurn: false, excludeFromContext: true };
  });
  return { ...page, messages };
}

export async function readSessionReplayChunks(gateway: GatewayClient, sessionKey: string) {
  const readPage = (window: { cursor?: string; offset?: number } = {}) =>
    requestReplayPage(gateway, { sessionKey, maxChars: 500_000, ...window });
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
  const pages: ReplayChunk[][] = [];
  let syntheticMessageCount = 0;
  let narrationRows: Map<ReplayChunk, GatewayTranscriptMessage> | undefined;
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
      narrationRows = undefined;
      page = first;
    }
    const rows = (page.messages ?? []).filter((m) => m.role === "user" || m.role === "assistant");
    const references = new Set(rows.filter(needsFullText).map((m) => m["__openclaw"]?.id));
    const emitted = new Set<string>();
    const chunks: ReplayChunk[] = [];
    for (let message of rows) {
      const id = message["__openclaw"]?.id;
      const seq = message["__openclaw"]?.seq;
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
        message =
          message.endTurn === false &&
          message.excludeFromContext === true &&
          full.message.role === "assistant"
            ? { ...full.message, endTurn: false, excludeFromContext: true }
            : full.message;
        emitted.add(id);
        readFullMessage = true;
      }
      const transcriptId = message["__openclaw"]?.id ?? id;
      const transcriptSeq = message["__openclaw"]?.seq ?? seq;
      const parts = extractReplayChunks(
        message,
        transcriptId && transcriptId.length > 0 ? transcriptId : "",
      );
      if (parts.length > 0 && !parts[0]?.messageId) {
        const fallbackKey =
          typeof transcriptSeq === "number" && Number.isInteger(transcriptSeq)
            ? `seq:${transcriptSeq}`
            : `pending:${++syntheticMessageCount}`;
        for (const part of parts) {
          part.fallbackKey = fallbackKey;
        }
      }
      if (message.endTurn === false && message.excludeFromContext === true) {
        narrationRows ??= new Map();
        for (const part of parts) {
          narrationRows.set(part, message);
        }
      }
      chunks.push(...parts);
    }
    pages.push(chunks);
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
  const replay = pages.toReversed().flat();
  const takenIds = new Set(replay.map((chunk) => chunk.messageId).filter(Boolean));
  const fallbackIds = new Map<string, string>();
  let positionalCount = 0;
  for (const chunk of replay) {
    if (!chunk.fallbackKey) {
      continue;
    }
    let fallbackId = fallbackIds.get(chunk.fallbackKey);
    if (!fallbackId) {
      if (chunk.fallbackKey.startsWith("seq:")) {
        fallbackId = `openclaw-replay-seq-${chunk.fallbackKey.slice(4)}`;
        while (takenIds.has(fallbackId)) {
          fallbackId = `${fallbackId}-2`;
        }
      } else {
        do {
          fallbackId = `openclaw-replay-${++positionalCount}`;
        } while (takenIds.has(fallbackId));
      }
      takenIds.add(fallbackId);
      fallbackIds.set(chunk.fallbackKey, fallbackId);
    }
    chunk.messageId = fallbackId;
    delete chunk.fallbackKey;
  }
  if (!narrationRows) {
    return replay;
  }
  let previous: ReplayChunk | undefined;
  for (const chunk of replay) {
    if (chunk.sessionUpdate === "agent_thought_chunk") {
      continue;
    }
    if (
      previous?.sessionUpdate === "agent_message_chunk" &&
      chunk.sessionUpdate === "agent_message_chunk" &&
      narrationRows.get(previous) !== narrationRows.get(chunk)
    ) {
      chunk.text = missingMessageBoundarySeparator(previous.text, chunk.text) + chunk.text;
    }
    previous = chunk;
  }
  return replay;
}
