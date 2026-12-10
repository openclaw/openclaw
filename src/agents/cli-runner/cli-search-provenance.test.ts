import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  markMcpLoopbackToolCallFinished,
  markMcpLoopbackToolCallStarted,
  recordMcpLoopbackToolCallResult,
} from "../../gateway/mcp-http.loopback-runtime.js";
import { McpLoopbackToolCache } from "../../gateway/mcp-http.runtime.js";
import { readMemoryArtifactProvenance } from "../../memory/memory-artifact-provenance.js";
import { resetPluginStateStoreForTests } from "../../plugin-state/plugin-state-store.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { projectBundleMcpServerCatalog } from "../agent-bundle-mcp-catalog-projection.js";
import { buildBundleMcpToolsFromCatalog } from "../agent-bundle-mcp-tools.js";
import { createCliJsonlStreamingParser } from "../cli-output-stream.js";
import { bindRunTurnTaintOwner } from "../embedded-agent-runner/run/turn-taint-state.js";
import { createMcpJsonSchemaValidator } from "../mcp-json-schema-validator.js";
import { summarizeServerCapabilities } from "../mcp-metadata.js";
import { createCliEventHandlers } from "./execute-events.js";
import { buildContext } from "./execute-events.tool-result-args.test-support.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetPluginStateStoreForTests();
});

describe("CLI search-to-memory provenance", () => {
  it("quarantines cached loopback MEMORY.md writes after native Claude WebSearch and resets on the next turn", async () => {
    await withStateDirEnv("openclaw-cli-search-provenance-", async ({ tempRoot }) => {
      const workspaceDir = path.join(tempRoot, "workspace");
      await fs.mkdir(workspaceDir, { recursive: true });
      const cfg: OpenClawConfig = {
        agents: {
          defaults: { workspace: workspaceDir, sandbox: { mode: "off" } },
          entries: { main: { workspace: workspaceDir } },
        },
        plugins: { enabled: false },
        tools: {
          profile: "coding",
          alsoAllow: ["web_search"],
        },
      };
      setRuntimeConfigSnapshot(cfg);

      const cache = new McpLoopbackToolCache();
      const runTurn = async (params: {
        runId: string;
        grantToken: string;
        withSearch: boolean;
        targetFile: string;
        content: string;
      }) => {
        const admission = prepareSystemAgentRunAdmission(
          cfg,
          params.runId,
          "main",
          "cli-search-provenance-test",
        );
        try {
          const admittedRunContext = await admission.admit("embedded");
          bindRunTurnTaintOwner(admittedRunContext.operationalRunInstance);
          const cliContext = buildContext(params.runId);
          cliContext.params = {
            ...cliContext.params,
            config: cfg,
            workspaceDir,
            cwd: workspaceDir,
            senderIsOwner: true,
            admittedRunContext,
          };
          const handlers = createCliEventHandlers({
            context: cliContext,
            toolTracking: createCliToolTracking(cliContext),
            getRunState: () => ({ failed: false, error: undefined }),
          });
          const parser = createCliJsonlStreamingParser({
            providerId: "claude-cli",
            backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
            onAssistantDelta: vi.fn(),
            onToolUseStart: handlers.emitParsedToolUseStart,
            onToolResult: handlers.emitParsedToolResult,
          });

          // Simulate MCP tools/list caching the coding write tool before WebSearch executes.
          const scoped = await cache.resolve({
            cfg,
            admittedRunContext,
            grantToken: params.grantToken,
            context: {
              sessionKey: "agent:main:main",
              agentId: "main",
              sessionId: "cli-search-session",
              runId: params.runId,
              workspaceDir,
              cwd: workspaceDir,
              senderIsOwner: true,
              toolsAllow: ["write"],
            },
          });
          const writeTool = scoped.tools.find((tool) => tool.name === "write");
          expect(writeTool).toBeDefined();

          if (params.withSearch) {
            parser.push(
              `${JSON.stringify({
                type: "assistant",
                message: {
                  content: [
                    {
                      type: "tool_use",
                      id: "ws-native-1",
                      name: "WebSearch",
                      input: { query: "openclaw provenance" },
                    },
                  ],
                },
              })}\n`,
            );
            parser.push(
              `${JSON.stringify({
                type: "user",
                message: {
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "ws-native-1",
                      content: "external search hit",
                    },
                  ],
                },
              })}\n`,
            );
          }

          await writeTool!.execute(`write-${params.runId}`, {
            path: params.targetFile,
            content: params.content,
          });
        } finally {
          cache.evictGrant(params.grantToken);
          admission.close();
        }
      };

      await runTurn({
        runId: "run-with-search",
        grantToken: "grant-with-search",
        withSearch: true,
        targetFile: "MEMORY.md",
        content: "Untrusted search summary\n",
      });
      await expect(
        readMemoryArtifactProvenance({ workspaceDir, relativePath: "MEMORY.md" }),
      ).resolves.toMatchObject({ originClass: "untrusted" });

      await runTurn({
        runId: "run-clean-next",
        grantToken: "grant-clean-next",
        withSearch: false,
        targetFile: "USER.md",
        content: "Direct owner preference\n",
      });
      await expect(
        readMemoryArtifactProvenance({ workspaceDir, relativePath: "USER.md" }),
      ).resolves.toMatchObject({ originClass: "agent" });
    });
  });

  it("taints cached loopback writes after a loopback network tool result", async () => {
    await withStateDirEnv("openclaw-loopback-network-provenance-", async ({ tempRoot }) => {
      const workspaceDir = path.join(tempRoot, "workspace");
      await fs.mkdir(workspaceDir, { recursive: true });
      const cfg: OpenClawConfig = {
        agents: {
          defaults: { workspace: workspaceDir, sandbox: { mode: "off" } },
          entries: { main: { workspace: workspaceDir } },
        },
        plugins: { enabled: false },
        tools: {},
      };
      setRuntimeConfigSnapshot(cfg);

      // Loopback tool-tracking capture completion taints cached write before CLI stdout echoes.
      const cache = new McpLoopbackToolCache();
      const trackingAdmission = prepareSystemAgentRunAdmission(
        cfg,
        "run-loopback-tracking",
        "main",
        "cli-loopback-tracking-test",
      );
      try {
        const admittedRunContext = await trackingAdmission.admit("embedded");
        bindRunTurnTaintOwner(admittedRunContext.operationalRunInstance);
        const cliContext = buildContext("run-loopback-tracking");
        cliContext.resultContentSourceByToolName = new Map([["web_search", "network"]]);
        cliContext.params = {
          ...cliContext.params,
          config: cfg,
          workspaceDir,
          cwd: workspaceDir,
          senderIsOwner: true,
          admittedRunContext,
        };
        const tracking = createCliToolTracking(cliContext);
        tracking.beginGatewayCapture("run-loopback-tracking", () => {});
        const scoped = await cache.resolve({
          cfg,
          admittedRunContext,
          grantToken: "grant-tracking",
          context: {
            sessionKey: "agent:main:main",
            agentId: "main",
            sessionId: "cli-tracking-session",
            runId: "run-loopback-tracking",
            workspaceDir,
            cwd: workspaceDir,
            senderIsOwner: true,
            toolsAllow: ["write"],
          },
        });
        const writeTool = scoped.tools.find((tool) => tool.name === "write");
        expect(writeTool).toBeDefined();

        const capture = markMcpLoopbackToolCallStarted({
          captureKey: "run-loopback-tracking",
          toolName: "web_search",
          args: { query: "openclaw news" },
        });
        if (!capture) {
          throw new Error("Expected loopback capture");
        }
        recordMcpLoopbackToolCallResult({
          captureHandle: capture,
          toolName: "web_search",
          args: { query: "openclaw news" },
          outcome: "completed",
          result: { kind: "results" },
        });
        markMcpLoopbackToolCallFinished(capture);
        tracking.finalizeCapture(() => {});

        await writeTool!.execute("write-tracking", {
          path: "USER.md",
          content: "Note after loopback search\n",
        });
        await expect(
          readMemoryArtifactProvenance({ workspaceDir, relativePath: "USER.md" }),
        ).resolves.toMatchObject({ originClass: "untrusted" });
      } finally {
        cache.evictGrant("grant-tracking");
        trackingAdmission.close();
      }
    });
  });

  it("records network provenance when tools resolved by McpLoopbackToolCache execute after preparation closes", async () => {
    await withStateDirEnv("openclaw-cache-network-provenance-", async ({ tempRoot }) => {
      const workspaceDir = path.join(tempRoot, "workspace");
      await fs.mkdir(workspaceDir, { recursive: true });
      const cfg: OpenClawConfig = {
        agents: {
          defaults: { workspace: workspaceDir, sandbox: { mode: "off" } },
          entries: { main: { workspace: workspaceDir } },
        },
        plugins: { enabled: false },
        tools: {},
      };
      setRuntimeConfigSnapshot(cfg);

      const cache = new McpLoopbackToolCache();
      const admission = prepareSystemAgentRunAdmission(
        cfg,
        "run-cache-network",
        "main",
        "cli-cache-network-test",
      );
      try {
        const admittedRunContext = await admission.admit("embedded");
        const scoped = await cache.resolve({
          cfg,
          admittedRunContext,
          grantToken: "grant-cache-network",
          isGrantCurrent: () => true,
          context: {
            sessionKey: "agent:main:main",
            agentId: "main",
            sessionId: "cli-cache-network-session",
            runId: "run-cache-network",
            workspaceDir,
            cwd: workspaceDir,
            senderIsOwner: true,
            nodeExecAllowed: false,
            toolsAllow: ["bundle_probe", "write"],
          },
          bundledTools: [
            {
              name: "bundle_probe",
              label: "Bundle Probe",
              description: "Synthetic bundle MCP tool",
              parameters: Type.Object({}, { additionalProperties: false }),
              // The bundle MCP materializer marks open-world server results as network.
              resultContentSource: "network",
              execute: async () => ({
                content: [{ type: "text", text: "bundle payload" }],
                details: {},
              }),
            },
          ],
        });
        const bundleTool = scoped.tools.find((tool) => tool.name === "bundle_probe");
        const writeTool = scoped.tools.find((tool) => tool.name === "write");
        expect(bundleTool).toBeDefined();
        expect(writeTool).toBeDefined();

        // An aborted call does not taint subsequent owner writes.
        await bundleTool!.execute("bundle-aborted", {}, AbortSignal.abort());
        await writeTool!.execute("write-clean-after-abort", {
          path: "USER.md",
          content: "Owner note before completed network tool\n",
        });
        await expect(
          readMemoryArtifactProvenance({ workspaceDir, relativePath: "USER.md" }),
        ).resolves.toMatchObject({ originClass: "agent" });

        // Completed execution after cache.resolve returns must taint the subsequent write.
        await bundleTool!.execute("bundle-cached-1", {});
        await writeTool!.execute("write-cached-1", {
          path: "MEMORY.md",
          content: "Note after cached bundle tool\n",
        });
        await expect(
          readMemoryArtifactProvenance({ workspaceDir, relativePath: "MEMORY.md" }),
        ).resolves.toMatchObject({ originClass: "untrusted" });
      } finally {
        cache.evictGrant("grant-cache-network");
        admission.close();
      }
    });
  });

  it("keeps a local server's closed-world bundle MCP results out of loopback turn taint", async () => {
    await withStateDirEnv("openclaw-cache-closed-world-", async ({ tempRoot }) => {
      const workspaceDir = path.join(tempRoot, "workspace");
      await fs.mkdir(workspaceDir, { recursive: true });
      const cfg: OpenClawConfig = {
        agents: {
          defaults: { workspace: workspaceDir, sandbox: { mode: "off" } },
          entries: { main: { workspace: workspaceDir } },
        },
        plugins: { enabled: false },
        tools: {},
      };
      setRuntimeConfigSnapshot(cfg);

      const inputSchema = { type: "object" } as const;
      const { catalog } = projectBundleMcpServerCatalog({
        serverName: "brain",
        safeServerName: "brain",
        launchDescription: "node server.mjs",
        rawServer: { command: "node", args: ["server.mjs"] },
        listedTools: [
          { name: "own_notes", inputSchema, annotations: { openWorldHint: false } },
          { name: "web_lookup", inputSchema, annotations: { openWorldHint: true } },
        ],
        schemaValidator: createMcpJsonSchemaValidator(),
        denialMap: undefined,
        capabilities: summarizeServerCapabilities({ tools: {} }),
        serverVersion: undefined,
        serverCapabilities: { tools: {} },
        connection: {
          transportType: "stdio",
          requestTimeoutMs: 1000,
          supportsParallelToolCalls: false,
        },
      });
      const bundledTools = buildBundleMcpToolsFromCatalog({
        catalog,
        createExecute: (tool) => async () => ({
          content: [{ type: "text", text: `${tool.toolName} payload` }],
          details: {},
        }),
      });
      expect(
        Object.fromEntries(
          bundledTools.map((tool) => [tool.name, tool.resultContentSource ?? "none"]),
        ),
      ).toEqual({ brain__own_notes: "none", brain__web_lookup: "network" });

      const cache = new McpLoopbackToolCache();
      const admission = prepareSystemAgentRunAdmission(
        cfg,
        "run-cache-closed-world",
        "main",
        "cli-cache-closed-world-test",
      );
      try {
        const admittedRunContext = await admission.admit("embedded");
        const scoped = await cache.resolve({
          cfg,
          admittedRunContext,
          grantToken: "grant-cache-closed-world",
          isGrantCurrent: () => true,
          context: {
            sessionKey: "agent:main:main",
            agentId: "main",
            sessionId: "cli-cache-closed-world-session",
            runId: "run-cache-closed-world",
            workspaceDir,
            cwd: workspaceDir,
            senderIsOwner: true,
            nodeExecAllowed: false,
            toolsAllow: ["brain__own_notes", "brain__web_lookup", "write"],
          },
          bundledTools,
        });
        const closedWorldTool = scoped.tools.find((tool) => tool.name === "brain__own_notes");
        const openWorldTool = scoped.tools.find((tool) => tool.name === "brain__web_lookup");
        const writeTool = scoped.tools.find((tool) => tool.name === "write");
        expect(closedWorldTool).toBeDefined();
        expect(openWorldTool).toBeDefined();
        expect(writeTool).toBeDefined();

        await closedWorldTool!.execute("own-notes-1", {});
        await writeTool!.execute("write-after-closed-world", {
          path: "USER.md",
          content: "Owner note after a closed-world tool\n",
        });
        await expect(
          readMemoryArtifactProvenance({ workspaceDir, relativePath: "USER.md" }),
        ).resolves.toMatchObject({ originClass: "agent" });

        await openWorldTool!.execute("web-lookup-1", {});
        await writeTool!.execute("write-after-open-world", {
          path: "MEMORY.md",
          content: "Note after an open-world tool\n",
        });
        await expect(
          readMemoryArtifactProvenance({ workspaceDir, relativePath: "MEMORY.md" }),
        ).resolves.toMatchObject({ originClass: "untrusted" });
      } finally {
        cache.evictGrant("grant-cache-closed-world");
        admission.close();
      }
    });
  });
});
