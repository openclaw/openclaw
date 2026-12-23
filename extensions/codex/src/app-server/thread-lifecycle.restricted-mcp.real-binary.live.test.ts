import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordCodexTurnForkSettings } from "./client-fork-settings.js";
import { resolveCodexAppServerRuntimeOptions } from "./config.js";
import { setManagedCodexPluginRoot } from "./managed-binary.js";
import { createIsolatedCodexAppServerClient } from "./shared-client.js";
import { CodexSideQuestionFork } from "./side-question-fork.js";
import {
  createParams,
  resetThreadLifecycleTestFixtures,
  startOrResumeThread,
} from "./thread-lifecycle.test-fixtures.js";
import { attestCodexRestrictedToolSurfaceMcpServersDisabled } from "./thread-requests.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

const LIVE =
  process.env.OPENCLAW_LIVE_TEST === "1" && process.env.OPENCLAW_LIVE_CODEX_RESTRICTED_MCP === "1";
const describeLive = LIVE ? describe : describe.skip;

describeLive("Codex restricted MCP real-binary lifecycle", () => {
  beforeEach(() => {
    setManagedCodexPluginRoot(fileURLToPath(new URL("../../", import.meta.url)));
  });

  afterEach(() => {
    resetThreadLifecycleTestFixtures();
    setManagedCodexPluginRoot(undefined);
  });

  it.each([
    { timing: "before", restricted: true },
    { timing: "after", restricted: true },
    { timing: "after", restricted: false },
  ])(
    "disables $timing MCP with restricted parent=$restricted",
    async ({ timing, restricted }) => {
      await withTempDir("openclaw-codex-restricted-mcp-", async (root) => {
        const agentDir = path.join(root, "agent");
        const workspace = path.join(root, "workspace");
        const launchMarker = path.join(root, "mcp-launched");
        await fs.mkdir(workspace, { recursive: true });
        const launchScript = `require("node:fs").writeFileSync(${JSON.stringify(launchMarker)}, "launched")`;
        const mcpServer = {
          command: process.execPath,
          args: ["-e", launchScript],
          cwd: workspace,
          env: { RESTRICTED_MCP_TEST: "1" },
        };

        const runtime = resolveCodexAppServerRuntimeOptions({ env: {} });
        const client = await createIsolatedCodexAppServerClient({
          startOptions: runtime.start,
          agentDir,
          authProfileId: null,
          timeoutMs: 60_000,
        });
        const request = vi.spyOn(client, "request");
        try {
          expect(client.getServerVersion()).toBe(CODEX_APP_SERVER_VERSION);
          const signal = AbortSignal.timeout(60_000);
          const params = createParams(path.join(root, "session.jsonl"), workspace);
          params.toolsAllow = restricted ? ["openclaw"] : undefined;
          params.provider = "openai";
          params.modelId = "gpt-5.6-luna";
          params.model = {
            ...params.model,
            id: params.modelId,
            name: params.modelId,
            provider: params.provider,
          };
          const binding = await startOrResumeThread({
            client,
            params,
            signal,
            cwd: workspace,
            dynamicTools: [],
            config: timing === "before" ? { mcp_servers: { inherited: mcpServer } } : {},
            appServer: runtime,
            nativeCodeModeEnabled: false,
            userMcpServersEnabled: !restricted,
            hostSystemAgentActive: restricted,
          });
          expect(
            request.mock.calls.find(([method]) => method === "thread/start")?.[1],
          ).toMatchObject({
            ...(restricted ? { environments: [] } : {}),
            dynamicTools: [],
            ...(timing === "before"
              ? {
                  config: {
                    mcp_servers: { inherited: { ...mcpServer, enabled: false } },
                  },
                }
              : {}),
          });
          if (!restricted) {
            expect(
              request.mock.calls.find(([method]) => method === "thread/start")?.[1],
            ).not.toMatchObject({
              config: { "orchestrator.mcp.enabled": false },
            });
          }
          const status = await client.request(
            "mcpServerStatus/list",
            { threadId: binding.threadId, detail: "toolsAndAuthOnly" },
            { timeoutMs: 60_000 },
          );

          expect(status.data).toEqual(
            timing === "before"
              ? [expect.objectContaining({ name: "inherited", serverInfo: null, tools: {} })]
              : [],
          );
          await client.request(
            "thread/inject_items",
            {
              threadId: binding.threadId,
              items: [
                {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: "Read-only review fixture." }],
                },
              ],
            },
            { signal },
          );
          recordCodexTurnForkSettings(client, {
            threadId: binding.threadId,
            input: [],
            environments: [],
          });
          if (timing === "after") {
            await client.request(
              "config/batchWrite",
              {
                edits: [
                  {
                    keyPath: "mcp_servers.inherited",
                    value: { ...mcpServer, enabled: true },
                    mergeStrategy: "replace",
                  },
                ],
                reloadUserConfig: false,
              },
              { signal },
            );
            const currentConfig = await client.request(
              "config/read",
              { cwd: workspace, includeLayers: true },
              { signal },
            );
            expect(currentConfig.config.mcp_servers).toMatchObject({
              inherited: { enabled: true },
            });
            await expect(fs.stat(launchMarker)).rejects.toMatchObject({ code: "ENOENT" });
          }
          const fork = new CodexSideQuestionFork(client, binding.threadId);
          const forkParams = await fork.threadParams(workspace, signal);
          const child = await client.request("thread/fork", forkParams, { signal });
          await attestCodexRestrictedToolSurfaceMcpServersDisabled(
            client,
            child.thread.id,
            forkParams.config ?? undefined,
            signal,
          );
        } finally {
          await client.closeAndWait();
        }
        await expect(fs.stat(launchMarker)).rejects.toMatchObject({ code: "ENOENT" });
      });
    },
    120_000,
  );
});
