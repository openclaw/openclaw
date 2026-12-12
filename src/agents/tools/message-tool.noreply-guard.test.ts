import { afterEach, describe, expect, it, vi } from "vitest";
import * as decisionAudit from "../../audit/message-action-decision.js";
import { withGroupThreadTurn } from "../../auto-reply/group-thread-context.js";
import type { ChannelOutboundContext } from "../../channels/plugins/types.adapters.js";
import type {
  ChannelMessageActionAdapter,
  ChannelPlugin,
} from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runMessageAction } from "../../infra/outbound/message-action-runner.js";
import {
  directOutbound,
  workspaceConfig,
  workspaceTestPlugin,
} from "../../infra/outbound/message-action-runner.test-support.js";
import { sendMessage } from "../../infra/outbound/message.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  registerMessageChannel,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";

const ttsMocks = vi.hoisted(() => ({
  maybeApplyTtsToPayload: vi.fn(async (params: { payload: unknown }) => params.payload),
}));

// mock-isolation: Speech synthesis is the provider boundary; the test supplies its audio result.
vi.mock("../../tts/tts.runtime.js", () => ({
  maybeApplyTtsToPayload: ttsMocks.maybeApplyTtsToPayload,
}));

const posted: Array<{ text: string; mediaUrl?: string }> = [];
let duringPost: ((text: string) => Promise<unknown>) | undefined;
const post = async (ctx: ChannelOutboundContext) => {
  posted.push({ text: ctx.text, ...(ctx.mediaUrl ? { mediaUrl: ctx.mediaUrl } : {}) });
  const messageId = `posted-${posted.length}`;
  await duringPost?.(ctx.text);
  return { channel: "workspace", messageId };
};

// Core delivery: the channel's prepared payload reaches outbound preparation, then the transport.
function createWorkspaceMessageTool(
  config: OpenClawConfig = workspaceConfig,
  actions: Partial<ChannelMessageActionAdapter> = {},
) {
  stubMessageSecrets();
  registerMessageChannel({
    ...workspaceTestPlugin,
    actions: { describeMessageTool: () => ({ actions: ["send"] }), ...actions },
    outbound: { ...directOutbound, sendText: post, sendMedia: post },
  } satisfies ChannelPlugin);
  setRuntimeConfigSnapshot(config);
  return createMessageTool({
    config,
    agentSessionKey: "agent:main:workspace:direct:C12345678",
    currentChannelProvider: "workspace",
    currentChannelId: "C12345678",
    currentMessagingTarget: "C12345678",
  });
}

const REFUSAL = { status: "suppressed", reason: "no_reply_control_token" };

describe("message tool NO_REPLY refusal at the prepared payload", () => {
  afterEach(() => {
    posted.length = 0;
    duringPost = undefined;
    ttsMocks.maybeApplyTtsToPayload
      .mockReset()
      .mockImplementation(async (params: { payload: unknown }) => params.payload);
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
    resetPluginRuntimeStateForTest();
  });

  it("refuses the bare token with a decision receipt and posts ordinary text", async () => {
    const receipts = vi.spyOn(decisionAudit, "recordMessageActionDecision");
    const tool = createWorkspaceMessageTool();

    const refused = await tool.execute("control-token-send", {
      action: "send",
      message: "NO_REPLY",
    });
    await tool.execute("ordinary-send", { action: "send", message: "Deploy finished." });

    expect(refused.details).toMatchObject({ ...REFUSAL, message: expect.stringMatching(/final/) });
    expect(receipts).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "control-token-send",
        reasonCode: "message_suppressed_no_reply_control_token",
      }),
    );
    expect(posted).toEqual([{ text: "Deploy finished." }]);
  });

  it.each([
    ["the padded token", { message: " \nno_reply\t " }],
    ["a text alias", { text: "NO_REPLY" }],
    ["the caption fallback", { message: "", caption: "NO_REPLY" }],
    ["the token beside an ignored caption", { message: "NO_REPLY", caption: "Photos below." }],
    ["the token beside a blank location", { message: "NO_REPLY", location: "" }],
    ["the token beside a whitespace location", { message: "NO_REPLY", location: "   " }],
    [
      "the token beside a location the sender omits",
      { message: "NO_REPLY", location: { latitude: 48.858844, longitude: 2.294351 } },
    ],
  ])("refuses %s", async (_name, args) => {
    const tool = createWorkspaceMessageTool();

    const result = await tool.execute("token-send", { action: "send", ...args });

    expect(result.details).toEqual({ ...REFUSAL, message: expect.any(String) });
    expect(posted).toEqual([]);
  });

  const participant = { agentId: "main", name: "Reviewer" };
  const inGroupThread = <T>(run: () => Promise<T>) =>
    withGroupThreadTurn(
      {
        turn: { ...participant, round: 1, messageId: "inbound-1" },
        participant,
        formatReply: (text, agent) => `**${agent.name}**\n${text}`,
        recordReply: vi.fn(),
      },
      run,
    );

  it("refuses the token when a response prefix or group-thread label would decorate it", async () => {
    const tool = createWorkspaceMessageTool({
      ...workspaceConfig,
      messages: { responsePrefix: "[ops]" },
    });

    const prefixed = await tool.execute("prefixed", { action: "send", message: "NO_REPLY" });
    const labeled = await inGroupThread(() =>
      tool.execute("labeled", { action: "send", message: "NO_REPLY" }),
    );
    // The send strips directive tags, so the label decision must see the same text.
    const tagged = await inGroupThread(() =>
      tool.execute("labeled-tagged", { action: "send", message: "[[reply_to_current]] NO_REPLY" }),
    );
    // The send omits a location beside text, so it cannot keep a label on the token.
    const located = await inGroupThread(() =>
      tool.execute("labeled-location", {
        action: "send",
        message: "NO_REPLY",
        location: { latitude: 48.858844, longitude: 2.294351 },
      }),
    );
    await tool.execute("ordinary", { action: "send", message: "Deploy finished." });

    expect([prefixed.details, labeled.details, tagged.details, located.details]).toEqual([
      expect.objectContaining(REFUSAL),
      expect.objectContaining(REFUSAL),
      expect.objectContaining(REFUSAL),
      expect.objectContaining(REFUSAL),
    ]);
    expect(posted).toEqual([{ text: "[ops] Deploy finished." }]);
  });

  it("keeps the prefix and group-thread label on a token sent beside media", async () => {
    const tool = createWorkspaceMessageTool({
      ...workspaceConfig,
      messages: { responsePrefix: "[ops]" },
    });
    const media = "https://example.com/a.png";

    await tool.execute("prefixed-media", { action: "send", message: "NO_REPLY", media });
    await inGroupThread(() =>
      tool.execute("labeled-media", { action: "send", message: "NO_REPLY", media }),
    );
    await inGroupThread(() =>
      tool.execute("labeled-image", { action: "send", message: "NO_REPLY", image: media }),
    );

    expect(posted).toEqual([
      { text: "[ops] NO_REPLY", mediaUrl: media },
      { text: "[ops] **Reviewer**\nNO_REPLY", mediaUrl: media },
      { text: "[ops] **Reviewer**\nNO_REPLY", mediaUrl: media },
    ]);
  });

  it.each([
    ["text that mentions the token", { message: "NO_REPLY is the silent token; deploy is green." }],
    ["media", { media: "https://example.com/a.png" }],
    ["the token with media", { message: "NO_REPLY", media: "https://example.com/a.png" }],
    ["the token with the image alias", { message: "NO_REPLY", image: "https://example.com/a.png" }],
    [
      "the token with presentation",
      { message: "NO_REPLY", presentation: { blocks: [{ type: "text", text: "visible" }] } },
    ],
  ])("posts %s", async (_name, args) => {
    const tool = createWorkspaceMessageTool();

    const result = await tool.execute("delivered-send", { action: "send", ...args });

    expect(result.details).not.toMatchObject({ status: "suppressed" });
    expect(posted).toHaveLength(1);
  });

  it("leaves a send that the message tool did not author to its caller", async () => {
    createWorkspaceMessageTool();

    await runMessageAction({
      cfg: workspaceConfig,
      action: "send",
      params: { channel: "workspace", target: "C12345678", message: "NO_REPLY" },
    });

    expect(posted).toEqual([{ text: "NO_REPLY" }]);
  });

  it.each([
    [
      "another caller's send action",
      () =>
        runMessageAction({
          cfg: workspaceConfig,
          action: "send",
          params: { channel: "workspace", target: "C99999999", message: "NO_REPLY" },
        }),
    ],
    [
      "a direct core send",
      () =>
        sendMessage({
          cfg: workspaceConfig,
          channel: "workspace",
          to: "C99999999",
          content: "NO_REPLY",
          queuePolicy: "best_effort",
        }),
    ],
  ])("leaves %s started inside a message-tool send to its caller", async (_name, nestedSend) => {
    const tool = createWorkspaceMessageTool();
    duringPost = async (text) => (text === "Deploy finished." ? await nestedSend() : undefined);

    const result = await tool.execute("outer-send", {
      action: "send",
      message: "Deploy finished.",
    });

    expect(result.details).not.toMatchObject({ status: "suppressed" });
    expect(posted).toEqual([{ text: "Deploy finished." }, { text: "NO_REPLY" }]);
  });

  it("refuses the token when the channel's payload preparation sends something first", async () => {
    const independentSend = () =>
      sendMessage({
        cfg: workspaceConfig,
        channel: "workspace",
        to: "C99999999",
        content: "NO_REPLY",
        queuePolicy: "best_effort",
      });
    const tool = createWorkspaceMessageTool(workspaceConfig, {
      prepareSendPayload: async ({ payload }) => {
        await independentSend();
        return payload;
      },
    });

    const result = await tool.execute("outer-send", { action: "send", message: "NO_REPLY" });

    expect(result.details).toEqual({ ...REFUSAL, message: expect.any(String) });
    expect(posted).toEqual([{ text: "NO_REPLY" }]);
  });

  it("posts synthesized speech sent beside the token", async () => {
    ttsMocks.maybeApplyTtsToPayload.mockResolvedValueOnce({
      mediaUrl: "https://example.com/voice.ogg",
      audioAsVoice: true,
      spokenText: "hello there",
    });
    const tool = createWorkspaceMessageTool();

    const result = await tool.execute("voice-send", {
      action: "send",
      message: "NO_REPLY",
      voiceText: "hello there",
      asVoice: true,
    });

    expect(result.details).not.toMatchObject({ status: "suppressed" });
    expect(posted).toEqual([{ text: "", mediaUrl: "https://example.com/voice.ogg" }]);
  });
});
