import { describe, expect, it } from "vitest";
import { createChannelConfigUiHints } from "./channel-config-ui-hints.js";

describe("channel config UI hint helpers", () => {
  it("builds canonical and legacy DM policy hints", () => {
    expect(
      createChannelConfigUiHints({
        channelLabel: "Example",
        dmPolicy: { channelKey: "example", includeLegacyNestedPolicy: true },
      }),
    ).toEqual({
      "dm.policy": {
        label: "Example DM Policy",
        help: 'Direct message access control ("pairing" recommended). "open" requires channels.example.allowFrom=["*"] (legacy: channels.example.dm.allowFrom).',
      },
      dmPolicy: {
        label: "Example DM Policy",
        help: 'Direct message access control ("pairing" recommended). "open" requires channels.example.allowFrom=["*"].',
      },
    });
  });

  it("builds the shared progress hint group", () => {
    const hints = createChannelConfigUiHints({ channelLabel: "Example", progress: {} });
    expect(Object.keys(hints)).toEqual([
      "streaming.progress.label",
      "streaming.progress.labels",
      "streaming.progress.maxLines",
      "streaming.progress.maxLineChars",
      "streaming.progress.toolProgress",
      "streaming.progress.commandText",
    ]);
    expect(hints["streaming.progress.label"]?.label).toBe("Example Progress Label");
  });

  it("builds the shared streaming hint group", () => {
    const hints = createChannelConfigUiHints({
      channelLabel: "Example",
      streaming: {
        "": "Root help",
        "block.enabled": "Block help",
        nativeTransport: "Native help",
      },
    });
    expect(hints).toEqual({
      streaming: { label: "Example Streaming Mode", help: "Root help" },
      "streaming.block.enabled": {
        label: "Example Block Streaming Enabled",
        help: "Block help",
      },
      "streaming.nativeTransport": {
        label: "Example Native Streaming",
        help: "Native help",
      },
    });
  });

  it("builds the shared implicit mention hint group", () => {
    const hints = createChannelConfigUiHints({
      channelLabel: "Example",
      implicitMentions: true,
    });
    expect(Object.keys(hints)).toEqual([
      "implicitMentions",
      "implicitMentions.replyToBot",
      "implicitMentions.quotedBot",
      "implicitMentions.threadParticipation",
    ]);
    expect(hints["implicitMentions.threadParticipation"]?.label).toBe(
      "Example Thread Participation",
    );
  });

  it("builds the shared botLoopProtection hint group with default and custom nouns", () => {
    const defaultHints = createChannelConfigUiHints({
      channelLabel: "Example",
      botLoopProtection: true,
    });
    expect(Object.keys(defaultHints)).toEqual([
      "botLoopProtection",
      "botLoopProtection.enabled",
      "botLoopProtection.maxEventsPerWindow",
      "botLoopProtection.windowSeconds",
      "botLoopProtection.cooldownSeconds",
    ]);
    expect(defaultHints.botLoopProtection).toEqual({
      label: "Example Bot Loop Protection",
      help: "Sliding-window guard for Example bot-to-bot loops. Default is enabled whenever allowBots lets bot messages reach dispatch.",
    });

    const customHints = createChannelConfigUiHints({
      channelLabel: "Matrix",
      botLoopProtection: {
        itemNoun: "posts",
        botDescriptor: "configured bot",
        loopDescriptor: "accepted Matrix configured-bot loops",
      },
    });
    expect(customHints.botLoopProtection?.help).toBe(
      "Sliding-window guard for accepted Matrix configured-bot loops. Default is enabled whenever allowBots lets configured bot posts reach dispatch.",
    );
    expect(customHints["botLoopProtection.enabled"]?.help).toBe(
      'Enable the bot-pair loop guard. Defaults to true when allowBots is true or "mentions", and false when configured bot posts are ignored.',
    );
    expect(customHints["botLoopProtection.maxEventsPerWindow"]?.help).toBe(
      "Maximum accepted bot-pair posts within the sliding window before suppression starts. Default: 20.",
    );
  });
});
