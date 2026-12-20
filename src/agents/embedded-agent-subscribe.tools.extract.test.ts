import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveMessagingToolPayloadDedupe } from "../auto-reply/reply/reply-payloads-dedupe.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  extractMessagingToolSend,
  extractMessagingToolSendResult,
  isDeliveredMessagingToolSendToCurrentSource,
} from "./embedded-agent-messaging-extraction.js";

type ExtractionPlugin = Omit<ChannelPlugin, "actions"> & {
  actions?: Pick<
    NonNullable<ChannelPlugin["actions"]>,
    "extractToolSend" | "extractToolSendResult" | "messageActionTargetAliases"
  >;
};

const plugins: ExtractionPlugin[] = [
  {
    ...createChannelTestPluginBase({ id: "partialthreadprovider" }),
    actions: {
      extractToolSend: ({ args }) =>
        args.action === "send" && typeof args.to === "string"
          ? { to: args.to, threadImplicit: true }
          : null,
      extractToolSendResult: ({ result }) => {
        const send = (result as { details?: { toolSend?: Record<string, unknown> } })?.details
          ?.toolSend;
        if (typeof send?.to !== "string" || !send.to) {
          return null;
        }
        const threadId = typeof send.threadId === "string" ? send.threadId : undefined;
        return {
          to: send.to,
          ...(threadId ? { threadId } : {}),
          ...(send.threadImplicit === true ? { threadImplicit: true } : {}),
          ...(send.threadSuppressed === true ? { threadSuppressed: true } : {}),
        };
      },
    },
    threading: { resolveAutoThreadId: ({ toolContext }) => toolContext?.currentThreadTs },
  },
  {
    ...createChannelTestPluginBase({ id: "telegram" }),
    messaging: { normalizeTarget: (raw) => (raw.trim() ? "telegram:" + raw.trim() : undefined) },
    actions: {
      extractToolSend: ({ args }) =>
        args.action === "sendMessage" && typeof args.to === "string" ? { to: args.to } : null,
    },
    threading: {
      resolveAutoThreadId: ({ to, toolContext }) =>
        to.includes(":topic:") ? undefined : toolContext?.currentThreadTs,
    },
  },
  {
    ...createChannelTestPluginBase({ id: "slack" }),
    messaging: { normalizeTarget: (raw) => raw.trim().toLowerCase() },
    actions: {
      messageActionTargetAliases: {
        reply: { aliases: ["chatGuid", "messageId"], deliveryTargetAliases: ["chatGuid"] },
      },
      extractToolSend: ({ args }) => {
        if (
          (args.action !== "sendMessage" &&
            args.action !== "uploadFile" &&
            args.action !== "send" &&
            args.action !== "upload-file") ||
          typeof args.to !== "string"
        ) {
          return null;
        }
        const nativeThreadId =
          typeof args.threadTs === "string"
            ? args.threadTs
            : typeof args.threadId === "string"
              ? args.threadId
              : undefined;
        const replyTo = typeof args.replyTo === "string" ? args.replyTo : undefined;
        const threadId =
          args.action === "send"
            ? (replyTo ?? nativeThreadId)
            : args.action === "upload-file"
              ? (nativeThreadId ?? replyTo)
              : nativeThreadId;
        const threadSuppressed =
          !threadId && (args.topLevel === true || args.threadTs === null || args.threadId === null);
        return {
          to: args.to,
          accountId: typeof args.accountId === "string" ? args.accountId : undefined,
          threadId,
          threadSuppressed,
          threadImplicit: !threadId && !threadSuppressed,
        };
      },
    },
    threading: {
      resolveAutoThreadId: ({ to, toolContext, replyToId }) => {
        if (
          replyToId ||
          (to !== toolContext?.currentMessagingTarget && to !== toolContext?.currentChannelId) ||
          toolContext.replyToMode === "off" ||
          ((toolContext.replyToMode === "first" || toolContext.replyToMode === "batched") &&
            toolContext.hasRepliedRef?.value)
        ) {
          return undefined;
        }
        return toolContext.currentThreadTs;
      },
      resolveReplyTransport: ({ replyToId }) => ({ replyToId, threadId: null }),
    },
  },
];

beforeEach(() => {
  setActivePluginRegistry(
    createTestRegistry(plugins.map((plugin) => ({ pluginId: plugin.id, plugin, source: "test" }))),
  );
});
afterEach(() => setActivePluginRegistry(createTestRegistry()));

describe("extractMessagingToolSend", () => {
  it("records opaque conversation targets", () => {
    expect(
      extractMessagingToolSend("conversations_send", {
        conversationRef: "conv_0123456789abcdef0123456789abcdef",
        message: "hello",
      }),
    ).toEqual({
      tool: "conversations_send",
      provider: "conversation",
      to: "conv_0123456789abcdef0123456789abcdef",
    });
  });

  it("extracts provider-declared delivery aliases", () => {
    expect(
      extractMessagingToolSend("message", {
        action: "reply",
        provider: "slack",
        chatGuid: "Channel:C1",
      }),
    ).toMatchObject({ tool: "message", provider: "slack", to: "channel:c1" });
  });

  it("does not treat message-id aliases as delivery targets", () => {
    const args = { action: "reply", provider: "slack", messageId: "message-1" };
    expect(
      extractMessagingToolSend("message", args, { currentMessagingTarget: "user:u123" }),
    ).toMatchObject({ tool: "message", provider: "slack", to: "user:u123" });
    expect(extractMessagingToolSend("message", args)).toBeUndefined();
  });

  it("keeps explicit thread evidence with an implicit provider", () => {
    expect(
      extractMessagingToolSend("message", {
        action: "send",
        to: "channel:123",
        threadId: "456",
      }),
    ).toMatchObject({ provider: "message", threadId: "456" });
  });

  it("uses send transport thread precedence", () => {
    const result = extractMessagingToolSend("message", {
      action: "send",
      provider: "slack",
      target: "channel:C1",
      threadId: "111.000",
      replyTo: "999.000",
    });
    expect(result?.to).toBe("channel:c1");
    expect(result?.threadImplicit).toBeUndefined();
    expect(result?.threadId).toBe("999.000");
  });

  it.each([
    ["does not infer native threads without a reply mode", undefined, undefined, undefined],
    ["infers a native first-mode thread without consuming reply state", "first", true, "171.222"],
  ] as const)("%s", (_name, replyToMode, threadImplicit, threadId) => {
    const hasRepliedRef = { value: false };
    const result = extractMessagingToolSend(
      "slack",
      { action: "sendMessage", to: "Channel:C1" },
      {
        currentChannelId: "channel:c1",
        currentThreadId: "171.222",
        ...(replyToMode ? { replyToMode, hasRepliedRef } : {}),
      },
    );
    expect(result?.threadImplicit).toBe(threadImplicit);
    expect(result?.threadId).toBe(threadId);
    expect(hasRepliedRef.value).toBe(false);
  });

  it.each([{ topLevel: true }, { threadId: null }])(
    "matches a plugin-selected parent before raw suppression (%j)",
    (fields) => {
      const send = extractMessagingToolSend("message", {
        action: "send",
        channel: "slack",
        target: "channel:C1",
        replyTo: "999.000",
        ...fields,
      });
      const matches = (currentThreadId?: string) =>
        isDeliveredMessagingToolSendToCurrentSource({
          send,
          currentProvider: "slack",
          currentChannelId: "channel:c1",
          currentThreadId,
          sessionKey: "agent:main:slack:channel:c1",
        });
      expect(send?.threadSuppressed).toBeUndefined();
      expect(matches("999.000")).toBe(true);
      expect(matches("111.000")).toBe(false);
      expect(matches()).toBe(false);
    },
  );

  it("records explicit suppression of implicit message threading", () => {
    for (const suppression of [{ topLevel: true }, { threadId: null }]) {
      const result = extractMessagingToolSend("message", {
        action: "send",
        provider: "telegram",
        to: "123",
        ...suppression,
      });
      expect(result?.threadSuppressed).toBe(true);
      expect(result?.threadImplicit).toBeUndefined();
    }
  });
});

describe("extractMessagingToolSendResult thread evidence", () => {
  it("preserves implicit thread evidence and reply dedupe when the result omits it", () => {
    const pending = extractMessagingToolSend(
      "message",
      {
        action: "send",
        provider: "partialthreadprovider",
        to: "channel:abc",
        message: "answer",
      },
      {
        currentChannelId: "channel:abc",
        currentMessagingTarget: "channel:abc",
        currentThreadId: "root-1",
        replyToMode: "all",
      },
    );
    expect(pending?.threadImplicit).toBe(true);
    expect(pending?.threadId).toBe("root-1");
    const confirmed = extractMessagingToolSendResult(pending!, {
      details: { toolSend: { to: "channel:abc" } },
    });
    expect(confirmed.threadImplicit).toBe(true);
    expect(confirmed.threadId).toBe("root-1");
    expect(
      resolveMessagingToolPayloadDedupe({
        messageProvider: "partialthreadprovider",
        originatingTo: "channel:abc",
        originatingThreadId: "root-1",
        messagingToolSentTargets: [confirmed],
      }).matchingRoute,
    ).toBe(true);
  });

  it("provider suppression replaces pending implicit evidence", () => {
    const confirmed = extractMessagingToolSendResult(
      {
        tool: "message",
        provider: "partialthreadprovider",
        to: "channel:abc",
        threadId: "root-1",
        threadImplicit: true,
      },
      { details: { toolSend: { to: "channel:abc", threadSuppressed: true } } },
    );
    expect({
      threadId: confirmed.threadId,
      threadImplicit: confirmed.threadImplicit,
      threadSuppressed: confirmed.threadSuppressed,
    }).toEqual({
      threadId: undefined,
      threadImplicit: undefined,
      threadSuppressed: true,
    });
  });
});
