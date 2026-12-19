import {
  formatChannelProgressDraftLineForEntry,
  isCompleteAgentPreamble,
} from "openclaw/plugin-sdk/channel-outbound";
import type { ClickClackClient } from "./http-client.js";
import type { ClickClackItemEventPayload } from "./progress.js";
import type { ClickClackMessageProvenance } from "./types.js";

const CLICKCLACK_COMMENTARY_FLUSH_MS = 700;

type ClickClackActivityTarget = {
  channelId?: string;
  conversationId?: string;
};

const TOOL_ITEM_KINDS = new Set(["tool", "command", "command_output", "patch", "search", "api"]);

const SKIPPED_ITEM_KINDS = new Set(["lifecycle"]);

const STREAMING_COMMENTARY_ITEM_KINDS = new Set([
  "preamble",
  "commentary",
  "analysis",
  "thinking",
  "reasoning",
]);

const THINKING_ITEM_KINDS = new Set(["analysis", "thinking", "reasoning"]);

function normalizedItemKind(payload: ClickClackItemEventPayload): string {
  return payload.kind?.trim().toLowerCase() ?? "";
}

type CommentarySegment = {
  messageId?: string;
  body: string;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

type ToolRow = {
  messageId?: string;
  body: string;
  sentBody?: string;
};

export type ClickClackActivityPublisher = ReturnType<typeof createClickClackActivityPublisher>;

export function createClickClackActivityPublisher(params: {
  client: Pick<ClickClackClient, "createActivityMessage" | "updateMessageBody">;
  target: ClickClackActivityTarget;
  turnId: string;
  onError?: (error: unknown) => void;
}) {
  const commentaryByItem = new Map<string, CommentarySegment>();
  const toolRows = new Map<string, ToolRow>();
  let provenance: ClickClackMessageProvenance | undefined;
  let chain: Promise<void> = Promise.resolve();

  const enqueue = (work: () => Promise<void>): Promise<void> => {
    chain = chain.then(work).catch((error: unknown) => {
      params.onError?.(error);
    });
    return chain;
  };

  const postRow = (kind: "agent_commentary" | "agent_tool", body: string) =>
    params.client.createActivityMessage({
      channelId: params.target.channelId,
      conversationId: params.target.conversationId,
      body,
      kind,
      turnId: params.turnId,
      provenance,
    });

  const flushCommentary = (segmentKey: string): Promise<void> => {
    const segment = commentaryByItem.get(segmentKey);
    if (!segment) {
      return Promise.resolve();
    }
    clearTimeout(segment.timer);
    segment.timer = undefined;
    if (!segment.dirty || !segment.body) {
      return Promise.resolve();
    }
    segment.dirty = false;
    const body = segment.body;
    return enqueue(async () => {
      if (segment.messageId) {
        await params.client.updateMessageBody(segment.messageId, body);
        return;
      }
      const posted = await postRow("agent_commentary", body);
      segment.messageId = posted.id;
    });
  };

  const flushAllCommentary = (): Promise<void> => {
    const flushes = [...commentaryByItem.keys()].map((key) => flushCommentary(key));
    return Promise.all(flushes).then(() => undefined);
  };

  const handleCommentary = (payload: ClickClackItemEventPayload): void => {
    const text =
      payload.progressText?.trim() || payload.summary?.trim() || payload.meta?.trim() || "";
    const body =
      text && THINKING_ITEM_KINDS.has(normalizedItemKind(payload))
        ? `**Thinking**\n\n${text}`
        : text;
    const key = payload.itemId?.trim() || "turn";
    let segment = commentaryByItem.get(key);
    if (!body) {
      if (segment) {
        clearTimeout(segment.timer);
        commentaryByItem.delete(key);
        const retracted = segment;
        void enqueue(async () => {
          if (retracted.messageId) {
            await params.client.updateMessageBody(retracted.messageId, "");
          }
        });
      }
      return;
    }
    if (!segment) {
      segment = { body: "", dirty: false };
      commentaryByItem.set(key, segment);
    }
    if (body === segment.body) {
      return;
    }
    segment.body = body;
    segment.dirty = true;
    if (!segment.timer) {
      segment.timer = setTimeout(() => {
        segment.timer = undefined;
        void flushCommentary(key);
      }, CLICKCLACK_COMMENTARY_FLUSH_MS);
    }
  };

  const toolRowKey = (payload: ClickClackItemEventPayload): string => {
    return payload.itemId?.trim() || payload.toolCallId?.trim() || "";
  };

  const handleDiscreteItem = (payload: ClickClackItemEventPayload): void => {
    let body = formatChannelProgressDraftLineForEntry(undefined, {
      ...payload,
      event: "item",
      itemKind: payload.kind,
    });
    if (!body) {
      const head = payload.name?.trim() || payload.title?.trim();
      const text = payload.progressText?.trim() || payload.summary?.trim();
      body =
        head && text
          ? `**${head}**\n\n${text}`
          : text || head || payload.status?.trim() || payload.kind?.trim() || "";
    }
    if (!body) {
      return;
    }
    const kind = TOOL_ITEM_KINDS.has(normalizedItemKind(payload))
      ? ("agent_tool" as const)
      : ("agent_commentary" as const);
    void flushAllCommentary();
    const itemKey = toolRowKey(payload);
    const key = `${kind}:${itemKey}`;
    const existing = toolRows.get(key);
    if (!existing || !itemKey) {
      const row: ToolRow = { body };
      if (itemKey) {
        toolRows.set(key, row);
      }
      void enqueue(async () => {
        const submittedBody = row.body;
        const posted = await postRow(kind, submittedBody);
        row.messageId = posted.id;
        row.sentBody = submittedBody;
      });
      return;
    }
    if (body === existing.body) {
      return;
    }
    existing.body = body;
    void enqueue(async () => {
      if (existing.messageId && existing.body !== existing.sentBody) {
        const submittedBody = existing.body;
        await params.client.updateMessageBody(existing.messageId, submittedBody);
        existing.sentBody = submittedBody;
      }
    });
  };

  return {
    onItemEvent: (payload: ClickClackItemEventPayload): false => {
      if (
        payload.hideFromChannelProgress ||
        payload.suppressChannelProgress ||
        payload.suppressDurableProgress
      ) {
        const key = toolRowKey(payload);
        const row = key ? toolRows.get(`agent_tool:${key}`) : undefined;
        if (row) {
          toolRows.delete(`agent_tool:${key}`);
          void enqueue(async () => {
            if (row.messageId) {
              await params.client.updateMessageBody(row.messageId, "");
            }
          });
        }
        return false;
      }
      if (payload.kind === "preamble" && !isCompleteAgentPreamble(payload)) {
        return false;
      }
      const kind = normalizedItemKind(payload);
      if (STREAMING_COMMENTARY_ITEM_KINDS.has(kind)) {
        handleCommentary(payload);
        return false;
      }
      if (SKIPPED_ITEM_KINDS.has(kind)) {
        return false;
      }
      handleDiscreteItem(payload);
      return false;
    },
    setProvenance: (next: ClickClackMessageProvenance) => {
      provenance = next;
    },
    finalize: async () => {
      await flushAllCommentary();
      await chain;
    },
  };
}
