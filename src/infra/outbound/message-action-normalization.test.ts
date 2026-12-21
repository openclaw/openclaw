import { describe, expect, it, vi } from "vitest";
import { normalizeMessageActionInput } from "./message-action-normalization.js";

vi.mock("../../channels/plugins/bootstrap-registry.js", async () => ({
  getBootstrapChannelPlugin: (
    await import("./message-action-runner.test-support.js")
  ).createPinboardMessageActionBootstrapRegistryMock(),
}));

vi.mock("../../utils/message-channel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/message-channel.js")>()),
  isDeliverableMessageChannel: (value: string) => ["workspace", "forum"].includes(value),
  normalizeMessageChannel: (value?: string | null) =>
    typeof value === "string" ? value.trim().toLowerCase() : undefined,
}));

describe("normalizeMessageActionInput", () => {
  type Input = Parameters<typeof normalizeMessageActionInput>[0];
  const normalizeArgs = (input: Input) => normalizeMessageActionInput(input).args;
  const makeInput = (
    action: Input["action"],
    args: Input["args"],
    extra: Partial<Input> = {},
  ): Input => ({ action, args, ...extra });
  const context = (currentChannelId: string, currentChannelProvider: string) => ({
    toolContext: { currentChannelId, currentChannelProvider },
  });
  const routedThreadContext = {
    currentChannelProvider: "discord",
    currentChatType: "channel" as const,
    currentChannelId: "channel:parent",
    currentMessagingTarget: "channel:thread",
    currentMessageId: "thread",
  };

  it.each([
    { message: "[[reply_to:1234]] Ready" },
    { message: "  ", caption: "[[reply_to:1234]] Ready" },
    { text: "[[reply_to:1234]] Ready" },
    { message: "[[reply_to:5678]] Ready", replyTo: "1234" },
  ])("selects the quoted post before checking a stale root from %j", (args) => {
    const select = vi.fn(({ threadId, replyTo }: Readonly<Record<string, unknown>>) => {
      if (!replyTo && threadId === "1.23") {
        throw new Error("Invalid inherited root");
      }
      return String(replyTo);
    });
    const result = normalizeArgs({
      action: "send",
      args: { target: "room", threadId: "1.23", ...args },
      threading: { deliveryThreadIds: { send: select } },
    });
    expect(select).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ threadId: "1234", replyTo: "1234" });
  });

  it("does not use a quoted code sample or an unused caption as a thread selector", () => {
    const select = vi.fn(() => undefined);
    const args = normalizeArgs({
      action: "send",
      args: { target: "room", message: "`[[reply_to:1234]]`", caption: "[[reply_to:5678]]" },
      threading: { deliveryThreadIds: { send: select } },
    });
    expect(select).toHaveBeenCalledOnce();
    expect(args.replyTo).toBeUndefined();
  });

  it.each(["thread-create", "topic-create", "thread-list", "download-file"] as const)(
    "keeps the built-in thread policy for %s even with a parser",
    (action) => {
      const parse = vi.fn(() => "77");
      const args = action === "thread-create" || action === "topic-create" ? { target: "C1" } : {};
      const result = normalizeArgs({
        action,
        args,
        threading: { deliveryThreadIds: { [action]: parse } },
      });
      expect(parse).not.toHaveBeenCalled();
      expect(result.threadId).toBeUndefined();
    },
  );

  it.each(["send", "thread-close", "sticker"] as const)(
    "uses the registered delivery or explicit control parser for %s",
    (action) => {
      const parse = vi.fn(() => "77");
      const result = normalizeArgs({
        action,
        args: { target: "C1" },
        threading: { deliveryThreadIds: { [action]: parse } },
      });
      expect(parse).toHaveBeenCalledOnce();
      expect(result.threadId).toBe("77");
    },
  );

  it("defers scoped IDs only for a projected recipient in to mode", () => {
    const select = vi.fn(() => "77");
    const deliveryThreadIds = { send: () => select, "channel-info": () => select };
    const resolveCurrentChannelId = () => "C1";
    const args = { target: "C1" };
    expect(() => normalizeArgs({ action: "send", args, threading: { deliveryThreadIds } })).toThrow(
      "requires a resolvable recipient",
    );
    const threading = { deliveryThreadIds, resolveCurrentChannelId };
    expect(() => normalizeArgs({ action: "channel-info", args, threading })).toThrow(
      "requires a resolvable recipient",
    );
    const { threadRecipient } = normalizeMessageActionInput({ action: "send", args, threading });
    expect(threadRecipient?.selectAfterLookup).toBe(select);
    expect(select).not.toHaveBeenCalled();
  });

  it("normalizes delivery thread IDs before deciding whether to inherit", () => {
    const normalize = (args: Record<string, unknown>) =>
      normalizeArgs(makeInput("send", args, context("parent", "forum")));
    expect(normalize({ threadId: "   " })).not.toHaveProperty("threadId");
    expect(normalize({ thread_id: "\t " })).not.toHaveProperty("threadId");
    expect(normalize({ thread_id: " 88 " }).threadId).toBe("88");
    expect(normalize({ threadId: 88 }).threadId).toBe("88");
    expect(normalize({ topLevel: true })).not.toHaveProperty("threadId");
    expect(normalize({ threadId: null }).threadId).toBeNull();
  });

  it("normalizes destination spellings with the same precedence as parameter readers", () => {
    const normalize = (args: Record<string, unknown>) =>
      normalizeArgs({
        action: "send",
        args: { channel: "workspace", ...args },
        ...context("C1", "workspace"),
      });
    expect(normalize({ channel_id: "C2", thread_id: "T2" })).toMatchObject({
      target: "C2",
      to: "C2",
      threadId: "T2",
    });
    const canonical = normalize({
      target: "C1",
      channelId: "C2",
      channel_id: "C3",
      threadId: null,
      thread_id: "T3",
    });
    expect(canonical).toMatchObject({ target: "C1", to: "C1", threadId: null });
    expect(canonical).not.toHaveProperty("channelId");
    expect(canonical).not.toHaveProperty("channel_id");
    expect(canonical).not.toHaveProperty("thread_id");
  });

  it.each(["thread-create", "topic-create", "topic-edit"] as const)(
    "keeps tool and direct adapter destination precedence for %s",
    (action) => {
      for (const to of ["-1002", -1002]) {
        const input = { action, args: { target: "-1001", to } };
        expect(normalizeArgs(input)).toMatchObject({ target: "-1001", to: "-1001" });
        expect(normalizeArgs({ ...input, directAdapter: true })).toMatchObject({
          target: "-1002",
          to: "-1002",
        });
        const all = { ...input, args: { ...input.args, channel_id: "-1003" } };
        expect(normalizeArgs({ ...all, directAdapter: true })).toMatchObject({
          target: "-1003",
          to: "-1003",
        });
      }
      for (const channel of [{ channelId: -1002 }, { channel_id: -1002 }]) {
        const input = { action, args: { target: "C1", ...channel } };
        expect(normalizeArgs(input)).toMatchObject({ target: "-1002", to: "-1002" });
        const withTo = { action, args: { to: "C1", ...channel } };
        expect(normalizeArgs(withTo)).toMatchObject({ target: "C1", to: "C1" });
        expect(normalizeArgs({ ...withTo, directAdapter: true })).toMatchObject({
          target: "-1002",
          to: "-1002",
        });
      }
      for (const channel of [{ channelId: "C2" }, { channel_id: "C2" }]) {
        for (const destination of [{ to: "C1" }, { target: "C1" }]) {
          const input = { action, args: { ...destination, ...channel } };
          const tool = normalizeArgs(input);
          expect(tool).toMatchObject({ target: "C1", to: "C1" });
          expect(tool).not.toHaveProperty("channelId");
          expect(tool).not.toHaveProperty("channel_id");
          const result = normalizeArgs({ ...input, directAdapter: true });
          expect(result).toMatchObject({ target: "C2", to: "C2" });
          expect(result).not.toHaveProperty("channelId");
          expect(result).not.toHaveProperty("channel_id");
        }
      }
    },
  );

  it.each(["thread-create", "topic-create", "topic-edit", "thread-close"] as const)(
    "preserves numeric topic destinations for %s",
    (action) => {
      for (const key of ["target", "to", "channelId", "channel_id"]) {
        const normalize = (value: number) =>
          normalizeArgs({ action, args: { [key]: value, threadId: 77 } });
        expect(normalize(-1002)).toMatchObject({ target: "-1002", to: "-1002" });
        for (const invalid of [-1002.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
          expect(() => normalize(invalid)).toThrow(/safe integer/);
        }
      }
    },
  );

  it.each(["send", "poll", "upload-file", "thread-reply", "thread-close"] as const)(
    "normalizes numeric thread IDs before policy and dispatch for %s",
    (action) => {
      const normalize = (id: number) =>
        normalizeArgs({ action, args: { target: "C1", thread_id: id } });
      expect(normalize(77)).toMatchObject({ threadId: "77" });
      for (const invalid of [77.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
        expect(() => normalize(invalid)).toThrow(/safe integer/);
      }
    },
  );

  it.each(["thread-close", "thread-reopen", "thread-hide", "thread-unhide"] as const)(
    "requires explicit and consistent destinations for %s",
    (action) => {
      const normalize = (args: Record<string, unknown>) =>
        normalizeArgs({ action, args, toolContext: routedThreadContext });
      expect(() => normalize({})).toThrow(/target/i);
      expect(() => normalize({ target: "T1", channelId: "T2" })).toThrow(
        /conflicting values for target, channelId\. Pass one field or use matching IDs/,
      );
      expect(() => normalize({ to: "T1", channel_id: "T2" })).toThrow(
        /conflicting values for to, channel_id\./,
      );
      expect(() => normalize({ target: "C1", threadId: 6, thread_id: "7" })).toThrow(
        /conflicting values for threadId, thread_id\. Pass one field or use matching IDs/,
      );
      expect(() => normalize({ target: "C1", thread_id: { id: 7 } })).toThrow(/string or number/);
      expect(normalize({ target: "C1:topic:77", threadId: null, thread_id: 88 })).toMatchObject({
        to: "C1:topic:77",
        threadId: "88",
      });
      expect(normalize({ channelId: null, channel_id: "C1", threadId: "77" })).toMatchObject({
        to: "C1",
        threadId: "77",
      });
      expect(normalize({ target: "C1", thread_id: "7" })).toMatchObject({
        to: "C1",
        threadId: "7",
      });
    },
  );

  it("keeps guild queries untargeted and passes an explicit parent through for a topic listing", () => {
    const normalize = (args: Record<string, unknown>) =>
      normalizeArgs({
        action: "thread-list",
        args,
        toolContext: routedThreadContext,
      });
    const scoped = normalize({ guildId: "G", channelId: "C" });
    expect(scoped).toMatchObject({ guildId: "G", channelId: "C" });
    expect(scoped).not.toHaveProperty("to");
    expect(normalize({ target: "parent" })).toMatchObject({ to: "parent", target: "parent" });
  });

  it.each(["read", "react", "edit", "delete"] as const)(
    "keeps the native message conversation for an implicit %s",
    (action) => {
      expect(
        normalizeArgs({
          action,
          args: { channel: "discord", messageId: "thread" },
          toolContext: routedThreadContext,
          targetAliasSpec: { aliases: ["messageId"], deliveryTargetAliases: [] },
        }),
      ).toMatchObject({ target: "channel:parent", to: "channel:parent", messageId: "thread" });
    },
  );

  it.each<[Input, Record<string, unknown>, string[]]>([
    [makeInput("send", { target: "  channel:C1  " }), { to: "channel:C1" }, []],
    [makeInput("channel-info", { target: "  C123  " }), { channelId: "C123" }, []],
    [
      makeInput("send", { target: "channel:C1", to: "legacy", channelId: "legacy-channel" }),
      { target: "channel:C1", to: "channel:C1" },
      ["channelId"],
    ],
    [
      makeInput("broadcast", {}, { toolContext: { currentChannelId: "channel:C1" } }),
      {},
      ["target", "to"],
    ],
    [
      makeInput(
        "unsend",
        { channel: "imessage", messageId: "msg_123" },
        context("chat_guid:iMessage;+;chat0000", "imessage"),
      ),
      {
        target: "chat_guid:iMessage;+;chat0000",
        to: "chat_guid:iMessage;+;chat0000",
        messageId: "msg_123",
      },
      [],
    ],
    [
      makeInput("pin", { channel: "pinboard", messageId: "om_123" }),
      { messageId: "om_123" },
      ["target", "to"],
    ],
    [
      makeInput("poll-vote", { channel: "imessage", chatId: 42 }),
      { target: "chat_id:42", to: "chat_id:42", chatId: 42 },
      [],
    ],
  ])("normalizes message action input for %j", (input, expected, absent) => {
    const normalized = normalizeArgs(input);
    expect(normalized).toMatchObject(expected);
    for (const field of absent) {
      expect(field in normalized).toBe(false);
    }
  });
  it.each<[string, Input]>([
    ["blank target", makeInput("send", { target: "   " })],
    ["heartbeat sentinel", makeInput("send", {}, context("heartbeat", "telegram"))],
    [
      "internal session",
      {
        action: "send",
        args: { channel: "discord" },
        toolContext: {
          currentChannelId: "channel:agent:main:subagent:worker",
          currentChannelProvider: "discord",
        },
      },
    ],
    [
      "explicit empty targets",
      makeInput("read", { targets: [] }, context("C_CURRENT", "workspace")),
    ],
    [
      "resource without conversation",
      makeInput("poll-vote", { channel: "imessage", pollId: "poll_123" }),
    ],
  ])("rejects %s as a target", (_name, input) => {
    expect(() => normalizeArgs(input)).toThrow(/requires a target/);
  });

  it.each<[Input, string]>([
    [
      makeInput("broadcast", { to: "legacy" }),
      "Use `target` for actions that accept a destination.",
    ],
    [
      makeInput("broadcast", { target: "channel:C1" }),
      "Action broadcast does not accept a target.",
    ],
  ])("rejects a destination for no-target action %j", (input, message) => {
    expect(() => normalizeArgs(input)).toThrow(message);
  });

  it("rejects conflicting canonical and plugin delivery targets", () => {
    expect(() =>
      normalizeArgs({
        action: "poll-vote",
        args: {
          channel: "imessage",
          target: "chat_guid:iMessage;-;+15550001111",
          chatGuid: "iMessage;-;+15559998888",
        },
      }),
    ).toThrow(/conflicting target and delivery alias/);
  });

  it("allows a trusted direct operator to use an opaque resource without a conversation", () => {
    expect(
      normalizeArgs({
        action: "unpin",
        args: { channel: "pinboard", postId: "post_123" },
        targetAliasSpec: {
          aliases: ["postId", "roomId"],
          deliveryTargetAliases: ["roomId"],
        },
        allowResourceOnly: true,
      }),
    ).toEqual({ channel: "pinboard", postId: "post_123" });
  });
});
