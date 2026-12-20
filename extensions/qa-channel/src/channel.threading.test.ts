import { describe, expect, it } from "vitest";
import { qaChannelPlugin } from "../api.js";
import { qaChannelSetupPlugin } from "./channel.setup.js";

describe("qa-channel thread delivery contracts", () => {
  it("advertises thread support during setup and runtime", () => {
    expect(qaChannelSetupPlugin.capabilities.threads).toBe(true);
    expect(qaChannelPlugin.capabilities.threads).toBe(true);
  });

  it.each<{
    name: string;
    currentMessageId?: string;
    replyToId?: string | null;
    explicit?: boolean;
    mode?: "off" | "first" | "all" | "batched";
    expected: { replyToId: string } | null;
  }>([
    {
      name: "implicit current inbound",
      currentMessageId: "queued-inbound",
      expected: { replyToId: "queued-inbound" },
    },
    {
      name: "all mode",
      currentMessageId: "queued-inbound",
      mode: "all",
      expected: { replyToId: "queued-inbound" },
    },
    { name: "first mode", currentMessageId: "queued-inbound", mode: "first", expected: null },
    {
      name: "explicit null opt-out",
      currentMessageId: "queued-inbound",
      replyToId: null,
      expected: null,
    },
    {
      name: "explicit target",
      currentMessageId: "queued-inbound",
      replyToId: "explicit-target",
      expected: null,
    },
    {
      name: "explicit intent without target",
      currentMessageId: "queued-inbound",
      explicit: true,
      expected: null,
    },
    { name: "missing inbound", expected: null },
  ])("preserves $name during queued reply resolution", (testCase) => {
    expect(
      qaChannelPlugin.threading?.resolveReplyTransport?.({
        cfg: {},
        currentMessageId: testCase.currentMessageId,
        replyToId: testCase.replyToId,
        replyToIsExplicit: testCase.explicit,
        ...(testCase.mode ? { replyDelivery: { replyToMode: testCase.mode } } : {}),
      }),
    ).toEqual(testCase.expected);
  });

  it.each([
    {
      name: "channel thread with shared-room ChatType",
      To: "thread:qa-room/thread-1",
      NativeChannelId: "qa-room",
      ChatType: "group",
      root: "channel:qa-room",
      bareTarget: "qa-room",
      bareMatches: true,
    },
    {
      name: "direct thread with a distinct native root",
      To: "thread:/v1/dm/qa-peer/thread-1",
      NativeChannelId: "native-peer",
      ChatType: "direct",
      root: "dm:native-peer",
      bareTarget: "native-peer",
      bareMatches: false,
    },
    {
      name: "group thread without native metadata",
      To: "thread:/v1/group/qa-room/thread-1",
      ChatType: "group",
      root: "group:qa-room",
      bareTarget: "qa-room",
      bareMatches: false,
    },
  ] as const)("keeps the typed root separate from $name", (testCase) => {
    const hasRepliedRef = { value: false };
    const context = qaChannelPlugin.threading?.buildToolContext?.({
      cfg: {},
      context: testCase,
      hasRepliedRef,
    });

    expect(context).toEqual({
      currentChannelId: testCase.root,
      currentChatType: testCase.ChatType,
      currentMessagingTarget: testCase.To,
      currentThreadTs: "thread-1",
      replyToMode: "all",
      hasRepliedRef,
    });
    expect(
      qaChannelPlugin.threading?.matchesToolContextTarget?.({
        target: testCase.root,
        toolContext: context!,
      }),
    ).toBe(true);
    expect(
      qaChannelPlugin.threading?.matchesToolContextTarget?.({
        target: testCase.bareTarget,
        toolContext: context!,
      }),
    ).toBe(testCase.bareMatches);
    expect(
      qaChannelPlugin.threading?.matchesToolContextTarget?.({
        target: "other-room",
        toolContext: context!,
      }),
    ).toBe(false);
    expect(
      qaChannelPlugin.threading?.resolveAutoThreadId?.({
        cfg: {},
        to: testCase.root,
        toolContext: context,
      }),
    ).toBe("thread-1");
  });

  it("keeps native source authority ahead of a divergent messaging target", () => {
    const toolContext = qaChannelPlugin.threading?.buildToolContext?.({
      cfg: {},
      context: {
        To: "thread:/v1/dm/other-peer/stale-thread",
        NativeChannelId: "native-peer",
        ChatType: "direct",
        MessageThreadId: "source-thread",
      },
    });
    for (const [target, matches, inherited] of [
      ["dm:native-peer", true, "source-thread"],
      ["thread:/v1/dm/native-peer/source-thread", true, undefined],
      ["thread:/v1/dm/native-peer/other-thread", false, undefined],
      ["dm:other-peer", false, undefined],
      ["thread:/v1/dm/other-peer/stale-thread", false, undefined],
      ["group:native-peer", false, undefined],
    ] as const) {
      expect
        .soft(
          qaChannelPlugin.threading?.matchesToolContextTarget?.({
            target,
            toolContext: toolContext!,
          }),
          target,
        )
        .toBe(matches);
      expect
        .soft(
          qaChannelPlugin.threading?.resolveAutoThreadId?.({ cfg: {}, to: target, toolContext }),
          target,
        )
        .toBe(inherited);
    }
  });

  it.each([
    ["thread:room", "channel:room"],
    ["channel:room", "thread:room"],
  ])("never infers a thread from malformed evidence (%s, %s)", (target, currentChannelId) => {
    const toolContext = { currentChannelId, currentThreadTs: "one" };
    const threading = qaChannelPlugin.threading;
    expect.soft(threading?.matchesToolContextTarget?.({ target, toolContext })).toBe(false);
    expect(threading?.resolveAutoThreadId?.({ cfg: {}, to: target, toolContext })).toBeUndefined();
  });

  it("inherits only with a current source and separate thread metadata", () => {
    for (const [toolContext, expected] of [
      [undefined, undefined],
      [{ currentThreadTs: "topic" }, undefined],
      [{ currentChannelId: "dm:peer" }, undefined],
      [
        { currentChannelId: "dm:peer", currentThreadTs: "topic", currentChannelProvider: "slack" },
        undefined,
      ],
      [
        {
          currentChannelId: "dm:peer",
          currentThreadTs: "topic",
          currentChannelProvider: "qa-channel",
        },
        "topic",
      ],
      [{ currentMessagingTarget: "thread:/v1/dm/peer/topic", currentThreadTs: "topic" }, "topic"],
      [{ currentChannelId: "peer", currentChatType: "direct", currentThreadTs: "topic" }, "topic"],
    ] as const) {
      expect
        .soft(
          qaChannelPlugin.threading?.resolveAutoThreadId?.({ cfg: {}, to: "dm:peer", toolContext }),
        )
        .toBe(expected);
    }
  });

  it("retains native-only context and explicit thread metadata when To is absent", () => {
    expect(
      qaChannelPlugin.threading?.buildToolContext?.({
        cfg: {},
        context: { NativeChannelId: "qa-peer", ChatType: "direct", MessageThreadId: "thread-1" },
      }),
    ).toMatchObject({
      currentChannelId: "qa-peer",
      currentChatType: "direct",
      currentMessagingTarget: undefined,
      currentThreadTs: "thread-1",
      replyToMode: "all",
    });
  });

  it.each([
    { target: "channel:room" },
    { target: "dm:room", threadId: "one" },
    { target: "thread:/v1/group/room/one" },
    { target: "thread:room/one", threadId: "two" },
  ])("rejects incomplete, non-channel or ambiguous reply addresses (%o)", (input) => {
    const reply = qaChannelPlugin.threading?.operations?.reply;
    expect(reply?.action).toBe("thread-reply");
    expect(() => reply?.resolveTarget(input)).toThrow(/thread:room|conflicts/u);
    expect(
      qaChannelPlugin.actions?.extractToolSend?.({
        args: { action: "thread-reply", ...input },
      }),
    ).toBeNull();
  });

  it.each(["send", "thread-reply"])("omits malformed addresses during %s tracking", (action) => {
    expect(
      qaChannelPlugin.actions?.extractToolSend?.({
        args: { action, target: "thread:room" },
      }),
    ).toBeNull();
  });

  it("skips stale QA binding addresses without guessing a parent", () => {
    const resolve = qaChannelPlugin.conversationBindings?.resolveConversationRef;
    for (const conversationId of ["thread:old-room", "thread:a/b/c", "thread:/v1/channel/a/%ZZ"]) {
      expect(resolve?.({ conversationId })).toBeNull();
      expect(() =>
        qaChannelPlugin.threading?.operations?.reply?.resolveTarget({ target: conversationId }),
      ).toThrow();
    }
  });

  it("binds split QA channel addresses with embedded separators", () => {
    const project = qaChannelPlugin.threading?.resolveCurrentChannelId;
    for (const action of ["thread-reply", "send"] as const) {
      const address = "thread:/v1/channel/a%2Fb/c%2Fd";
      expect(project?.({ action, to: "channel:a/b", threadId: "c/d" })).toBe(address);
      expect(
        qaChannelPlugin.conversationBindings?.resolveConversationRef?.({ conversationId: address }),
      ).toEqual({
        conversationId: address,
        parentConversationId: "channel:a/b",
      });
      expect(project?.({ action, to: "channel:a%2Fb", threadId: "one" })).toBe("thread:a%2Fb/one");
    }
  });

  it("projects split QA replies without recasting direct sends", () => {
    const project = qaChannelPlugin.threading?.resolveCurrentChannelId;
    const args = { to: "room", threadId: "one" };
    for (const to of ["room", "channel:room", "thread:room/one"]) {
      expect(project?.({ ...args, action: "thread-reply", to })).toBe("thread:room/one");
    }
    expect(project?.({ ...args, action: "send", to: "channel:room" })).toBe("thread:room/one");
    expect(project?.({ ...args, action: "send" })).toBeUndefined();
    expect(project?.(args)).toBeUndefined();
    for (const address of [
      { to: "channel:room", threadId: null },
      { to: "channel:room", threadId: " " },
      { to: "dm:room", threadId: "one" },
      { to: "group:room", threadId: "one" },
    ]) {
      expect(project?.({ ...address, action: "thread-reply" })).toBeUndefined();
    }
    expect(() => project?.({ ...args, to: "thread:room/two" })).toThrow("conflicts");
  });

  it("keeps a bare send destination direct and validates embedded thread IDs", () => {
    const extract = qaChannelPlugin.actions?.extractToolSend;
    expect(extract?.({ args: { action: "send", to: "peer" } })).toEqual({ to: "dm:peer" });
    const args = { action: "send", to: "thread:room/one" };
    expect(extract?.({ args })).toEqual({ to: "thread:room/one", threadId: "one" });
    expect(extract?.({ args: { ...args, threadId: "two" } })).toBeNull();
  });

  it.each([
    { channelId: "qa-room", threadId: "thread-1" },
    { channelId: "qa-room", to: "qa-room", threadId: "thread-1" },
    { to: "qa-room", channelId: "other", threadId: "thread-1" },
    { to: "qa-room", threadId: "thread-1" },
    { target: "channel:qa-room", threadId: "thread-1" },
    { target: "thread:qa-room/thread-1", channelId: "other", to: "stale" },
    { to: "thread:qa-room/thread-1" },
  ])("extracts thread replies with structured thread identity (%o)", (address) => {
    expect(
      qaChannelPlugin.actions?.extractToolSend?.({
        args: {
          action: "thread-reply",
          ...address,
          message: "hello thread",
        },
      }),
    ).toEqual({ to: "channel:qa-room", threadId: "thread-1" });
  });
});
