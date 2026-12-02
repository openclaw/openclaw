import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { GatewayClient } from "../gateway/client.js";
import type { AcpEventLedgerReplay, AcpReplayBoundary } from "./event-ledger.types.js";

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
  boundary: AcpReplayBoundary;
};

type HistoryPage = {
  messages: GatewayTranscriptMessage[];
  sessionId?: string;
  sessionInfo?: { key?: string; lifecycleRevision?: string };
  olderCursor?: string;
  hasMore?: boolean;
  nextOffset?: number;
  windowReset?: boolean;
};

export async function readGatewayReplayHistory(
  gateway: GatewayClient,
  sessionKey: string,
  tailOnly = false,
): Promise<GatewayReplayHistory> {
  const request = (page: { cursor?: string; offset?: number }) =>
    gateway.request<HistoryPage>("chat.history", {
      sessionKey,
      limit: tailOnly ? 1 : 1000,
      ...(!tailOnly ? { maxChars: 500_000 } : {}),
      ...page,
    });
  let page = await request({});
  const key = page.sessionInfo?.key;
  const boundary: AcpReplayBoundary = {
    gatewayHistoryThrough: page.messages?.at(-1)?.["__openclaw"]?.id ?? null,
    gatewaySessionId: page.sessionId,
    gatewayLifecycleRevision: page.sessionInfo?.lifecycleRevision,
  };
  const pages: GatewayTranscriptMessage[][] = [];
  let offset = 0;
  for (;;) {
    const messages = page.messages ?? [];
    const reset = messages.findLastIndex(
      (message) => message.role === "system" && message["__openclaw"]?.kind === "reset",
    );
    pages.push(reset < 0 ? messages : messages.slice(reset + 1));
    if (tailOnly || reset >= 0 || !(page.olderCursor || page.hasMore) || offset >= 1_000_000) {
      break;
    }
    const next = page.olderCursor ? { cursor: page.olderCursor } : { offset: page.nextOffset };
    if (!next.cursor && !(next.offset !== undefined && next.offset > offset)) {
      throw new Error("Gateway history did not return an older page.");
    }
    offset = page.nextOffset ?? offset + page.messages.length;
    page = await request(next);
    if (
      page.windowReset ||
      !Array.isArray(page.messages) ||
      page.sessionId !== boundary.gatewaySessionId ||
      page.sessionInfo?.lifecycleRevision !== boundary.gatewayLifecycleRevision
    ) {
      throw new Error("Gateway conversation changed while loading history.");
    }
  }
  return {
    key,
    boundary,
    messages: pages.length === 1 ? (pages[0] ?? []) : pages.toReversed().flat(),
  };
}

export function prepareSessionReplay(
  history: GatewayReplayHistory | undefined,
  replay: AcpEventLedgerReplay,
) {
  const current = history?.boundary;
  const previous = replay.boundary;
  const messages = history?.messages ?? [];
  const replaced = Boolean(
    previous?.gatewaySessionId &&
    (previous.gatewaySessionId !== current?.gatewaySessionId ||
      previous.gatewayLifecycleRevision !== current?.gatewayLifecycleRevision),
  );
  // A pre-generation ledger needs a surviving anchor inside this reset window.
  // Otherwise only events tied to a visible run can be used before the new marker.
  const bound =
    previous &&
    ((previous.gatewaySessionId && previous.gatewayLifecycleRevision) ||
      (previous.gatewayHistoryThrough &&
        messages.some((m) => m["__openclaw"]?.id === previous.gatewayHistoryThrough)));
  return {
    start: {
      complete: Boolean(current?.gatewaySessionId) || replay.complete,
      reset: replaced,
      // An incomplete or temporarily unreadable ledger is not proof that its
      // retained events should be deleted or promoted back to complete.
      ifMissing: !replay.complete,
      boundary:
        current?.gatewaySessionId && (replaced || (!bound && !previous?.gatewaySessionId))
          ? current
          : undefined,
    },
    updates: mergeSessionUpdates(
      messages,
      replaced ? [] : replay.events,
      previous?.gatewayHistoryThrough,
      bound ? previous.seq : Infinity,
    ),
  };
}

/** The Gateway orders visible turns; only a recorded chunk of the same run and kind replaces one. */
function* mergeSessionUpdates(
  messages: GatewayTranscriptMessage[],
  events: AcpEventLedgerReplay["events"],
  through: string | null | undefined,
  boundFrom: number,
): Generator<SessionUpdate> {
  type Run = {
    user?: number;
    assistant?: number;
    prompt?: boolean;
    agent_message_chunk: string;
    agent_thought_chunk: string;
  };
  const runs = new Map<string, Run>();
  const rowRuns = new Map<number, Run>();
  let attachment = 0;
  if (events.length) {
    const recorded = new Set(events.map((event) => event.runId));
    for (const [index, message] of messages.entries()) {
      if (through && message["__openclaw"]?.id === through) {
        attachment = index + 1;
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
  for (const event of events) {
    const run = event.runId ? runs.get(event.runId) : undefined;
    if (event.seq < boundFrom && !run) {
      continue;
    }
    if (event.seq >= boundFrom) {
      position = Math.max(position, attachment);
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
