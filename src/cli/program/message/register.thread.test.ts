import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getChannelPlugin } from "../../../channels/plugins/index.js";
import type { ChannelThreadOperations } from "../../../channels/plugins/types.core.js";
import { setActivePluginRegistry } from "../../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createDirectOutboundTestAdapter,
  createTestRegistry,
} from "../../../test-utils/channel-plugins.js";
import { createMessageCliProgram, messageCliMocks } from "./command.test-support.js";

type ActionRequest = { action: string; args: Record<string, unknown> };

describe("registerMessageThreadCommands", () => {
  beforeEach(() => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "topic-chat",
          source: "test",
          plugin: {
            ...createChannelTestPluginBase({ id: "topic-chat", label: "Topic chat" }),
            outbound: createDirectOutboundTestAdapter({ channel: "topic-chat" }),
            actions: {
              resolveCliActionRequest: ({ action, args }: ActionRequest) => {
                if (action === "topic-edit") {
                  return { action, args: { ...args, target: "room-1", threadId: 77 } };
                }
                if (action === "thread-reply") {
                  if (args.target === "topic-chat:room-1:topic:77") {
                    return {
                      action: "send",
                      args: { target: "room-1", message: args.message, media: args.media },
                    };
                  }
                  return { action: "send", args };
                }
                const { threadName, ...rest } = args;
                return action === "thread-create"
                  ? { action: "topic-create", args: { ...rest, name: threadName } }
                  : null;
              },
            },
          },
        },
        {
          pluginId: "plain-chat",
          source: "test",
          plugin: createChannelTestPluginBase({ id: "plain-chat", label: "Plain chat" }),
        },
        {
          pluginId: "root-chat",
          source: "test",
          plugin: {
            ...createChannelTestPluginBase({ id: "root-chat", label: "Root chat" }),
            threading: {
              operations: {
                reply: {
                  action: "send",
                  resolveTarget: ({ target, threadId }) => ({ target, threadId }),
                },
              } satisfies ChannelThreadOperations,
            },
          },
        },
      ]),
    );
    messageCliMocks.command.mockClear();
  });

  it.each([
    ["inline", "[[reply_to:005]] Build passed", [], "005"],
    ["matching", "[[reply_to:001.002]] Build passed", [], "001.002"],
    ["quoted", "`[[reply_to:005]]` Build passed", [], undefined],
    ["fenced", "```\n[[reply_to:005]]\n```", [], undefined],
    ["explicit", "[[reply_to:005]] Build passed", ["--reply-to", "006"], "006"],
  ] as const)(
    "lets the thread adapter validate the %s parent before sending",
    async (_, message, flags, replyTo) => {
      const reply = expectDefined(
        getChannelPlugin("root-chat")?.threading?.operations?.reply,
        "test reply adapter",
      );
      const resolveTarget = vi.spyOn(reply, "resolveTarget");
      try {
        await createMessageCliProgram("root-chat").parseAsync(
          [
            "message",
            "thread",
            "reply",
            "--channel",
            "root-chat",
            "--target",
            "room",
            "--thread-id",
            "001.002",
            "--message",
            message,
            ...flags,
            "--dry-run",
          ],
          { from: "user" },
        );
        expect(resolveTarget).toHaveBeenCalledWith({
          target: "room",
          threadId: "001.002",
          replyTo,
        });
        expect(messageCliMocks.command.mock.calls.at(-1)?.[0]).toMatchObject({
          action: "send",
          target: "room",
          threadId: "001.002",
          message,
        });
      } finally {
        resolveTarget.mockRestore();
      }
    },
  );

  it("hands the selected adapter an opaque thread ID and keeps reply-to separate", async () => {
    await createMessageCliProgram("root-chat").parseAsync(
      [
        "message",
        "thread",
        "reply",
        "--channel",
        "root-chat",
        "--account",
        "work",
        "--target",
        "room",
        "--thread-id",
        "001.002",
        "--reply-to",
        "005",
        "--message",
        "Hello",
        "--media",
        "file.txt",
        "--dry-run",
      ],
      { from: "user" },
    );
    expect(messageCliMocks.command.mock.calls.at(-1)?.[0]).toMatchObject({
      action: "send",
      accountId: "work",
      target: "room",
      threadId: "001.002",
      replyTo: "005",
      message: "Hello",
      mediaUrls: ["file.txt"],
    });
  });

  it("previews a batch of thread IDs unless --apply is explicit", async () => {
    const args = [
      "message",
      "thread",
      "import",
      "--channel",
      "topic-chat",
      "--account",
      "work",
      "--target",
      "room-1",
      "--topic",
      "77",
      "--topic",
      "88",
    ];
    for (const apply of [false, true]) {
      await createMessageCliProgram("topic-chat|plain-chat").parseAsync(
        apply ? [...args, "--apply"] : args,
        { from: "user" },
      );
      expect(messageCliMocks.command.mock.calls.at(-1)?.[0]).toMatchObject({
        channel: "topic-chat",
        accountId: "work",
        target: "room-1",
        action: "thread-list",
        threadImport: { entries: [{ id: "77" }, { id: "88" }], apply },
      });
    }
  });

  it("explains how to preview a thread import without invoking a dry run listing", async () => {
    await expect(
      createMessageCliProgram("topic-chat").parseAsync(
        [
          "message",
          "thread",
          "import",
          "--channel",
          "topic-chat",
          "--account",
          "work",
          "--target",
          "room-1",
          "--topic",
          "77",
          "--dry-run",
        ],
        { from: "user" },
      ),
    ).rejects.toThrow(/Omit both --apply and --dry-run to preview/);
    expect(messageCliMocks.command).not.toHaveBeenCalled();
  });

  it("preserves the inferred channel when a topic edit extracts the parent address", async () => {
    await createMessageCliProgram("topic-chat|plain-chat").parseAsync(
      [
        "message",
        "thread",
        "edit",
        "-t",
        "topic-chat:room-1:topic:77",
        "--thread-name",
        "Builds",
        "--dry-run",
      ],
      { from: "user" },
    );
    expect(messageCliMocks.command.mock.calls[0]?.[0]).toMatchObject({
      action: "topic-edit",
      channel: "topic-chat",
      target: "room-1",
      threadId: 77,
    });
  });

  it.each(["close", "reopen", "hide", "unhide"])(
    "keeps the full target for thread %s",
    async (command) => {
      await createMessageCliProgram("topic-chat").parseAsync(
        [
          "message",
          "thread",
          command,
          "--channel",
          "topic-chat",
          "--target",
          "room-1:topic:1",
          "--dry-run",
        ],
        { from: "user" },
      );
      expect(messageCliMocks.command.mock.calls[0]?.[0]).toMatchObject({
        action: `thread-${command}`,
        target: "room-1:topic:1",
        dryRun: true,
      });
    },
  );

  it.each([
    [["--target", "room-1", "--guild-id", "guild"], /Choose either --target or --guild-id/],
    [["--guild-id", "guild", "--page-token", "opaque"], /--page-token with --target/],
    [["--target", "room-1", "--channel-id", "chan"], /with --guild-id/],
    [["--target", "room-1", "--include-archived"], /with --guild-id/],
    [["--target", "room-1", "--before", "timestamp"], /with --guild-id/],
    [["--guild-id", "guild", "--before", "timestamp"], /--before with --include-archived/],
  ] as const)("rejects incompatible thread filters %j", async (options, error) => {
    await expect(
      createMessageCliProgram("topic-chat").parseAsync(
        ["message", "thread", "list", "--channel", "topic-chat", ...options],
        { from: "user" },
      ),
    ).rejects.toThrow(error);
    expect(messageCliMocks.command).not.toHaveBeenCalled();
  });

  it("preserves native archived thread paging", async () => {
    const before = "2026-04-01T00:00:00Z";
    await createMessageCliProgram("topic-chat").parseAsync(
      [
        "message",
        "thread",
        "list",
        "--channel",
        "topic-chat",
        "--guild-id",
        "guild",
        "--channel-id",
        "chan",
        "--include-archived",
        "--before",
        before,
      ],
      { from: "user" },
    );
    expect(messageCliMocks.command.mock.calls[0]?.[0]).toMatchObject({
      action: "thread-list",
      guildId: "guild",
      channelId: "chan",
      includeArchived: true,
      before,
    });
  });

  it("lists a single parent's known threads with a page token", async () => {
    await createMessageCliProgram("topic-chat").parseAsync(
      [
        "message",
        "thread",
        "list",
        "--channel",
        "topic-chat",
        "--target",
        "room-1",
        "--page-token",
        "opaque",
      ],
      { from: "user" },
    );
    expect(messageCliMocks.command.mock.calls[0]?.[0]).toMatchObject({
      action: "thread-list",
      channel: "topic-chat",
      target: "room-1",
      pageToken: "opaque",
    });
  });

  it("passes explicit icon removal and a rename to topic editing", async () => {
    await createMessageCliProgram("topic-chat").parseAsync(
      [
        "message",
        "thread",
        "edit",
        "--channel",
        "topic-chat",
        "-t",
        "room-1:topic:77",
        "--thread-name",
        "Builds",
        "--icon-custom-emoji-id",
        "",
        "--dry-run",
      ],
      { from: "user" },
    );
    expect(messageCliMocks.command.mock.calls[0]?.[0]).toMatchObject({
      action: "topic-edit",
      threadName: "Builds",
      iconCustomEmojiId: "",
    });
  });

  it.each([
    { target: "room-1:topic:77", expected: "telegram" },
    { target: "topic-chat:room-1:topic:77", expected: "topic-chat" },
    { target: "topic-chat:room-1:topic:77", expected: "topic-chat", channel: "topic-chat" },
  ])(
    "selects the channel from a cold registry before adapting a reply to $target via $channel",
    async ({ target, expected, channel }) => {
      const thirdParty = getChannelPlugin("topic-chat")!;
      const plugin = {
        ...createChannelTestPluginBase({ id: "telegram" }),
        outbound: createDirectOutboundTestAdapter({ channel: "telegram" }),
        actions: thirdParty.actions,
      };
      const plugins = expected === "telegram" ? [plugin] : [plugin, thirdParty];
      setActivePluginRegistry(createTestRegistry([]));
      const release = vi.fn(async () => {});
      const loader = await import("../../../plugins/loader.js");
      const inspection = vi
        .spyOn(loader, "acquirePluginRegistryForInspection")
        .mockResolvedValueOnce({
          registry: createTestRegistry(
            plugins.map((entry) => ({ pluginId: entry.id, source: "test", plugin: entry })),
          ),
          release,
        });
      try {
        await createMessageCliProgram(plugins.map((entry) => entry.id).join("|")).parseAsync(
          [
            "message",
            "thread",
            "reply",
            ...(channel ? ["--channel", channel] : []),
            "-t",
            target,
            "-m",
            "hello",
            "--media",
            "./diagram.png",
            "--account",
            "work",
            "--json",
            "--dry-run",
          ],
          { from: "user" },
        );
        expect(inspection).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledOnce();
        const call = messageCliMocks.command.mock.calls[0]?.[0];
        expect(call).toMatchObject({
          action: "send",
          channel: expected,
          accountId: "work",
          json: true,
          dryRun: true,
          target: expected === "topic-chat" ? "room-1" : target,
          mediaUrls: ["./diagram.png"],
        });
        expect(call).not.toHaveProperty("media");
      } finally {
        inspection.mockRestore();
      }
    },
  );

  it.each([
    ["topic-chat", "send"],
    ["plain-chat", "thread-reply"],
  ])("resolves %s replies to %s before dispatch", async (channel, action) => {
    const target = "room-1:topic:77";
    await createMessageCliProgram("topic-chat|plain-chat").parseAsync(
      [
        "message",
        "thread",
        "reply",
        "--channel",
        channel,
        "-t",
        target,
        "-m",
        "hello",
        "--dry-run",
      ],
      { from: "user" },
    );
    expect(messageCliMocks.command.mock.calls[0]?.[0]).toMatchObject({
      action,
      cliThreadAction: "thread-reply",
      channel,
      target,
      message: "hello",
      dryRun: true,
    });
  });

  it.each([
    [" topic-chat ", "room-1", "topic-create", true],
    [undefined, "topic-chat:room-1", "topic-create", false],
    ["plain-chat", "topic-chat:room-1", "thread-create", false],
    [undefined, "plain-chat:room-1", "thread-create", false],
    ["topic-chat", "plain-chat:room-1", "topic-create", false],
    ["plain-chat", "channel:123", "thread-create", true],
  ])(
    "routes channel %s and target %s to %s (message: %s)",
    async (channel, target, action, withMessage) => {
      await createMessageCliProgram("topic-chat|plain-chat").parseAsync(
        [
          "message",
          "thread",
          "create",
          ...(channel ? ["--channel", channel] : []),
          withMessage ? "-t" : "--target",
          target,
          "--thread-name",
          "Build Updates",
          ...(withMessage ? ["-m", "hello"] : []),
        ],
        { from: "user" },
      );
      const call = messageCliMocks.command.mock.calls[0]?.[0];
      const remapped = action === "topic-create";
      expect(call).toMatchObject({
        action,
        target,
        [remapped ? "name" : "threadName"]: "Build Updates",
      });
      expect(call?.channel).toBe(remapped ? "topic-chat" : "plain-chat");
      expect(call).not.toHaveProperty(remapped ? "threadName" : "name");
      if (withMessage) {
        expect(call?.message).toBe("hello");
      }
    },
  );
});
