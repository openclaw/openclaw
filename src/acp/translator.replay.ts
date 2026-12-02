import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { GatewayClient } from "../gateway/client.js";
import type { AcpEventLedgerReplay } from "./event-ledger.types.js";

/** Gateway transcript message shape accepted by ACP replay extraction. */
type GatewayTranscriptMessage = {
  __openclaw?: { id?: string; kind?: string };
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

type GatewayReplayHistory = {
  key?: string;
  messages: GatewayTranscriptMessage[];
  start?: string;
  through?: string;
};

type HistoryPage = {
  messages: GatewayTranscriptMessage[];
  sessionInfo?: { key?: string };
  historyStart?: string;
  olderCursor?: string;
  hasMore?: boolean;
  nextOffset?: number;
  windowReset?: boolean;
};

export async function readGatewayReplayHistory(
  gateway: GatewayClient,
  sessionKey: string,
  tailOnly = false,
): Promise<GatewayReplayHistory | undefined> {
  const request = (page: { cursor?: string; offset?: number }) =>
    gateway
      .request<HistoryPage>("chat.history", {
        sessionKey,
        limit: tailOnly ? 1 : 1000,
        maxChars: tailOnly ? 1 : 500_000,
        ...page,
      })
      .catch(() => undefined);
  // A stale page cursor asks us to reopen the window, not to reset the ledger.
  for (let attempt = 0; attempt < 2; attempt++) {
    let page = await request({});
    const key = page?.sessionInfo?.key;
    const pages: GatewayTranscriptMessage[][] = [];
    let newest: GatewayTranscriptMessage | undefined;
    let offset = 0;
    while (page && !page.windowReset && Array.isArray(page.messages)) {
      const messages = page.messages;
      newest ??= messages.at(-1);
      const reset = messages.findLastIndex(
        (message) => message.role === "system" && message["__openclaw"]?.kind === "reset",
      );
      pages.push(reset < 0 ? messages : messages.slice(reset + 1));
      const more = page.olderCursor || page.hasMore;
      if ((tailOnly && newest) || reset >= 0 || !more) {
        const start =
          reset >= 0 ? messages[reset]?.["__openclaw"]?.id : !more ? page.historyStart : undefined;
        const through = newest ? newest["__openclaw"]?.id : start;
        return {
          key,
          ...(key ? { start, through } : {}),
          messages: pages.length === 1 ? (pages[0] ?? []) : pages.toReversed().flat(),
        };
      }
      if (offset >= 1_000_000) {
        return undefined;
      }
      const next = page.olderCursor ? { cursor: page.olderCursor } : { offset: page.nextOffset };
      if (!next.cursor && !(next.offset !== undefined && next.offset > offset)) {
        break;
      }
      offset = Math.max(offset + 1, page.nextOffset ?? offset + messages.length);
      page = await request(next);
    }
  }
  return undefined;
}

/** The Gateway orders visible turns; only a recorded chunk of the same run and kind replaces one. */
export function* mergeSessionUpdates(
  { messages, start }: GatewayReplayHistory,
  replay: AcpEventLedgerReplay,
): Generator<SessionUpdate> {
  const { events, checkpoints = [] } = replay;
  type Run = {
    user?: number;
    assistant?: number;
    prompt?: boolean;
    agent_message_chunk: string;
    agent_thought_chunk: string;
  };
  const runs = new Map<string, Run>();
  const rowRuns = new Map<number, Run>();
  const positions = new Map<string, number>();
  if (events.length) {
    // The Gateway names the position before a chat's first message; recreating its key
    // names a different one. A reset row anchors controls written before the next message.
    if (start !== undefined) {
      positions.set(start, 0);
    }
    const recorded = new Set(events.map((event) => event.runId));
    for (const [index, message] of messages.entries()) {
      const messageId = message["__openclaw"]?.id;
      if (messageId) {
        positions.set(messageId, index + 1);
      }
      const id = readSessionMessageIdentity(message);
      if (id?.role !== "user" && id?.role !== "assistant") {
        continue;
      }
      const runId = id.role === "user" ? id.sendId : id.runId;
      if (!runId || !recorded.has(runId)) {
        continue;
      }
      let run = runs.get(runId);
      if (!run) {
        run = { agent_message_chunk: "", agent_thought_chunk: "" };
        runs.set(runId, run);
      }
      run[id.role] ??= index;
      rowRuns.set(index, run);
    }
  }
  const insertions = new Map<number, SessionUpdate[]>();
  let position = 0;
  let checkpointPosition: number | undefined;
  const remaining = checkpoints.values();
  let checkpoint = remaining.next().value;
  for (const event of events) {
    // A checkpoint places only subsequent events. Before a verified boundary,
    // retain only updates tied to a run in the current Gateway window.
    while (checkpoint && checkpoint.seq < event.seq) {
      // An unnamed empty view cannot show which chat it saw.
      checkpointPosition =
        checkpoint.gatewayHistoryThrough === null
          ? undefined
          : positions.get(checkpoint.gatewayHistoryThrough);
      checkpoint = remaining.next().value;
    }
    const run = event.runId ? runs.get(event.runId) : undefined;
    if (!run) {
      if (checkpointPosition === undefined) {
        continue;
      }
      position = Math.max(position, checkpointPosition);
    }
    const kind = event.update.sessionUpdate;
    if (run) {
      const anchor =
        kind === "user_message_chunk"
          ? (run.user ?? run.assistant)
          : (run.assistant ?? (run.user === undefined ? undefined : run.user + 1));
      const afterReply =
        run.assistant !== undefined && (kind === "session_info_update" || kind === "usage_update");
      position = Math.max(position, (anchor ?? 0) + (afterReply ? 1 : 0));
      if (kind === "user_message_chunk") {
        run.prompt = true;
      }
      if (
        (kind === "agent_message_chunk" || kind === "agent_thought_chunk") &&
        event.update.content.type === "text"
      ) {
        run[kind] += event.update.content.text;
      }
    }
    const bucket = insertions.get(position);
    if (bucket) {
      bucket.push(event.update);
    } else {
      insertions.set(position, [event.update]);
    }
  }
  for (const [i, message] of messages.entries()) {
    yield* insertions.get(i) ?? [];
    const run = rowRuns.get(i);
    for (const { sessionUpdate, text } of extractReplayChunks(message)) {
      let remainder = text;
      if (run && sessionUpdate === "user_message_chunk" && run.prompt) {
        continue;
      }
      if (run && sessionUpdate !== "user_message_chunk" && run[sessionUpdate]) {
        // Identity selected the run. Compare only its same-kind stream bytes:
        // a detach can leave a prefix, or a notice with no committed answer.
        const sent = run[sessionUpdate];
        if (sent.startsWith(text)) {
          run[sessionUpdate] = sent.slice(text.length);
          continue;
        }
        if (sent.endsWith(text)) {
          run[sessionUpdate] = "";
          continue;
        }
        if (text.startsWith(sent)) {
          remainder = text.slice(sent.length);
          run[sessionUpdate] = "";
        }
      }
      yield { sessionUpdate, content: { type: "text", text: remainder } };
    }
  }
  yield* insertions.get(messages.length) ?? [];
}
