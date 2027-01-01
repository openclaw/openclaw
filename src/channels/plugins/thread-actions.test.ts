import { describe, expect, it, vi } from "vitest";
import {
  applyMessageThreadId,
  deliveryThreadIssue,
  resolveCliThreadAction,
  resolveThreadActions,
  resolveTransportThreadId,
} from "./thread-actions.js";
import type { ChannelPlugin } from "./types.plugin.js";

describe("channel thread operations", () => {
  it("explains how to correct an unresolved thread selection", () => {
    const plugin = {
      id: "threadchat",
      capabilities: { chatTypes: ["channel"], threads: true },
      threading: { deliveryThreadIds: { send: () => undefined } },
    } satisfies Parameters<typeof deliveryThreadIssue>[0];
    const guidance = /Select a thread that belongs to this recipient.*omit threadId/;
    expect(() => applyMessageThreadId({}, undefined, true, plugin)).toThrow(guidance);
    expect(() => resolveTransportThreadId(plugin, "send", "room", " ")).toThrow(guidance);
  });

  it("keeps ordinary thread delivery independent of native replies", () => {
    const plugin = {
      id: "native",
      capabilities: { chatTypes: ["direct"], threads: true },
      threading: {
        operations: {
          reply: {
            action: "reply",
            resolveTarget: ({ target, threadId }) => ({ target, messageId: threadId }),
          },
        },
      },
    } satisfies Parameters<typeof deliveryThreadIssue>[0];
    expect(deliveryThreadIssue(plugin, "root")).toBeUndefined();
    const nativeOnly = { ...plugin, threading: { ...plugin.threading, acceptsThreadId: false } };
    expect(deliveryThreadIssue(nativeOnly, "root")).toMatch(/native reply/);
    expect(deliveryThreadIssue(nativeOnly, undefined)).toBeUndefined();
    expect(deliveryThreadIssue(plugin, null)).toBeUndefined();
    expect(deliveryThreadIssue(plugin, undefined)).toBeUndefined();
  });
  const resolveTarget = ({ target, threadId }: { target: string; threadId?: string }) => {
    if (!threadId) {
      throw new Error("This channel requires a root message ID.");
    }
    return { target, threadId };
  };
  const threading: NonNullable<ChannelPlugin["threading"]> = {
    threadAddressing: "message",
    operations: { reply: { action: "send", resolveTarget } },
  };
  it("keeps an opaque root message separate from a quoted reply and preserves account and media", () => {
    const args = {
      channel: "sample",
      account: "ops",
      target: "room",
      threadId: "001.002",
      replyTo: "003",
      media: "document.txt",
      dryRun: true,
    };
    expect(resolveCliThreadAction({ threading }, "thread-reply", args)).toEqual({
      action: "send",
      args,
    });
    expect(resolveThreadActions(["send"], threading.operations)).toEqual({ reply: "send" });
    expect(resolveThreadActions(["send"])).toEqual({});
    expect(resolveThreadActions([], threading.operations)).toEqual({});
  });

  it("rejects an unsupported or invalid thread ID before falling through to a send", () => {
    for (const threadId of ["", undefined, "  "]) {
      expect(() =>
        resolveCliThreadAction({ threading }, "thread-reply", { target: "room", threadId }),
      ).toThrow();
    }
    expect(() =>
      resolveCliThreadAction({}, "thread-reply", { target: "room", threadId: "42" }),
    ).toThrow(/separate/);
  });

  it("requires a message ID when mapping thread replies to a native reply action", () => {
    const operations = {
      reply: {
        action: "reply" as const,
        resolveTarget: ({ target, threadId }: { target: string; threadId?: string }) => ({
          target,
          messageId: threadId,
        }),
      },
    };
    const plugin = { threading: { operations } };
    expect(resolveThreadActions(["reply"])).toEqual({});
    expect(resolveThreadActions([], operations)).toEqual({});
    expect(resolveThreadActions(["reply"], operations)).toEqual({ reply: "reply" });
    expect(
      resolveCliThreadAction(plugin, "thread-reply", { target: "room", threadId: "root" }),
    ).toEqual({
      action: "reply",
      args: { target: "room", messageId: "root" },
    });
    expect(() => resolveCliThreadAction(plugin, "thread-reply", { target: "room" })).toThrow(
      /destination/,
    );
  });

  it("treats a validated embedded address as the entire destination", () => {
    const reply = {
      action: "thread-reply" as const,
      resolveTarget: ({ target, threadId }: { target: string; threadId?: string }) => ({
        target: target + "/" + threadId,
      }),
    };
    const plugin = { threading: { operations: { reply } } };
    expect(
      resolveCliThreadAction(plugin, "thread-reply", {
        target: "room",
        threadId: "0003",
        message: "Hello",
      }),
    ).toEqual({
      action: "thread-reply",
      args: { target: "room/0003", message: "Hello" },
    });
  });

  it("routes creation through the advertised action and preserves native CLI options", () => {
    const operations = { create: "topic-create" as const };
    const args = { target: "room", threadName: "Build" };
    expect(resolveThreadActions(["topic-create"], operations)).toEqual({ create: "topic-create" });
    const plugin = { threading: { operations } };
    expect(resolveCliThreadAction(plugin, "thread-create", args)).toEqual({
      action: "topic-create",
      args,
    });
    const actions = {
      describeMessageTool: () => ({ actions: [] }),
      resolveCliActionRequest: () => ({
        action: "thread-create" as const,
        args: { name: "Build", target: "room" },
      }),
    };
    expect(resolveCliThreadAction({ ...plugin, actions }, "thread-create", args)).toEqual({
      action: "topic-create",
      args: { name: "Build", target: "room" },
    });
  });

  it("passes a reply anchor to a channel whose native endpoint only takes a message ID", () => {
    const reply = {
      action: "thread-reply" as const,
      resolveTarget: ({ target, replyTo }: { target: string; replyTo?: string }) => ({
        target,
        messageId: replyTo,
      }),
    };
    const args = { target: "room", replyTo: "opaque-001" };
    expect(
      resolveCliThreadAction({ threading: { operations: { reply } } }, "thread-reply", args),
    ).toEqual({
      action: "thread-reply",
      args: { ...args, messageId: "opaque-001" },
    });
  });

  it.each(["messageId", "message_id"] as const)(
    "keeps a translated %s resource until the typed adapter supplies a root",
    (field) => {
      const other = field === "messageId" ? "message_id" : "messageId";
      const adapt = (messageId?: string, dryRun = true, secondId?: string) =>
        resolveCliThreadAction(
          {
            threading: {
              operations: {
                reply: {
                  action: "thread-reply",
                  resolveTarget: () => ({ target: "room/001", messageId }),
                },
              },
            },
            actions: {
              describeMessageTool: () => ({ actions: [] }),
              resolveCliActionRequest: ({ action }) => ({
                action,
                args: {
                  conversationId: "room",
                  [field]: "005",
                  ...(secondId ? { [other]: secondId } : {}),
                },
              }),
              messageActionTargetAliases: {
                "thread-reply": {
                  aliases: ["conversationId", field, other],
                  deliveryTargetAliases: ["conversationId"],
                },
              },
            },
          },
          "thread-reply",
          { target: "room", replyTo: "005", dryRun },
        );
      expect(adapt().args).toStrictEqual({ target: "room/001", [field]: "005" });
      expect(adapt(" 007 ")).toStrictEqual({
        action: "thread-reply",
        args: { target: "room/001", messageId: "007" },
        rootMessageId: "007",
      });
      expect(adapt(" 007 ", false)).toStrictEqual({
        action: "thread-reply",
        args: { target: "room/001", messageId: "007" },
      });
      for (const dryRun of [true, false]) {
        expect(adapt(undefined, dryRun, "009")).toStrictEqual({
          action: "thread-reply",
          args: { target: "room/001", [field]: "005", [other]: "009" },
        });
        expect(adapt(undefined, dryRun, "005").args).toStrictEqual({
          target: "room/001",
          messageId: "005",
          message_id: "005",
        });
        expect(adapt(" 007 ", dryRun, "009")).toStrictEqual(adapt("007", dryRun));
      }
    },
  );

  it.each(["callback", "resource"] as const)(
    "distinguishes a %s alias without a delivery list",
    (kind) => {
      const callback = vi.fn(({ args }: { args: Record<string, unknown> }) =>
        typeof args.conversationId === "string" ? args.conversationId : undefined,
      );
      const delivery = kind === "callback";
      const field = delivery ? { conversationId: "room" } : { postId: "resource" };
      const result = resolveCliThreadAction(
        {
          threading: {
            operations: {
              reply: { action: "send", resolveTarget: () => ({ target: "room/001" }) },
            },
          },
          actions: {
            describeMessageTool: () => ({ actions: [] }),
            resolveCliActionRequest: ({ action, args }) => ({
              action,
              args: { ...args, ...field },
            }),
            messageActionTargetAliases: {
              send: delivery
                ? { aliases: ["conversationId"], resolveDeliveryTarget: callback }
                : { aliases: ["postId"] },
            },
          },
        },
        "thread-reply",
        { target: "room", threadId: "001", replyTo: "quote" },
      );
      expect(result).toEqual({
        action: "send",
        args: { target: "room/001", replyTo: "quote", ...(delivery ? {} : field) },
      });
      expect(callback).not.toHaveBeenCalled();
    },
  );

  it.each(["send", "thread-reply"] as const)(
    "adapts typed reply options once without replacing the resolved %s address",
    (action) => {
      const args = { target: "room", threadId: "001", media: "note", replyTo: "quote" };
      const resolveCliActionRequest = vi.fn(() => ({
        action: "thread-create" as const,
        args: {
          ...args,
          target: "wrong",
          channel_id: "other",
          to: "other",
          thread_id: "002",
          messageId: "stale",
          conversationId: "room",
          postId: "resource",
          media: "note.txt",
        },
      }));
      const reply = { action, resolveTarget: () => ({ target: "room/001" }) };
      const result = resolveCliThreadAction(
        {
          threading: { operations: { reply } },
          actions: {
            describeMessageTool: () => ({ actions: [] }),
            resolveCliActionRequest,
            messageActionTargetAliases: {
              [action]: {
                aliases: ["conversationId", "postId"],
                deliveryTargetAliases: ["conversationId"],
              },
            },
          },
        },
        "thread-reply",
        args,
      );
      expect(resolveCliActionRequest).toHaveBeenCalledExactlyOnceWith({
        action: "thread-reply",
        args,
      });
      expect(result).toEqual({
        action,
        args: { target: "room/001", replyTo: "quote", media: "note.txt", postId: "resource" },
      });
    },
  );

  it("propagates plugin option validation on typed replies", () => {
    const actions = {
      describeMessageTool: () => ({ actions: [] }),
      resolveCliActionRequest: () => {
        throw new Error("Unsupported quote");
      },
    };
    expect(() =>
      resolveCliThreadAction({ threading, actions }, "thread-reply", {
        target: "room",
        threadId: "001",
        replyTo: "002",
      }),
    ).toThrow("Unsupported quote");
  });

  it("still calls the shipped CLI hook for adapters without an operation declaration", () => {
    const resolveCliActionRequest = vi.fn(() => ({
      action: "send" as const,
      args: { target: "room/123" },
    }));
    const plugin = {
      actions: { describeMessageTool: () => ({ actions: [] }), resolveCliActionRequest },
    };
    expect(resolveCliThreadAction(plugin, "thread-reply", { target: "room/123" }).action).toBe(
      "send",
    );
    expect(resolveCliActionRequest).toHaveBeenCalledOnce();
  });
});
