import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createSandboxFsBridge } from "../agents/sandbox/fs-bridge.js";
import { createSandboxTestContext } from "../agents/sandbox/test-fixtures.js";
import { createMessageTool } from "../agents/tools/message-tool-execution.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import * as payloads from "../infra/outbound/payloads.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import * as gateway from "./call.js";
import {
  installGatewayTestHooks,
  setTestPluginRegistry,
  startServer,
  testState,
} from "./test-helpers.js";

installGatewayTestHooks();

it("delivers only the staged sandbox attachment through message.action", async () => {
  const channel = "sandboxchat";
  const config = { channels: { [channel]: { enabled: true } } };
  const workspaceDir = path.join(await fs.realpath(os.homedir()), "host-mirror");
  await fs.mkdir(workspaceDir);
  await fs.writeFile(path.join(workspaceDir, "chart.txt"), "synthetic chart");
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "test",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: "/sandbox",
    },
  });
  const bridge = createSandboxFsBridge({
    sandbox: {
      ...sandbox,
      backend: {
        runShellCommand: async () => ({
          stdout: Buffer.from("/sandbox/chart.txt\n"),
          stderr: Buffer.alloc(0),
          code: 0,
        }),
      },
    },
  });
  using readFile = vi.spyOn(bridge, "readFile");
  let deliveries = 0;
  let readableWithCaption = 0;
  let stale = 0;
  const plugin: ChannelPlugin = {
    ...createChannelTestPluginBase({
      id: channel,
      capabilities: { chatTypes: ["direct"], media: true },
      config: { isConfigured: () => true, resolveAccount: () => ({ enabled: true }) },
    }),
    messaging: { targetResolver: { looksLikeId: () => true } },
    actions: {
      describeMessageTool: () => ({ actions: ["send"] }),
      resolveExecutionMode: () => "gateway",
    },
    outbound: {
      deliveryMode: "direct",
      resolveTarget: ({ to }) => ({ ok: true, to: to ?? "recipient" }),
      sendText: async () => {
        deliveries++;
        return { channel, messageId: "text" };
      },
      sendMedia: async ({ text, mediaUrl }) => {
        deliveries++;
        if (
          !mediaUrl ||
          path.dirname(mediaUrl) !== path.join(os.homedir(), ".openclaw", "media", "outbound")
        ) {
          stale++;
          throw new Error("Unstaged attachment");
        }
        const bytes = await fs.readFile(mediaUrl, "utf8");
        if (text === "Caption" && bytes === "synthetic chart") {
          readableWithCaption++;
        }
        return { channel, messageId: "media" };
      },
    },
  };
  testState.channelsConfig = config.channels;
  setTestPluginRegistry(createTestRegistry([{ pluginId: channel, source: "test", plugin }]));
  const started = await startServer(undefined, { bind: "loopback" });
  try {
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", String(started.port));
    using rpc = vi.spyOn(gateway, "callGatewayLeastPrivilege");
    using plan = vi.spyOn(payloads, "createOutboundPayloadPlan");
    const tool = createMessageTool({
      config,
      sandboxRoot: workspaceDir,
      sandboxContainerWorkdir: "/sandbox",
      sandboxFsBridge: bridge,
      sandboxWorkspaceMediaReadAllowed: true,
    });
    for (const [label, marker, source] of [
      [
        "plain",
        "MEDIA: /sandbox/chart.txt",
        { attachments: [{ type: "file", path: "/sandbox/chart.txt", name: "chart.txt" }] },
      ],
      [
        "markdown",
        "**MEDIA: /sandbox/chart.txt**",
        { attachments: [{ type: "file", path: "/sandbox/chart.txt", name: "chart.txt" }] },
      ],
      ["relative", "MEDIA: ./chart.txt", { media: "./chart.txt" }],
    ] as const) {
      readFile.mockClear();
      rpc.mockClear();
      plan.mockClear();
      deliveries = readableWithCaption = stale = 0;
      const sent = await tool
        .execute(label, {
          action: "send",
          channel,
          target: "recipient",
          message: `Caption\n${marker}`,
          ...source,
        })
        .then(
          () => 1,
          () => 0,
        );
      const refs = plan.mock.results.flatMap((result) =>
        result.type === "return"
          ? [result.value.flatMap((entry) => entry.payload.mediaUrls ?? []).length]
          : [],
      );
      const trace = {
        reads: readFile.mock.calls.length,
        rpc: rpc.mock.calls.length,
        messageAction: rpc.mock.calls.filter(([call]) => call.method === "message.action").length,
        deliveries,
        readableWithCaption,
        stale,
        sent,
      };
      console.info(JSON.stringify({ [label]: { ...trace, refs } }));
      expect.soft(trace, label).toEqual({
        reads: 1,
        rpc: 1,
        messageAction: 1,
        deliveries: 1,
        readableWithCaption: 1,
        stale: 0,
        sent: 1,
      });
      expect.soft(Math.max(0, ...refs), label).toBe(1);
    }
  } finally {
    await started.server.close();
    started.envSnapshot.restore();
  }
}, 60_000);
