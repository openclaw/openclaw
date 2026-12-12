import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as messageActionRunner from "../../infra/outbound/message-action-runner.js";
import { buildOutboundMediaLoadOptions } from "../../media/load-options.js";
import { loadWebMediaRaw } from "../../media/web-media.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import { createOpenClawTools } from "../openclaw-tools.js";
import { createMessageTool } from "./message-tool-execution.js";

const runMessageAction = messageActionRunner.runMessageAction;

beforeEach(() => {
  vi.spyOn(messageActionRunner, "runMessageAction").mockImplementation((input) =>
    runMessageAction({ ...input, skipQueue: true }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
  vi.unstubAllEnvs();
});

it.each([
  { name: "prepared full session", factory: true, configured: true, workspaceOnly: false },
  { name: "explicit full session", factory: false, configured: true, workspaceOnly: false },
  { name: "workspace session", factory: false, configured: false, workspaceOnly: true },
  { name: "configured fallback", factory: false, configured: true, workspaceOnly: undefined },
])("delivers send media using $name authority", async ({ factory, configured, workspaceOnly }) => {
  await withTempDir("message-session-send-", async (tempDir) => {
    const root = await fs.realpath(tempDir);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const workspace = path.join(root, "canonical");
    const sessionRoot = path.join(root, "session");
    const inputs = path.join(root, "state", "attachments", "subagents");
    const granted = path.join(inputs, "child");
    const outside = path.join(root, "project");
    await Promise.all([workspace, sessionRoot, outside].map((dir) => fs.mkdir(dir)));
    for (const dir of [workspace, sessionRoot, outside]) {
      await fs.writeFile(path.join(dir, "report.txt"), "generated project report");
    }
    const delivered: string[] = [];
    const channel = "sessionmedia" as ChannelPlugin["id"];
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({
        id: channel,
        capabilities: { chatTypes: ["direct"], media: true },
        config: { isConfigured: () => true, resolveAccount: () => ({ enabled: true }) },
      }),
      messaging: {
        normalizeTarget: (raw) => raw.trim() || undefined,
        targetResolver: { looksLikeId: () => true },
      },
      outbound: {
        deliveryMode: "direct",
        resolveTarget: ({ to }) => ({ ok: true, to: to ?? "recipient" }),
        sendText: async () => ({ channel, messageId: "text" }),
        sendMedia: async ({ mediaUrl, mediaAccess }) => {
          if (!mediaUrl) {
            throw new Error("Missing media URL");
          }
          const loaded = await loadWebMediaRaw(
            mediaUrl,
            buildOutboundMediaLoadOptions({ mediaAccess }),
          );
          delivered.push(loaded.buffer.toString());
          return { channel, messageId: "project-report" };
        },
      },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: channel, source: "test", plugin }]));
    const config: OpenClawConfig = {
      agents: { entries: { main: { workspace } } },
      channels: { sessionmedia: { enabled: true } },
      tools: { fs: { workspaceOnly: configured } },
    };
    const options = {
      config,
      agentId: "main",
      workspaceDir: workspace,
      conversationReadOrigin: "direct-operator" as const,
      ...(workspaceOnly === undefined
        ? {}
        : { fsPolicy: { workspaceOnly, root: sessionRoot, readOnlyRoots: [granted] } }),
    };
    const tool = factory
      ? createOpenClawTools({
          ...options,
          fsPolicy: undefined,
          agentDir: path.join(root, "agent"),
          sessionPermissionPolicy: { mode: "full", root: sessionRoot },
        }).find((candidate) => candidate.name === "message")
      : createMessageTool(options);
    if (!tool) {
      throw new Error("Message tool not registered");
    }
    const send = (dir: string) =>
      tool.execute("send-report", {
        action: "send",
        channel,
        target: "recipient",
        media: path.join(dir, "report.txt"),
      });
    if (workspaceOnly === false) {
      await send(outside);
      expect(delivered).toEqual(["generated project report"]);
    } else {
      await expect(send(outside)).rejects.toThrow(/not under an allowed directory/i);
      expect(delivered).toEqual([]);
    }
    if (workspaceOnly === true) {
      await send(sessionRoot);
      expect(delivered).toEqual(["generated project report"]);
      await expect(send(workspace)).rejects.toThrow(/not under an allowed directory/i);
      expect(delivered).toHaveLength(1);

      const sibling = path.join(inputs, "other-child");
      for (const dir of [granted, sibling]) {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, "report.txt"), "child input");
      }
      await expect(send(sibling)).rejects.toThrow(/not under an allowed directory/i);
      await send(granted);
      expect(delivered).toEqual(["generated project report", "child input"]);
    }
  });
});
