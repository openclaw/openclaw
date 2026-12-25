import { afterEach, expect, it, vi } from "vitest";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import {
  resolveAndApplyOutboundReplyToId as applyReply,
  resolveAndApplyOutboundThreadId as applyThread,
} from "./message-action-threading.js";

type ReplyContext = Parameters<typeof applyReply>[1];
const current = {
  currentChannelId: "channel:C123",
  currentMessageId: "msg-42",
  replyToMode: "all",
} as const;
const replyContext = { channel: "workspace", toolContext: current } satisfies ReplyContext;
const slackContext = {
  channel: "slack",
  toolContext: { ...current, currentChannelId: "D123", currentMessagingTarget: "user:U123" },
} satisfies ReplyContext;

it("skips auto-threading for an explicit null threadId", () => {
  const resolveAutoThreadId = vi.fn(() => "42");
  const toolContext = { currentChannelId: "forum:123", currentThreadTs: "42" };
  const context = { cfg: {}, to: "forum:123", toolContext, resolveAutoThreadId };
  expect(applyThread({ threadId: null }, context)).toBeUndefined();
  expect(resolveAutoThreadId).not.toHaveBeenCalled();
});

it("inherits replies for routable target aliases", () => {
  const params: Record<string, unknown> = { to: "user:U123" };
  expect(applyReply(params, slackContext)).toEqual({
    replyToId: "msg-42",
    source: "implicit",
    mode: "all",
  });
  expect(params.replyTo).toBe("msg-42");
});

it.each(["top-level", "cross-provider"])("does not inherit replies for %s sends", (mode) => {
  const params: Record<string, unknown> = {
    target: "channel:C123",
    topLevel: mode === "top-level",
  };
  const context =
    mode === "top-level"
      ? replyContext
      : {
          channel: "discord",
          toolContext: { ...current, currentChannelProvider: "slack" },
        };
  expect(applyReply(params, context)).toBeUndefined();
  expect(params.replyTo).toBeUndefined();
});

it.each(["batched", "first"] as const)("consumes %s reply mode once", (mode) => {
  const hasRepliedRef = { value: false };
  const batched = mode === "batched";
  const base = batched ? slackContext : replyContext;
  const matchesToolContextTarget = vi.fn(({ target }: { target: string }) => target === "U123");
  const context: ReplyContext = {
    ...base,
    toolContext: { ...base.toolContext, replyToMode: mode, hasRepliedRef },
    ...(batched ? { matchesToolContextTarget } : {}),
  };
  const params: Record<string, unknown> = batched ? { target: "U123" } : { replyTo: "explicit-1" };
  expect(applyReply(params, context)).toEqual(
    batched
      ? { replyToId: "msg-42", source: "implicit", mode: "first" }
      : { replyToId: "explicit-1", source: "explicit" },
  );
  if (batched) {
    expect(params.replyTo).toBe("msg-42");
  }
  expect(applyReply({ target: batched ? "U123" : "channel:C123" }, context)).toBeUndefined();
  expect(hasRepliedRef.value).toBe(true);
  if (batched) {
    expect(matchesToolContextTarget).toHaveBeenCalledTimes(2);
  }
});

afterEach(() => {
  setActivePluginRegistry(createTestRegistry());
});

it.each([
  {
    name: "a reply resolved to another chat despite the original alias",
    first: { target: "line:C123", to: "line:C999", replyTo: "msg-7" },
    next: "msg-42",
  },
  {
    name: "a post resolved to another chat despite the original alias",
    first: { target: "line:C123", to: "line:C999" },
    next: "msg-42",
  },
  { name: "a plain post to another chat", first: { target: "line:C999" }, next: "msg-42" },
  {
    name: "a reply in another chat",
    first: { target: "line:C999", replyTo: "msg-7" },
    next: "msg-42",
  },
  {
    name: "a reply on another channel",
    first: { target: "line:C123", replyTo: "msg-7" },
    channel: "telegram",
    next: "msg-42",
  },
  { name: "a reply without a target", first: { replyTo: "msg-7" }, next: undefined },
  { name: "a reply here", first: { target: "line:C123", replyTo: "msg-7" }, next: undefined },
  {
    name: "a reply here without the channel prefix",
    first: { target: "C123", replyTo: "msg-7" },
    next: undefined,
  },
  {
    name: "a reply here by channel name",
    first: { target: "ops", to: "line:C123", replyTo: "msg-7" },
    next: undefined,
  },
  {
    name: "a reply in another thread here",
    first: { target: "line:C123", threadId: "other", replyTo: "msg-7" },
    next: undefined,
  },
])("tracks the first reply after $name", ({ first, next, channel = "line" }) => {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "line",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({ id: "line" }),
          messaging: { normalizeTarget: (raw: string) => raw.replace(/^line:/, "") },
        },
      },
    ]),
  );
  for (const replyToMode of ["first", "batched"] as const) {
    const toolContext = {
      currentChannelProvider: "line" as const,
      currentChannelId: "line:C123",
      currentMessageId: "msg-42",
      replyToMode,
      hasRepliedRef: { value: false },
    };
    const outgoing = { ...first };
    applyReply(outgoing, { channel, toolContext });
    expect(outgoing).toEqual(first);
    const answer: Record<string, unknown> = {};
    applyReply(answer, { channel: "line", toolContext });
    expect(answer.replyTo).toBe(next);
  }
});
