import { afterEach, describe, expect, it, vi } from "vitest";

const sendMessageSlackMock = vi.hoisted(() => vi.fn());

vi.mock("../extensions/slack/src/send.js", () => ({
  sendMessageSlack: (...args: unknown[]) => sendMessageSlackMock(...args),
}));

const { slackPlugin } = await import("../extensions/slack/api.js");
const { deliverOutboundPayloadsCore } = await import("../src/infra/outbound/deliver-core.js");
const { prepareOutboundPayloadBatch } = await import("../src/infra/outbound/deliver-prepare.js");
const { createEmptyPluginRegistry } = await import("../src/plugins/registry.js");
const { setActivePluginRegistry } = await import("../src/plugins/runtime.js");
const { createOutboundTestPlugin, createTestRegistry } =
  await import("../src/test-utils/channel-plugins.js");

const cfg = { channels: { slack: { botToken: "xoxb-test" } } };
const text = [
  "Ready.",
  '<minimax:tool_call><invoke name="exec">{"command":"printf </invoke>","note":"TAIL_SENTINEL"}</invoke></minimax:tool_call>',
  '<minimax:tool_call><invoke name="read" />The report is ready.</minimax:tool_call>',
  "Done.",
].join("\n");

afterEach(() => {
  sendMessageSlackMock.mockReset();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

describe("shipped Slack outbound delivery", () => {
  it("hides quoted MiniMax arguments and delivers prose after a self-closing invocation", async () => {
    sendMessageSlackMock.mockResolvedValue({ messageId: "m-minimax", channelId: "C123" });
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "slack",
          source: "test",
          plugin: createOutboundTestPlugin({ id: "slack", outbound: slackPlugin.outbound! }),
        },
      ]),
    );
    const params = { cfg, channel: "slack", to: "C123", payloads: [{ text }] };
    const preparedBatch = await prepareOutboundPayloadBatch(params);
    const results = await deliverOutboundPayloadsCore({ ...params, preparedBatch });

    expect(results).toHaveLength(1);
    const delivered = sendMessageSlackMock.mock.calls.map((call) => call[1]).join("\n");
    expect(delivered).toContain("Ready.");
    expect(delivered).toContain("The report is ready.");
    expect(delivered).toContain("Done.");
    expect(delivered).not.toContain("TAIL_SENTINEL");
    expect(delivered).not.toContain("</invoke>");
    expect(delivered).not.toContain("printf");
  });
});
