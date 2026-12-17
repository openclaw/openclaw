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

  it("shares the inherited thread with reservation unless the send requests the parent", () => {
    const resolveAutoThreadId = vi.fn(() => "77");
    const normalize = (args: Record<string, unknown>) =>
      normalizeMessageActionInput(
        makeInput("send", args, {
          ...context("parent", "forum"),
          route: { cfg: {}, accountId: "builds" },
          threading: { resolveCurrentChannelId: ({ to }) => to, resolveAutoThreadId },
        }),
      );
    expect(normalize({})).toMatchObject({ to: "parent", threadId: "77" });
    expect(normalize({ topLevel: true })).not.toHaveProperty("threadId");
    expect(normalize({ threadId: null }).threadId).toBeNull();
    expect(normalize({ threadId: 88 }).threadId).toBe("88");
    expect(resolveAutoThreadId).toHaveBeenCalledOnce();
    expect(resolveAutoThreadId).toHaveBeenCalledWith(
      expect.objectContaining({ to: "parent", accountId: "builds" }),
    );
  });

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

  it.each(["thread-create", "topic-create", "topic-edit"] as const)(
    "keeps tool and direct adapter destination precedence for %s",
    (action) => {
      for (const to of ["-1002", -1002]) {
        const input = { action, args: { target: "-1001", to } };
        expect(normalizeMessageActionInput(input)).toMatchObject({ target: "-1001", to: "-1001" });
        expect(normalizeMessageActionInput({ ...input, directAdapter: true })).toMatchObject({
          target: "-1002",
          to: "-1002",
        });
        const all = { ...input, args: { ...input.args, channel_id: "-1003" } };
        expect(normalizeMessageActionInput({ ...all, directAdapter: true })).toMatchObject({
          target: "-1003",
          to: "-1003",
        });
      }
      for (const channel of [{ channelId: -1002 }, { channel_id: -1002 }]) {
        const input = { action, args: { target: "C1", ...channel } };
        expect(normalizeMessageActionInput(input)).toMatchObject({ target: "-1002", to: "-1002" });
        const withTo = { action, args: { to: "C1", ...channel } };
        expect(normalizeMessageActionInput(withTo)).toMatchObject({ target: "C1", to: "C1" });
        expect(normalizeMessageActionInput({ ...withTo, directAdapter: true })).toMatchObject({
          target: "-1002",
          to: "-1002",
        });
      }
      for (const channel of [{ channelId: "C2" }, { channel_id: "C2" }]) {
        for (const destination of [{ to: "C1" }, { target: "C1" }]) {
          const input = { action, args: { ...destination, ...channel } };
          const tool = normalizeMessageActionInput(input);
          expect(tool).toMatchObject({ target: "C1", to: "C1" });
          expect(tool).not.toHaveProperty("channelId");
          expect(tool).not.toHaveProperty("channel_id");
          const result = normalizeMessageActionInput({ ...input, directAdapter: true });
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
          normalizeMessageActionInput({ action, args: { [key]: value, threadId: 77 } });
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
        normalizeMessageActionInput({ action, args: { target: "C1", thread_id: id } });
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
        normalizeMessageActionInput({ action, args, toolContext: routedThreadContext });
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
      normalizeMessageActionInput({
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
