import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatType } from "../../channels/chat-type.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { MessageToolsConfig } from "../../config/types.tools.js";

type CrossContextConfig = NonNullable<MessageToolsConfig["crossContext"]>;

let applyCrossContextDecoration: typeof import("./outbound-policy.js").applyCrossContextDecoration;
let buildCrossContextDecoration: typeof import("./outbound-policy.js").buildCrossContextDecoration;
let enforceCrossContextPolicy: typeof import("./outbound-policy.js").enforceCrossContextPolicy;
let settleCrossContextReply: typeof import("./outbound-policy.js").settleCrossContextReply;

const mocks = vi.hoisted(() => ({
  getChannelPlugin: vi.fn<(channel: string) => Partial<ChannelPlugin> | undefined>((channel) => {
    if (channel === "slack") {
      return {
        threading: {
          matchesToolContextTarget: ({ target, toolContext }) =>
            target === "U123" && toolContext.currentMessagingTarget === "user:U123",
        },
      };
    }
    if (channel === "threadchat") {
      return {
        threading: { resolveCurrentChannelId: ({ to, threadId }) => String(threadId ?? to) },
      };
    }
    if (channel === "richchat") {
      return {
        messaging: {
          buildCrossContextPresentation: ({ originLabel, message }) => ({
            blocks: [
              ...(message.trim() ? [{ type: "text" as const, text: message }] : []),
              { type: "context" as const, text: `From ${originLabel}` },
            ],
          }),
        },
      };
    }
    return undefined;
  }),
  normalizeTargetForProvider: vi.fn((channel: string, raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return undefined;
    }
    return channel === "workspace" ? trimmed.replace(/^#/, "") : trimmed;
  }),
  lookupDirectoryDisplay: vi.fn(async ({ targetId }: { targetId: string }) =>
    targetId.replace(/^#/, ""),
  ),
  formatTargetDisplay: vi.fn(
    ({ target, display }: { target: string; display?: string }) => display ?? target,
  ),
}));

vi.mock("../../channels/plugins/index.js", () => ({
  getChannelPlugin: mocks.getChannelPlugin,
}));

vi.mock("./target-normalization.js", () => ({
  normalizeTargetForProvider: mocks.normalizeTargetForProvider,
}));

vi.mock("./target-resolver.js", () => ({
  formatTargetDisplay: mocks.formatTargetDisplay,
  lookupDirectoryDisplay: mocks.lookupDirectoryDisplay,
}));

function expectCrossContextPolicyResult(
  expected: "allow" | RegExp,
  params: Parameters<typeof enforceCrossContextPolicy>[0],
) {
  const run = () => enforceCrossContextPolicy(params);
  if (expected === "allow") {
    expect(run()).toBeUndefined();
    return;
  }
  expect(run).toThrow(expected);
}

describe("outbound policy helpers", () => {
  beforeAll(async () => {
    ({
      applyCrossContextDecoration,
      buildCrossContextDecoration,
      enforceCrossContextPolicy,
      settleCrossContextReply,
    } = await import("./outbound-policy.js"));
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { name: "default cross-provider access", provider: "webchat", expected: "allow" as const },
    {
      name: "explicit cross-provider denial",
      provider: "webchat",
      policy: { allowAcrossProviders: false },
      expected: /target provider/,
    },
    {
      name: "same-provider targetless context",
      provider: "discord",
      policy: { allowWithinProvider: false },
      expected: "allow" as const,
    },
  ])("preserves $name without a current target", ({ provider, policy, expected }) => {
    expectCrossContextPolicyResult(expected, {
      cfg: { tools: { message: { crossContext: policy } } },
      channel: "discord",
      action: "send",
      args: { to: "channel:123" },
      toolContext: { currentChannelProvider: provider },
    });
  });

  it("enforces the agent's cross-context policy", () => {
    expectCrossContextPolicyResult(/target="C999" while bound to "C123"/, {
      cfg: {
        agents: {
          entries: {
            sandbox: {
              tools: { message: { crossContext: { allowWithinProvider: false } } },
            },
          },
        },
      } as OpenClawConfig,
      channel: "workspace",
      action: "send",
      args: { to: "C999" },
      toolContext: { currentChannelId: "C123", currentChannelProvider: "workspace" },
      agentId: "sandbox",
    });
  });

  type ConfinementCase = {
    name: string;
    global?: CrossContextConfig;
    agent?: CrossContextConfig;
    channel?: string;
    chatType?: ChatType;
    expected: "allow" | RegExp;
  };
  const confined: CrossContextConfig = { confineChatTypes: ["group"] };

  it.each<ConfinementCase>([
    {
      name: "a confined group turn sending to another provider",
      global: { ...confined, allowAcrossProviders: true },
      channel: "other",
      expected: /target provider "other" while bound to "chat".*confineChatTypes/,
    },
    {
      name: "a direct turn when groups are confined",
      global: confined,
      chatType: "direct",
      expected: "allow",
    },
    {
      name: "an untyped turn when groups are confined",
      global: confined,
      chatType: undefined,
      expected: "allow",
    },
    {
      name: "an agent trying to lift the global confinement with []",
      global: confined,
      agent: { confineChatTypes: [] },
      expected: /confineChatTypes keeps group turns/,
    },
    {
      name: "a group turn when an agent adds direct to the global confinement",
      global: confined,
      agent: { confineChatTypes: ["direct"] },
      expected: /confineChatTypes keeps group turns/,
    },
    {
      name: "a direct turn when an agent adds direct to the global confinement",
      global: confined,
      agent: { confineChatTypes: ["direct"] },
      chatType: "direct",
      expected: /confineChatTypes keeps direct turns/,
    },
  ])("handles $name", ({ global, agent, channel = "chat", expected, ...rest }) => {
    expectCrossContextPolicyResult(expected, {
      cfg: {
        tools: { message: { crossContext: global } },
        agents: { entries: { main: { tools: { message: { crossContext: agent } } } } },
      },
      channel,
      action: "send",
      args: { to: "dm" },
      toolContext: {
        currentChannelProvider: "chat",
        currentChannelId: "room",
        currentChatType: "chatType" in rest ? rest.chatType : "group",
      },
      agentId: "main",
    });
  });

  it("allows a routable alias of the native current channel", () => {
    expect(() =>
      enforceCrossContextPolicy({
        channel: "slack",
        action: "send",
        args: { to: "U123" },
        toolContext: {
          currentChannelId: "D123",
          currentMessagingTarget: "user:U123",
          currentChannelProvider: "slack",
        },
        cfg: { tools: { message: { crossContext: { allowWithinProvider: false } } } },
      }),
    ).not.toThrow();
  });

  it.each(["edit", "thread-create", "sticker"] as const)(
    "does not reinterpret an ignored threadId for %s",
    (action) => {
      expectCrossContextPolicyResult("allow", {
        cfg: { tools: { message: { crossContext: { allowWithinProvider: false } } } },
        channel: "threadchat",
        action,
        args: { to: "T1", threadId: "T2" },
        toolContext: { currentChannelId: "T1", currentChannelProvider: "threadchat" },
      });
    },
  );

  it("keeps nested thread metadata within a channel without a conversation resolver", () => {
    expectCrossContextPolicyResult("allow", {
      cfg: { tools: { message: { crossContext: { allowWithinProvider: false } } } },
      channel: "workspace",
      action: "send",
      args: { to: "C1", threadId: "1700000000.000100" },
      toolContext: { currentChannelId: "C1", currentChannelProvider: "workspace" },
    });
  });

  it.each([
    { action: "react", args: { messageId: "M3" }, expected: /message="M3"/ },
    { action: "react", args: { messageId: "M2" }, expected: "allow" },
    { action: "unsend", args: { messageId: "M3" }, expected: /message="M3"/ },
    { action: "poll-vote", args: { messageId: "M2", pollId: "M3" }, expected: /message="M3"/ },
    { action: "react", args: { replyTo: "M3" }, expected: /message="M3"/ },
    { action: "react", args: { messageId: "M2", threadId: "C9" }, expected: /thread="C9"/ },
    { action: "react", args: { messageId: "M2", chatId: "C9" }, expected: /target="C9"/ },
    { action: "react", args: { messageId: "M2", roomId: "C9" }, expected: /target="C9"/ },
    {
      action: "react",
      args: { messageId: "M2", chatId: "C1", roomId: "C9" },
      expected: /target="C9"/,
    },
    { action: "react", args: { messageId: "M2", roomId: "C1" }, expected: "allow" },
    { action: "react", args: { postId: "M3" }, expected: /message="M3"/ },
    { action: "unpin", args: { pinnedMessageId: "M3" }, expected: /message="M3"/ },
    { action: "thread-reply", args: { messageId: "M3" }, expected: /reply to message="M3"/ },
  ] as const)("judges a thread turn's $action with $args", ({ action, args, expected }) => {
    const call = (crossContext: CrossContextConfig) => ({
      cfg: { tools: { message: { crossContext } } },
      channel: "workspace",
      action,
      args: { to: "C1", ...args },
      toolContext: {
        currentChannelId: "C1",
        currentChannelProvider: "workspace",
        currentChatType: "channel" as const,
        currentThreadTs: "M1",
        currentMessageId: "M2",
      },
    });
    expectCrossContextPolicyResult(expected, call({ confineChatTypes: ["channel"] }));
    expectCrossContextPolicyResult("allow", call({ allowWithinProvider: false }));
    expectCrossContextPolicyResult("allow", call({}));
  });

  it.each([
    { args: { replyTo: "M3" }, expected: /reply to message="M3"/ },
    { args: { replyTo: "M2" }, expected: undefined },
    { args: {}, expected: /needs threadId="M1"/ },
  ])("settles a thread turn's send with $args", ({ args, expected }) => {
    const settle = (crossContext: CrossContextConfig) => () =>
      settleCrossContextReply({
        cfg: { tools: { message: { crossContext } } },
        channel: "workspace",
        action: "send",
        args: { to: "C1", ...args },
        text: "probe",
        toolContext: {
          currentChannelId: "C1",
          currentChannelProvider: "workspace",
          currentChatType: "channel",
          currentThreadTs: "M1",
          currentMessageId: "M2",
        },
      });
    if (expected) {
      expect(settle({ confineChatTypes: ["channel"] })).toThrow(expected);
    } else {
      expect(settle({ confineChatTypes: ["channel"] })).not.toThrow();
    }
    expect(settle({ allowWithinProvider: false })).not.toThrow();
    expect(settle({})).not.toThrow();
  });

  it("uses presentation when available and preferred", async () => {
    const decoration = await buildCrossContextDecoration({
      cfg: { channels: { richchat: {} } } as OpenClawConfig,
      channel: "richchat",
      target: "123",
      toolContext: { currentChannelId: "C12345678", currentChannelProvider: "richchat" },
    });

    if (!decoration) {
      throw new Error("Expected cross-context decoration");
    }
    const applied = applyCrossContextDecoration({
      message: "hello",
      decoration,
      preferPresentation: true,
    });

    expect(applied.presentation?.blocks.length).toBeGreaterThan(0);
    expect(applied.message).toBe("hello");
  });
});
