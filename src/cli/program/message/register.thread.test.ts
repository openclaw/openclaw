import { beforeEach, describe, expect, it, vi } from "vitest";
import { getChannelPlugin } from "../../../channels/plugins/index.js";
import * as selection from "../../../infra/outbound/channel-selection.js";
import { setActivePluginRegistry } from "../../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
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
            actions: {
              resolveCliActionRequest: ({ action, args }: ActionRequest) => {
                if (action === "thread-reply") {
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
      ]),
    );
    messageCliMocks.command.mockClear();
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

  it("selects the configured channel before adapting replies and normalizes attachment paths", async () => {
    const plugin = getChannelPlugin("topic-chat");
    if (!plugin) {
      throw new Error("missing test plugin");
    }
    const select = vi
      .spyOn(selection, "resolveMessageChannelSelection")
      .mockResolvedValueOnce({ channel: plugin.id, plugin });
    try {
      await createMessageCliProgram("topic-chat").parseAsync(
        [
          "message",
          "thread",
          "reply",
          "-t",
          "room-1:topic:77",
          "-m",
          "hello",
          "--media",
          "./diagram.png",
          "--dry-run",
        ],
        { from: "user" },
      );
      const call = messageCliMocks.command.mock.calls[0]?.[0];
      expect(call).toMatchObject({
        action: "send",
        channel: plugin.id,
        mediaUrls: ["./diagram.png"],
      });
      expect(call).not.toHaveProperty("media");
    } finally {
      select.mockRestore();
    }
  });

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
      expect(call?.channel).toBe(channel);
      expect(call).not.toHaveProperty(remapped ? "threadName" : "name");
      if (withMessage) {
        expect(call?.message).toBe("hello");
      }
    },
  );
});
