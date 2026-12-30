import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { parseControlParam } from "../../infra/outbound/message-action-params.js";
import {
  workspaceConfig,
  workspaceTestPlugin,
} from "../../infra/outbound/message-action-runner.test-support.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { resolveReplyCompletion, resolveReplyExpectation } from "../reply-completion.js";
import { jsonResult } from "./common.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  registerMessageChannel,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";

const handled: Array<Record<string, unknown>> = [];
const delivered: ReplyPayload[] = [];

const SUPPRESSED = { status: "suppressed", reason: "no_reply_control_token" };
const card = { blocks: [{ type: "text", text: "Build 42 passed." }] };
const embeds = [{ title: "Build 42" }];

const handlerChannel: ChannelPlugin = {
  ...workspaceTestPlugin,
  actions: {
    describeMessageTool: () => ({ actions: ["send"] }),
    handleAction: async ({ params }) => {
      handled.push({ ...params });
      return jsonResult({ ok: true, messageId: "sent-1" });
    },
  },
};

const cardChannel: ChannelPlugin = {
  ...workspaceTestPlugin,
  outbound: {
    deliveryMode: "direct",
    sendText: async ({ text }) => {
      delivered.push({ text });
      return { channel: "workspace", messageId: "sent-1" };
    },
    sendPayload: async ({ payload }) => {
      delivered.push(payload);
      return { channel: "workspace", messageId: "sent-1" };
    },
  },
  actions: {
    describeMessageTool: () => ({ actions: ["send"] }),
    prepareSendPayload: ({ ctx, payload }) => {
      const native = {
        ...(ctx.params.components ? { components: parseControlParam(ctx.params.components) } : {}),
        ...(ctx.params.embeds ? { embeds: ctx.params.embeds } : {}),
        ...(ctx.inboundEventKind === "room_event" ? { correlation: ctx.sessionKey } : {}),
      };
      return Object.keys(native).length > 0
        ? { ...payload, channelData: { workspace: native } }
        : payload;
    },
  },
};

function createWorkspaceMessageTool(
  plugin: ChannelPlugin = handlerChannel,
  options: Parameters<typeof createMessageTool>[0] = {
    currentChannelProvider: "workspace",
    currentChannelId: "C12345678",
    currentMessagingTarget: "C12345678",
  },
) {
  stubMessageSecrets();
  registerMessageChannel(plugin);
  setRuntimeConfigSnapshot(workspaceConfig);
  return createMessageTool({
    config: workspaceConfig,
    agentSessionKey: "agent:main:workspace:direct:C12345678",
    ...options,
  });
}

describe("message tool NO_REPLY send guard", () => {
  afterEach(() => {
    handled.length = 0;
    delivered.length = 0;
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
    resetPluginRuntimeStateForTest();
  });

  it.each([
    {
      run: "a private completion that owes a result",
      facts: { privateCompletion: true as const },
      silentOutcome: "missing",
      instruction: /if this turn must return a reply or result, finish with that/i,
    },
    {
      run: "an ordinary chat turn",
      facts: { trigger: "user" as const, messageChannel: "workspace" },
      silentOutcome: "silent",
      instruction: /if it may end silently, make NO_REPLY the entire final answer/i,
    },
  ])("tells $run how to finish after the refusal", async (row) => {
    const tool = createWorkspaceMessageTool();

    const result = await tool.execute("control-token-send", {
      action: "send",
      message: "NO_REPLY",
    });

    const expectation = resolveReplyExpectation(row.facts);
    expect(resolveReplyCompletion(expectation, "silent").outcome).toBe(row.silentOutcome);
    expect(result.details).toMatchObject({ message: expect.stringMatching(row.instruction) });
  });

  it.each([
    ["the message", { message: "NO_REPLY" }],
    ["the padded message", { message: " \nno_reply\t " }],
    ["the message behind a reply directive", { message: "[[reply_to_current]] NO_REPLY" }],
    ["a text alias", { text: "NO_REPLY" }],
    ["the caption fallback", { message: "", caption: "NO_REPLY" }],
    ["the message and a content alias", { message: "NO_REPLY", content: "NO_REPLY" }],
    ["the message beside a blank location", { message: "NO_REPLY", location: "   " }],
    ["the message beside empty JSON components", { message: "NO_REPLY", components: "{}" }],
    [
      "the message beside components the channel ignores",
      { message: "NO_REPLY", components: card },
    ],
    ["the message beside embeds the channel ignores", { message: "NO_REPLY", embeds }],
  ])("suppresses NO_REPLY sent as %s", async (_name, args) => {
    const tool = createWorkspaceMessageTool();

    const result = await tool.execute("guarded-send", { action: "send", ...args });

    expect(result.details).toMatchObject(SUPPRESSED);
    expect(handled).toEqual([]);
  });

  it("suppresses ignored components when routing picks the only configured channel", async () => {
    const tool = createWorkspaceMessageTool(handlerChannel, {});

    const result = await tool.execute("routed-send", {
      action: "send",
      target: "C12345678",
      message: "NO_REPLY",
      components: card,
    });

    expect(result.details).toMatchObject(SUPPRESSED);
    expect(handled).toEqual([]);
  });

  it.each([
    ["text beside the token message", { message: "NO_REPLY", text: "Deploy finished." }],
    ["content beside the token message", { message: "NO_REPLY", content: "Deploy finished." }],
    ["a message beside token text", { message: "Deploy finished.", text: "NO_REPLY" }],
    ["a message beside token content", { message: "Deploy finished.", content: "NO_REPLY" }],
  ])("hands the channel only the real text for %s", async (_name, args) => {
    const tool = createWorkspaceMessageTool();

    await tool.execute("mixed-send", { action: "send", ...args });

    expect(handled).toHaveLength(1);
    expect(handled[0]).toMatchObject({ message: "Deploy finished." });
    expect(Object.values(handled[0] ?? {})).not.toContain("NO_REPLY");
  });

  it.each([
    ["object components", { components: card }, { components: card }],
    ["JSON-stringified components", { components: JSON.stringify(card) }, { components: card }],
    ["embeds", { embeds }, { embeds }],
  ])("delivers %s without the token beside them", async (_name, args, workspace) => {
    const tool = createWorkspaceMessageTool(cardChannel);

    await tool.execute("card-send", { action: "send", message: "NO_REPLY", ...args });

    expect(delivered).toEqual([expect.objectContaining({ channelData: { workspace } })]);
    expect(delivered[0]?.text ?? "").toBe("");
  });

  it("does not count room-event correlation as content", async () => {
    const tool = createWorkspaceMessageTool(cardChannel, {
      currentChannelProvider: "workspace",
      currentChannelId: "C12345678",
      currentMessagingTarget: "C12345678",
      inboundEventKind: "room_event",
    });

    const result = await tool.execute("room-event-send", {
      action: "send",
      message: "NO_REPLY",
      card,
    });

    expect(result.details).toMatchObject(SUPPRESSED);
    expect(delivered).toEqual([]);
  });

  it.each([
    ["ordinary text", { message: "Deploy finished." }, { message: "Deploy finished." }],
    [
      "text that mentions NO_REPLY",
      { message: "NO_REPLY is the silent token; the deploy is green." },
      { message: "NO_REPLY is the silent token; the deploy is green." },
    ],
    [
      "media without the token caption",
      { message: "NO_REPLY", media: "https://example.com/a.png" },
      { message: "", media: "https://example.com/a.png" },
    ],
    [
      "the image alias without the token caption",
      { message: "NO_REPLY", image: "https://example.com/a.png" },
      { message: "", media: "https://example.com/a.png" },
    ],
    [
      "a location the token would have displaced",
      { message: "NO_REPLY", location: { latitude: 48.858844, longitude: 2.294351 } },
      { message: "", location: { latitude: 48.858844, longitude: 2.294351 } },
    ],
  ])("delivers %s", async (_name, args, expected) => {
    const tool = createWorkspaceMessageTool();

    await tool.execute("delivered-send", { action: "send", ...args });

    expect(handled).toEqual([expect.objectContaining(expected)]);
  });

  it.each([
    ["an inline buffer", { buffer: "aGVsbG8=", filename: "hello.txt" }],
    ["explicit speech", { voiceText: "hello there", asVoice: true }],
    ["presentation", { presentation: { blocks: [{ type: "text", text: "visible" }] } }],
  ])("keeps a NO_REPLY send that carries %s", async (_name, args) => {
    const tool = createWorkspaceMessageTool();

    const result = await tool.execute("content-send", {
      action: "send",
      dryRun: true,
      message: "NO_REPLY",
      ...args,
    });

    expect(result.details).toMatchObject({ dryRun: true });
  });
});
