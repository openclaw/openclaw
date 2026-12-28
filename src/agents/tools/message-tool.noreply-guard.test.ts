import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChannelMessageToolDiscovery,
  ChannelPlugin,
} from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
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

const received: Array<Record<string, unknown>> = [];

const describeSend = (): ChannelMessageToolDiscovery => ({ actions: ["send"] });
const describeSendWithComponents = (): ChannelMessageToolDiscovery => ({
  actions: ["send"],
  schema: {
    actions: ["send"],
    properties: { components: Type.Optional(Type.Object({}, { additionalProperties: true })) },
  },
});

function createWorkspaceMessageTool(describeMessageTool = describeSend) {
  stubMessageSecrets();
  registerMessageChannel({
    ...workspaceTestPlugin,
    actions: {
      describeMessageTool,
      handleAction: async ({ params }) => {
        received.push(params);
        return jsonResult({ ok: true, messageId: "sent-1" });
      },
    },
  } satisfies ChannelPlugin);
  setRuntimeConfigSnapshot(workspaceConfig);
  return createMessageTool({
    config: workspaceConfig,
    agentSessionKey: "agent:main:workspace:direct:C12345678",
    currentChannelProvider: "workspace",
    currentChannelId: "C12345678",
    currentMessagingTarget: "C12345678",
  });
}

describe("message tool NO_REPLY send guard", () => {
  afterEach(() => {
    received.length = 0;
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
    resetPluginRuntimeStateForTest();
  });

  it("refuses an exact NO_REPLY send before the channel plugin and delivers an ordinary send", async () => {
    const tool = createWorkspaceMessageTool();

    const refused = await tool.execute("control-token-send", {
      action: "send",
      message: "NO_REPLY",
    });
    await tool.execute("ordinary-send", { action: "send", message: "Deploy finished." });

    expect(refused.details).toMatchObject({
      status: "suppressed",
      reason: "no_reply_control_token",
      message: expect.stringMatching(/final answer/i),
    });
    expect(received).toEqual([expect.objectContaining({ message: "Deploy finished." })]);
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
    ["the padded message", { message: " \nno_reply\t " }],
    ["a text alias", { text: "NO_REPLY" }],
    ["the caption fallback", { message: "", caption: "NO_REPLY" }],
    [
      "the message beside an ignored caption",
      { message: "NO_REPLY", caption: "Photos attached separately." },
    ],
    ["the message beside a token-only content alias", { message: "NO_REPLY", content: "NO_REPLY" }],
    ["the message beside a blank location", { message: "NO_REPLY", location: "" }],
    ["the message beside a whitespace location", { message: "NO_REPLY", location: "   " }],
    [
      "the message beside components that are not JSON",
      { message: "NO_REPLY", components: "none" },
    ],
    ["the message beside empty JSON components", { message: "NO_REPLY", components: "{}" }],
    [
      "the message beside a location the sender omits",
      { message: "NO_REPLY", location: { latitude: 48.858844, longitude: 2.294351 } },
    ],
  ])("suppresses NO_REPLY sent as %s", async (_name, args) => {
    const tool = createWorkspaceMessageTool();

    const result = await tool.execute("guarded-send", { action: "send", ...args });

    expect(result.details).toMatchObject({
      status: "suppressed",
      reason: "no_reply_control_token",
    });
    expect(received).toEqual([]);
  });

  const card = { blocks: [{ type: "text", text: "Build 42 passed." }] };

  it.each([
    ["object", card],
    ["JSON-stringified", JSON.stringify(card)],
  ])(
    "suppresses NO_REPLY with %s components the selected channel does not declare",
    async (_name, components) => {
      const tool = createWorkspaceMessageTool();

      const result = await tool.execute("ignored-components", {
        action: "send",
        message: "NO_REPLY",
        components,
      });

      expect(result.details).toMatchObject({
        status: "suppressed",
        reason: "no_reply_control_token",
      });
      expect(received).toEqual([]);
    },
  );

  it.each([
    ["object", card],
    ["JSON-stringified", JSON.stringify(card)],
  ])(
    "delivers NO_REPLY with %s components the selected channel declares",
    async (_name, components) => {
      const tool = createWorkspaceMessageTool(describeSendWithComponents);

      const result = await tool.execute("declared-components", {
        action: "send",
        dryRun: true,
        message: "NO_REPLY",
        components,
      });

      expect(result.details).not.toMatchObject({ status: "suppressed" });
      expect(result.details).toMatchObject({ dryRun: true });
    },
  );

  it("leaves components to the sender when the channel does not describe its send action", async () => {
    const tool = createWorkspaceMessageTool(() => ({ actions: [], schema: null }));

    const result = await tool.execute("undescribed-components", {
      action: "send",
      dryRun: true,
      message: "NO_REPLY",
      components: card,
    });

    expect(result.details).not.toMatchObject({ status: "suppressed" });
  });

  it.each([
    ["ordinary text", { message: "Deploy finished." }],
    [
      "text that mentions NO_REPLY",
      { message: "NO_REPLY is the silent token; the deploy is green." },
    ],
    ["media", { media: "https://example.com/a.png" }],
    ["NO_REPLY with media", { message: "NO_REPLY", media: "https://example.com/a.png" }],
    ["NO_REPLY with the image alias", { message: "NO_REPLY", image: "https://example.com/a.png" }],
    ["NO_REPLY with an inline buffer", { message: "NO_REPLY", buffer: "aGVsbG8=" }],
    [
      "NO_REPLY with explicit speech",
      { message: "NO_REPLY", voiceText: "hello there", asVoice: true },
    ],
    [
      "NO_REPLY with presentation",
      { message: "NO_REPLY", presentation: { blocks: [{ type: "text", text: "visible" }] } },
    ],
    ["NO_REPLY with Discord embeds", { message: "NO_REPLY", embeds: [{ title: "Build 42" }] }],
    // Known limit: the guard leaves these to the channel. Telegram sends content and Feishu
    // text, but channels that read message first (Discord, Google Chat, core-built sends) post
    // the token.
    ["NO_REPLY with real content", { message: "NO_REPLY", content: "Deploy finished." }],
    ["NO_REPLY with real text", { message: "NO_REPLY", text: "Deploy finished." }],
  ])("delivers %s", async (_name, args) => {
    const tool = createWorkspaceMessageTool();

    const result = await tool.execute("delivered-send", { action: "send", dryRun: true, ...args });

    expect(result.details).not.toMatchObject({ status: "suppressed" });
    expect(result.details).toMatchObject({ dryRun: true });
  });
});
