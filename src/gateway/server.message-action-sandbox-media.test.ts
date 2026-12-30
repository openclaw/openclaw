import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createSandboxFsBridge } from "../agents/sandbox/fs-bridge.js";
import { createSandboxTestContext } from "../agents/sandbox/test-fixtures.js";
import { createMessageTool } from "../agents/tools/message-tool-execution.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import * as payloads from "../infra/outbound/payloads.js";
import { loadWebMedia } from "../media/web-media.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import * as gateway from "./call.js";
import {
  installGatewayTestHooks,
  setTestPluginRegistry,
  startServer,
  testState,
} from "./test-helpers.js";

installGatewayTestHooks();

it("delivers staged sandbox files and distinct home media through message.action", async () => {
  const channel = "sandboxchat";
  const config = { channels: { [channel]: { enabled: true } } };
  const home = os.homedir();
  vi.stubEnv("OPENCLAW_HOME", home);
  const stagedDir = path.join(home, ".openclaw", "media", "outbound");
  const workspaceDir = path.join(await fs.realpath(home), "host-mirror");
  await fs.mkdir(workspaceDir);
  await fs.mkdir(path.join(workspaceDir, "~"));
  const chart = "synthetic chart";
  const report = "%PDF-1.4\nsynthetic report\n%%EOF\n";
  const tildeReport = "%PDF-1.4\nsynthetic tilde report\n%%EOF\n";
  const homeReport = "%PDF-1.4\nsynthetic home report\n%%EOF\n";
  const atReport = "%PDF-1.4\nsynthetic literal at report\n%%EOF\n";
  const doubleAtReport = "%PDF-1.4\nsynthetic literal double at report\n%%EOF\n";
  await fs.writeFile(path.join(workspaceDir, "~", "report.pdf"), tildeReport);
  await fs.writeFile(path.join(home, "report.pdf"), homeReport);
  await fs.writeFile(path.join(workspaceDir, "chart.txt"), chart);
  await fs.writeFile(path.join(workspaceDir, "report.pdf"), report);
  await fs.writeFile(path.join(workspaceDir, "@report.pdf"), atReport);
  await fs.writeFile(path.join(workspaceDir, "@@report.pdf"), doubleAtReport);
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
        runShellCommand: async ({ args }) => ({
          stdout: Buffer.from(`${args?.[0]}\n`),
          stderr: Buffer.alloc(0),
          code: 0,
        }),
      },
    },
  });
  using readFile = vi.spyOn(bridge, "readFile");
  let expectedFiles: readonly string[] = [];
  let expectedCaption = "";
  let deliveries = 0;
  let readableWithCaption = 0;
  let stale = 0;
  let directReads = 0;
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
        const fromHome = deliveries === 2 && expectedFiles[1] === homeReport;
        const literalAt =
          deliveries === 2 && expectedFiles[1] === atReport
            ? "@report.pdf"
            : deliveries === 2 && expectedFiles[1] === doubleAtReport
              ? "@@report.pdf"
              : undefined;
        const direct = fromHome ? "~/report.pdf" : literalAt;
        if (!mediaUrl || (direct ? mediaUrl !== direct : path.dirname(mediaUrl) !== stagedDir)) {
          stale++;
          throw new Error("Unstaged attachment");
        }
        const bytes = direct
          ? (
              await loadWebMedia(mediaUrl, {
                workspaceDir,
                localRoots: [fromHome ? home : workspaceDir],
              })
            ).buffer.toString("utf8")
          : await fs.readFile(mediaUrl, "utf8");
        if (direct) {
          directReads++;
        }
        const caption = deliveries === 1 ? expectedCaption : "";
        if (text === caption && bytes === expectedFiles[deliveries - 1]) {
          readableWithCaption++;
        }
        return { channel, messageId: `media-${deliveries}` };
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
    for (const [label, marker, source, files = [chart], caption = "Caption"] of [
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
      ["relative-alias", "MEDIA: ./chart.txt", { media: "/sandbox/chart.txt" }],
      ["bare-relative-alias", "MEDIA: chart.txt", { media: "/sandbox/chart.txt" }],
      [
        "home-relative",
        "MEDIA: ~/report.pdf",
        { media: "/sandbox/~/report.pdf" },
        [tildeReport, homeReport],
      ],
      ["literal-tilde", "MEDIA: ./~/report.pdf", { media: "/sandbox/~/report.pdf" }, [tildeReport]],
      ["at-distinct", "MEDIA: @report.pdf", { media: "@report.pdf" }, [report, atReport]],
      [
        "double-at-distinct",
        "MEDIA: @@report.pdf",
        { media: "@@report.pdf" },
        [atReport, doubleAtReport],
      ],
      ["literal-at", "MEDIA: @report.pdf", { media: "/sandbox/@report.pdf" }, [atReport]],
      ["literal-dot-at", "MEDIA: ./@report.pdf", { media: "/sandbox/@report.pdf" }, [atReport]],
      [
        "list",
        'MEDIA: ["/sandbox/chart.txt", "/sandbox/report.pdf"]',
        { mediaUrls: ["/sandbox/chart.txt", "/sandbox/report.pdf"] },
        [chart, report],
      ],
      [
        "padded-list",
        'MEDIA: [" /sandbox/chart.txt", "/sandbox/report.pdf"]',
        { mediaUrls: ["/sandbox/chart.txt", "/sandbox/report.pdf"] },
        [chart, report],
      ],
      [
        "padded-backtick-list",
        "MEDIA: ` /sandbox/chart.txt /sandbox/report.pdf `",
        { mediaUrls: ["/sandbox/chart.txt", "/sandbox/report.pdf"] },
        [chart, report],
      ],
      [
        "unquoted-list",
        "MEDIA: /sandbox/chart.txt /sandbox/report.pdf",
        { mediaUrls: ["/sandbox/chart.txt", "/sandbox/report.pdf"] },
        [chart, report],
      ],
      ["single-item-array", 'MEDIA: ["/sandbox/chart.txt"]', { media: "/sandbox/chart.txt" }],
      [
        "unused-caption",
        "MEDIA: /sandbox/chart.txt",
        { media: "/sandbox/chart.txt", caption: "Unused caption" },
        [chart],
        "",
      ],
    ] as const) {
      expectedFiles = files;
      expectedCaption = caption;
      readFile.mockClear();
      rpc.mockClear();
      plan.mockClear();
      deliveries = readableWithCaption = stale = directReads = 0;
      const sent = await tool
        .execute(label, {
          action: "send",
          channel,
          target: "recipient",
          message: caption ? `${caption}\n${marker}` : marker,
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
        directReads,
        stale,
        sent,
      };
      const originalPaths = [
        ...new Set(
          plan.mock.results.flatMap((result) =>
            result.type === "return"
              ? result.value
                  .flatMap((entry) => entry.payload.mediaUrls ?? [])
                  .filter((url) => url.startsWith("/sandbox/"))
              : [],
          ),
        ),
      ];
      console.info(JSON.stringify({ [label]: { ...trace, refs, originalPaths } }));
      expect.soft(originalPaths, label).toEqual([]);
      expect.soft(trace, label).toEqual({
        reads: "mediaUrls" in source ? source.mediaUrls.length : 1,
        rpc: 1,
        messageAction: 1,
        deliveries: files.length,
        readableWithCaption: files.length,
        directReads: ["home-relative", "at-distinct", "double-at-distinct"].includes(label) ? 1 : 0,
        stale: 0,
        sent: 1,
      });
      expect.soft(Math.max(0, ...refs), label).toBe(files.length);
    }
  } finally {
    await started.server.close();
    started.envSnapshot.restore();
  }
}, 60_000);
