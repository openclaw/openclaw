import { isRecord } from "@openclaw/normalization-core/record-coerce";

export type QaBusConversationKind = "direct" | "channel" | "group";

export type QaTargetParts = {
  chatType: QaBusConversationKind;
  conversationId: string;
  threadId?: string;
};

function buildQaTargetCore(params: {
  chatType: QaBusConversationKind;
  conversationId: string;
  threadId?: string | null;
}): string {
  if (params.threadId) {
    if (
      params.chatType === "channel" &&
      !params.conversationId.includes("/") &&
      !params.threadId.includes("/")
    ) {
      return `thread:${params.conversationId}/${params.threadId}`;
    }
    const kind = params.chatType === "direct" ? "dm" : params.chatType;
    return `thread:/v1/${kind}/${encodeURIComponent(params.conversationId)}/${encodeURIComponent(params.threadId)}`;
  }
  return `${params.chatType === "direct" ? "dm" : params.chatType}:${params.conversationId}`;
}

export { buildQaTargetCore as buildQaTarget };

function parseQaTargetCore(
  raw: string,
  options?: { defaultChatType?: QaBusConversationKind },
): QaTargetParts {
  const normalized = raw.trim();
  if (!normalized) {
    throw new Error("qa-channel target is required");
  }
  const prefixed = /^(thread|channel|group|dm):(.*)$/u.exec(normalized);
  if (!prefixed && /^(thread|channel|group|dm):/iu.test(normalized)) {
    throw new Error(`qa-channel target prefixes must be lowercase: ${normalized}`);
  }
  const prefix = prefixed?.[1];
  const rest = prefixed?.[2]?.trim();
  if (prefix === "thread") {
    if (!rest) {
      throw new Error(`invalid qa-channel thread target: ${normalized}`);
    }
    const versioned = rest.startsWith("/v1/");
    const components = rest.slice(versioned ? "/v1/".length : 0).split("/");
    let chatType: QaBusConversationKind = versioned ? "group" : "channel";
    if (versioned && components.length === 3) {
      const kind = components.shift();
      if (kind !== "channel" && kind !== "dm" && kind !== "group") {
        throw new Error(`invalid qa-channel thread target: ${normalized}`);
      }
      chatType = kind === "dm" ? "direct" : kind;
    }
    if (components.length !== 2) {
      throw new Error(`invalid qa-channel thread target: ${normalized}`);
    }
    let conversationId = components[0]?.trim() ?? "";
    let threadId = components[1]?.trim() ?? "";
    if (versioned) {
      try {
        conversationId = decodeURIComponent(conversationId).trim();
        threadId = decodeURIComponent(threadId).trim();
      } catch {
        throw new Error(`invalid qa-channel thread target: ${normalized}`);
      }
    }
    if (!conversationId || !threadId) {
      throw new Error(`invalid qa-channel thread target: ${normalized}`);
    }
    return {
      chatType,
      conversationId,
      threadId,
    };
  }
  if (prefix) {
    if (!rest) {
      throw new Error(`invalid qa-channel ${prefix} target: ${normalized}`);
    }
    return {
      chatType: prefix === "dm" ? "direct" : prefix === "group" ? "group" : "channel",
      conversationId: rest,
    };
  }
  return {
    chatType: options?.defaultChatType ?? "direct",
    conversationId: normalized,
  };
}

export { parseQaTargetCore as parseQaTarget };

export type QaBusConversation = {
  id: string;
  kind: QaBusConversationKind;
  title?: string;
};

export type QaBusSnapshotConversation = QaBusConversation & {
  accountId: string;
};

export type QaBusAttachment = {
  id: string;
  kind: "image" | "video" | "audio" | "file";
  mimeType: string;
  mediaFactCarrier?: "path" | "media-store-url";
  fileName?: string;
  inline?: boolean;
  url?: string;
  contentBase64?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  altText?: string;
  transcript?: string;
};

export type QaBusToolCall = {
  name: string;
  arguments?: Record<string, unknown>;
};

export type QaBusNativeCommand = {
  name: string;
};

export type QaBusMessage = {
  id: string;
  accountId: string;
  direction: "inbound" | "outbound";
  conversation: QaBusConversation;
  senderId: string;
  senderName?: string;
  text: string;
  isError?: boolean;
  timestamp: number;
  threadId?: string;
  threadTitle?: string;
  replyToId?: string;
  deleted?: boolean;
  editedAt?: number;
  attachments?: QaBusAttachment[];
  nativeCommand?: QaBusNativeCommand;
  toolCalls?: QaBusToolCall[];
  reactions: Array<{
    emoji: string;
    senderId: string;
    timestamp: number;
  }>;
};

export type QaBusThread = {
  id: string;
  accountId: string;
  conversationId: string;
  title: string;
  createdAt: number;
  createdBy: string;
};

export type QaBusEvent =
  | { cursor: number; kind: "inbound-message"; accountId: string; message: QaBusMessage }
  | { cursor: number; kind: "outbound-message"; accountId: string; message: QaBusMessage }
  | { cursor: number; kind: "thread-created"; accountId: string; thread: QaBusThread }
  | { cursor: number; kind: "message-edited"; accountId: string; message: QaBusMessage }
  | { cursor: number; kind: "message-deleted"; accountId: string; message: QaBusMessage }
  | {
      cursor: number;
      kind: "reaction-added";
      accountId: string;
      message: QaBusMessage;
      emoji: string;
      senderId: string;
    };

export type QaBusInboundMessageInput = {
  accountId?: string;
  conversation: QaBusConversation;
  senderId: string;
  senderName?: string;
  text: string;
  timestamp?: number;
  threadId?: string;
  threadTitle?: string;
  replyToId?: string;
  attachments?: QaBusAttachment[];
  nativeCommand?: QaBusNativeCommand;
  toolCalls?: QaBusToolCall[];
};

export type QaBusOutboundMessageInput = {
  accountId?: string;
  to: string;
  senderId?: string;
  senderName?: string;
  text: string;
  isError?: boolean;
  timestamp?: number;
  threadId?: string;
  replyToId?: string;
  attachments?: QaBusAttachment[];
  toolCalls?: QaBusToolCall[];
};

export type QaBusCreateThreadInput = {
  accountId?: string;
  conversationId: string;
  title: string;
  createdBy?: string;
  timestamp?: number;
};

export type QaBusReactToMessageInput = {
  accountId?: string;
  messageId: string;
  emoji: string;
  senderId?: string;
  timestamp?: number;
};

export type QaBusEditMessageInput = {
  accountId?: string;
  messageId: string;
  text: string;
  timestamp?: number;
};

export type QaBusDeleteMessageInput = {
  accountId?: string;
  messageId: string;
  timestamp?: number;
};

export type QaBusSearchMessagesInput = {
  accountId?: string;
  query?: string;
  conversationId?: string;
  conversationKind?: QaBusConversationKind;
  threadId?: string | null;
  limit?: number;
};

export type QaBusReadMessageInput = {
  accountId?: string;
  messageId: string;
};

export type QaBusPollInput = {
  accountId?: string;
  cursor?: number;
  completedEventCursors?: number[];
  adoptedEventCursors?: number[];
  timeoutMs?: number;
  limit?: number;
};

export type QaBusPollResult = {
  cursor: number;
  events: QaBusEvent[];
};

export type QaBusStateSnapshot = {
  cursor: number;
  conversations: QaBusSnapshotConversation[];
  threads: QaBusThread[];
  messages: QaBusMessage[];
  events: QaBusEvent[];
};

const QA_BUS_TOOL_CALL_MAX_COUNT = 50;
const QA_BUS_TOOL_CALL_MAX_DEPTH = 4;
const QA_BUS_TOOL_CALL_MAX_ARRAY_LENGTH = 20;
const QA_BUS_TOOL_CALL_MAX_OBJECT_KEYS = 40;
function sanitizeQaBusToolCallValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return typeof value === "number" && !Number.isFinite(value) ? String(value) : value;
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  if (depth >= QA_BUS_TOOL_CALL_MAX_DEPTH) {
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, QA_BUS_TOOL_CALL_MAX_ARRAY_LENGTH)
      .map((entry) => sanitizeQaBusToolCallValue(entry, depth + 1));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, QA_BUS_TOOL_CALL_MAX_OBJECT_KEYS)
        .flatMap(([entryKey, entryValue]) => {
          const sanitized = sanitizeQaBusToolCallValue(entryValue, depth + 1);
          return sanitized === undefined ? [] : [[entryKey, sanitized]];
        }),
    );
  }
  return undefined;
}

export function sanitizeQaBusToolCallArguments(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const sanitized = sanitizeQaBusToolCallValue(value, 0);
  return isRecord(sanitized) ? sanitized : undefined;
}

export function sanitizeQaBusToolCalls(value: unknown): QaBusToolCall[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const sanitized = value.slice(0, QA_BUS_TOOL_CALL_MAX_COUNT).flatMap((toolCall) => {
    if (!isRecord(toolCall)) {
      return [];
    }
    const name = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
    if (!name) {
      return [];
    }
    const args = sanitizeQaBusToolCallArguments(toolCall.arguments);
    return [
      {
        name,
        ...(args && Object.keys(args).length > 0 ? { arguments: args } : {}),
      },
    ];
  });
  return sanitized.length > 0 ? sanitized : undefined;
}

export type QaBusWaitForInput =
  | {
      timeoutMs?: number;
      kind: "event-kind";
      eventKind: QaBusEvent["kind"];
    }
  | {
      timeoutMs?: number;
      kind: "message-text";
      textIncludes: string;
      direction?: QaBusMessage["direction"];
    }
  | {
      timeoutMs?: number;
      kind: "thread-id";
      threadId: string;
    };
