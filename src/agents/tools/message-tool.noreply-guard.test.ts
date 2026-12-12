import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  workspaceConfig,
  workspaceTestPlugin,
} from "../../infra/outbound/message-action-runner.test-support.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { jsonResult } from "./common.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  registerMessageChannel,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";
import { isNoReplyOnlyTextSendPayload } from "./message-tool-no-reply-guard.js";

describe("isNoReplyOnlyTextSendPayload", () => {
  it.each([{ message: "NO_REPLY" }, { message: " \nno_reply\t " }, { caption: "NO_REPLY" }])(
    "refuses %j",
    (params) => {
      expect(isNoReplyOnlyTextSendPayload(params)).toBe(true);
    },
  );

  it.each([
    { message: "NO_REPLY is the silent token; the deploy is green." },
    { message: "File's there.\nNO_REPLY" },
    { message: "   " },
    { message: "NO_REPLY", caption: "Photos attached separately." },
    { message: "NO_REPLY", media: "https://example.com/a.png" },
    { message: "NO_REPLY", mediaUrls: ["https://example.com/a.png"] },
    { message: "NO_REPLY", attachments: [{ media: "a.png" }] },
    { message: "NO_REPLY", buffer: "aGVsbG8=" },
    { message: "NO_REPLY", presentation: { blocks: [{ type: "text", text: "visible" }] } },
    { message: "NO_REPLY", interactive: { blocks: [{ type: "text", text: "visible" }] } },
    { message: "NO_REPLY", location: { latitude: 48.858844, longitude: 2.294351 } },
  ])("passes %j through", (params) => {
    expect(isNoReplyOnlyTextSendPayload(params)).toBe(false);
  });
});

describe("message tool send boundary", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
    resetPluginRuntimeStateForTest();
  });

  it("refuses an exact NO_REPLY send before the channel plugin and delivers an ordinary send", async () => {
    stubMessageSecrets();
    const received: unknown[] = [];
    registerMessageChannel({
      ...workspaceTestPlugin,
      actions: {
        describeMessageTool: () => ({ actions: ["send"] }),
        handleAction: async ({ params }) => {
          received.push(params);
          return jsonResult({ ok: true, messageId: "sent-1" });
        },
      },
    } satisfies ChannelPlugin);
    setRuntimeConfigSnapshot(workspaceConfig);
    const tool = createMessageTool({
      config: workspaceConfig,
      agentSessionKey: "agent:main:workspace:direct:C12345678",
      currentChannelProvider: "workspace",
      currentChannelId: "C12345678",
      currentMessagingTarget: "C12345678",
    });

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
});
