/**
 * Boundary documentation for the exact-`NO_REPLY` send leak.
 *
 * A `message` tool send whose entire text payload was the literal
 * silent-reply control token `NO_REPLY` used to reach the channel plugin and
 * be delivered verbatim. `NO_REPLY` is a private final-answer token and must
 * never appear as a channel message; the send guard in
 * `message-tool-no-reply-guard.ts` refuses it before delivery.
 *
 * Plain sends are unaffected and act as the delivery control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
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

const sessionKey = "agent:main:workspace:direct:C12345678";

function createDeliveryFixture() {
  const received: Record<string, unknown>[] = [];
  registerMessageChannel({
    ...workspaceTestPlugin,
    actions: {
      describeMessageTool: () => ({ actions: ["send"] }),
      handleAction: async ({ params }) => {
        received.push(params as Record<string, unknown>);
        return jsonResult({ ok: true, messageId: "sent-1" });
      },
    },
  } satisfies ChannelPlugin);
  setRuntimeConfigSnapshot(workspaceConfig);
  const tool = createMessageTool({
    config: workspaceConfig,
    agentSessionKey: sessionKey,
    currentChannelProvider: "workspace",
    currentChannelId: "C12345678",
    currentMessagingTarget: "C12345678",
  });
  return { tool, received };
}

beforeEach(() => {
  stubMessageSecrets();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
});

describe("message tool exact NO_REPLY send at the channel boundary", () => {
  it("delivers an ordinary visible text send through the channel plugin", async () => {
    const { tool, received } = createDeliveryFixture();

    await tool.execute("ordinary-send", { action: "send", message: "Deploy finished." });

    expect(received).toEqual([expect.objectContaining({ message: "Deploy finished." })]);
  });

  it("refuses an exact NO_REPLY send instead of delivering it", async () => {
    const { tool, received } = createDeliveryFixture();

    const result = await tool.execute("control-token-send", {
      action: "send",
      message: "NO_REPLY",
    });

    expect(received).toEqual([]);
    expect(result.details).toMatchObject({
      status: "suppressed",
      reason: "no_reply_control_token",
    });
  });
});
