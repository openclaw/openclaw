import { afterEach, describe, expect, it, vi } from "vitest";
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

const handled: Array<Record<string, unknown>> = [];

async function send(args: Record<string, unknown>, action = "send") {
  stubMessageSecrets();
  registerMessageChannel({
    ...workspaceTestPlugin,
    actions: {
      describeMessageTool: () => ({ actions: ["send"] }),
      handleAction: async ({ params }) => {
        handled.push({ ...params });
        return jsonResult({ ok: true, messageId: "sent-1" });
      },
    },
  });
  setRuntimeConfigSnapshot(workspaceConfig);
  const tool = createMessageTool({
    config: workspaceConfig,
    agentSessionKey: "agent:main:workspace:direct:C12345678",
    currentChannelProvider: "workspace",
    currentChannelId: "C12345678",
    currentMessagingTarget: "C12345678",
  });
  return await tool.execute("send", { action, ...args });
}

describe("message tool sends of NO_REPLY", () => {
  afterEach(() => {
    handled.length = 0;
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
    resetPluginRuntimeStateForTest();
  });

  it.each([
    { message: "NO_REPLY" },
    { message: " \nno_reply\t " },
    { message: "[[reply_to_current]] NO_REPLY" },
    { text: "NO_REPLY" },
    { message: "NO_REPLY", content: "NO_REPLY" },
    { message: "NO_REPLY", text: "Deploy finished." },
    { message: "Deploy finished.", content: "NO_REPLY" },
    { message: "NO_REPLY", media: "https://example.com/a.png" },
    { message: "NO_REPLY", components: { blocks: [{ type: "text", text: "Build 42" }] } },
  ])("posts nothing for %j", async (args) => {
    const result = await send(args);

    expect(result.details).toMatchObject({
      status: "suppressed",
      reason: "no_reply_control_token",
    });
    expect(handled).toEqual([]);
  });

  it("posts nothing for a broadcast", async () => {
    const result = await send(
      { message: "NO_REPLY", targets: ["C12345678", "C87654321"] },
      "broadcast",
    );

    expect(result.details).toMatchObject({ reason: "no_reply_control_token" });
    expect(handled).toEqual([]);
  });

  it("sends text that only mentions NO_REPLY", async () => {
    await send({ message: "NO_REPLY ends a turn." });

    expect(handled).toEqual([expect.objectContaining({ message: "NO_REPLY ends a turn." })]);
  });
});
