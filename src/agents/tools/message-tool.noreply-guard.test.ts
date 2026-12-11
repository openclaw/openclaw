/**
 * Guard contract: an exact-`NO_REPLY` text send must be refused before any
 * channel delivery, while every send that carries visible content beyond the
 * control token still delivers.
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

function createGuardFixture() {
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

describe("message tool NO_REPLY control-token send guard", () => {
  it.each(["NO_REPLY", "no_reply", "No_Reply", " \nNO_REPLY\t "])(
    "refuses an exact %j send and returns a refusal result",
    async (message) => {
      const { tool, received } = createGuardFixture();

      const result = await tool.execute("control-token-send", { action: "send", message });

      expect(received).toEqual([]);
      expect(result.details).toMatchObject({
        status: "suppressed",
        reason: "no_reply_control_token",
      });
      expect(String((result.details as { message?: string }).message)).toMatch(/control token/i);
      expect(String((result.details as { message?: string }).message)).toMatch(/final answer/i);
    },
  );

  it("still delivers text that merely mentions the control token", async () => {
    const { tool, received } = createGuardFixture();

    await tool.execute("mention-send", {
      action: "send",
      message: "NO_REPLY is the silent token; the deploy is green.",
    });

    expect(received).toEqual([
      expect.objectContaining({ message: "NO_REPLY is the silent token; the deploy is green." }),
    ]);
  });

  it("still delivers text that merely ends with the control token", async () => {
    const { tool, received } = createGuardFixture();

    await tool.execute("trailing-send", { action: "send", message: "File's there.\nNO_REPLY" });

    expect(received).toEqual([expect.objectContaining({ message: "File's there.\nNO_REPLY" })]);
  });

  it("still delivers a send whose payload carries visible content beyond the token", async () => {
    const { tool, received } = createGuardFixture();

    await tool.execute("caption-send", {
      action: "send",
      message: "NO_REPLY",
      caption: "Photos attached separately.",
    });

    expect(received).toEqual([
      expect.objectContaining({
        message: "NO_REPLY",
        caption: "Photos attached separately.",
      }),
    ]);
  });

  it("keeps ordinary sends unaffected", async () => {
    const { tool, received } = createGuardFixture();

    const result = await tool.execute("ordinary-send", {
      action: "send",
      message: "Deploy finished.",
    });

    expect(received).toEqual([expect.objectContaining({ message: "Deploy finished." })]);
    expect(result.details).not.toMatchObject({ status: "suppressed" });
  });
});
