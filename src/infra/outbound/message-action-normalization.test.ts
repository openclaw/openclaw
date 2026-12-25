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

  it("normalizes destination spellings with the same precedence as parameter readers", () => {
    const normalize = (args: Record<string, unknown>) =>
      normalizeMessageActionInput({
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

  it.each(["read", "react", "edit", "delete"] as const)(
    "keeps the native message conversation for an implicit %s",
    (action) => {
      expect(
        normalizeMessageActionInput({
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
    // Telegram's own thread spellings stay with its adapter: a Slack send carrying one keeps no
    // thread selector, as on main.
    [
      makeInput("send", { channel: "slack", target: "channel:C1", messageThreadId: "1712.1" }),
      { messageThreadId: "1712.1" },
      ["threadId"],
    ],
    [
      makeInput("send", { channel: "slack", target: "channel:C1", message_thread_id: "1712.1" }),
      { message_thread_id: "1712.1" },
      ["threadId"],
    ],
    [makeInput("send", { target: "channel:C1", thread_id: "99" }), { threadId: "99" }, []],
    [makeInput("send", { target: "channel:C1", threadId: 99 }), { threadId: "99" }, []],
    [
      makeInput("send", { target: "channel:C1", threadId: "99", messageThreadId: 99 }),
      { threadId: "99", messageThreadId: 99 },
      [],
    ],
    // Numeric ids join the string target contract instead of reaching a provider reader.
    [
      makeInput("topic-create", { target: "-1001234567890", channelId: -1009999999999 }),
      { target: "-1001234567890", to: "-1001234567890" },
      ["channelId"],
    ],
    [
      makeInput("topic-create", { channelId: -1009999999999 }),
      { target: "-1009999999999", to: "-1009999999999" },
      ["channelId"],
    ],
    [makeInput("send", { to: -1009999999999 }), { to: "-1009999999999" }, []],
    [makeInput("send", { target: -1009999999999 }), { to: "-1009999999999" }, []],
  ])("normalizes message action input for %j", (input, expected, absent) => {
    const normalized = normalizeMessageActionInput(input);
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
    expect(() => normalizeMessageActionInput(input)).toThrow(/requires a target/);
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
    expect(() => normalizeMessageActionInput(input)).toThrow(message);
  });

  it("rejects conflicting canonical and plugin delivery targets", () => {
    expect(() =>
      normalizeMessageActionInput({
        action: "poll-vote",
        args: {
          channel: "imessage",
          target: "chat_guid:iMessage;-;+15550001111",
          chatGuid: "iMessage;-;+15559998888",
        },
      }),
    ).toThrow(/conflicting target and delivery alias/);
  });

  // Rounding would name another conversation or topic than the caller asked for.
  it.each<Record<string, unknown>>([
    { channelId: 2 ** 60 },
    { to: 1.5 },
    { target: "-1001234567890", threadId: 42.5 },
    { target: "-1001234567890", thread_id: 42.5 },
  ])("rejects a numeric id that is not exact %j", (idArgs) => {
    expect(() => normalizeMessageActionInput(makeInput("topic-create", idArgs))).toThrow(
      /that is not an exact id/,
    );
  });

  it.each<Record<string, unknown>>([
    { threadId: "42", thread_id: "99" },
    { threadId: null, thread_id: "99" },
  ])(
    "rejects conflicting thread id spellings %j only where policy judges the thread",
    (threadArgs) => {
      const input = makeInput("send", { target: "channel:C1", ...threadArgs });
      // The snake_case alias fold must not discard the contradicting spelling first.
      expect(() =>
        normalizeMessageActionInput({ ...input, rejectConflictingThreadIds: true }),
      ).toThrow(/conflicting thread id values/);
      // Elsewhere the canonical spelling wins, an explicit null included.
      const normalized = normalizeMessageActionInput(input);
      expect(normalized).toMatchObject({ threadId: threadArgs.threadId });
      expect(normalized).not.toHaveProperty("thread_id");
    },
  );

  it("allows a trusted direct operator to use an opaque resource without a conversation", () => {
    expect(
      normalizeMessageActionInput({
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
