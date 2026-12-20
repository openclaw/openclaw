import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import { captureRuntimeConfigAsyncReader, clearRuntimeConfigSnapshot } from "../config/config.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import {
  OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV as SESSION_ENV,
  resolveOpenClawToolsForMcp,
} from "./openclaw-tools-serve.js";
import { createPluginToolsMcpHandlers } from "./plugin-tools-handlers.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-mcp-subagent-policy-");

afterEach(() => vi.unstubAllEnvs());

async function handlersFor(params: Parameters<typeof resolveOpenClawToolsForMcp>[0]) {
  return createPluginToolsMcpHandlers(await resolveOpenClawToolsForMcp(params));
}

it("does not expose cron to a persisted sub-agent ACP session", async () => {
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const sessionKey = "agent:main:acp:resumed-child";
  await replaceSessionEntry(
    { storePath, sessionKey },
    {
      sessionId: `${sessionKey}-session`,
      updatedAt: Date.now(),
      spawnedBy: "agent:main:subagent:parent",
      spawnDepth: 2,
      subagentRole: "leaf",
      subagentControlScope: "none",
    },
  );
  vi.stubEnv(SESSION_ENV, sessionKey);
  const handlers = await handlersFor({ config: { session: { store: storePath } } });
  expect((await handlers.listTools()).tools.map((tool) => tool.name)).not.toContain("automations");
  for (const name of ["automations", "cron"]) {
    await expect(handlers.callTool({ name, arguments: { action: "status" } })).resolves.toEqual({
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    });
  }
});

it("applies the configured profile and allow/deny policy to served tools and calls", async () => {
  vi.stubEnv(SESSION_ENV, "agent:work:acp:policy");
  const gateway = { port: 9 };
  const served = async (config: OpenClawConfig) =>
    (await handlersFor({ agentId: "work", config: { gateway, ...config } })).listTools();
  expect((await served({})).tools.map((tool) => tool.name)).toEqual(["automations"]);
  for (const config of [
    { agents: { entries: { work: { tools: { deny: ["cron"] } } } } },
    { tools: { deny: ["automations"] } },
    { tools: { profile: "minimal" } },
  ] satisfies OpenClawConfig[]) {
    expect((await served(config)).tools).toEqual([]);
    const handlers = await handlersFor({ agentId: "work", config: { gateway, ...config } });
    for (const name of ["automations", "cron"]) {
      await expect(handlers.callTool({ name, arguments: { action: "status" } })).resolves.toEqual({
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      });
    }
  }
});

it("rechecks the configured tool policy before each call", async () => {
  const configPath = path.join(sessionDirs.make(), "openclaw.json");
  const write = (config: OpenClawConfig) =>
    fs.writeFile(configPath, JSON.stringify({ gateway: { port: 9 }, ...config }));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  vi.stubEnv(SESSION_ENV, "agent:work:acp:withdrawn");
  await write({});
  onTestFinished(clearRuntimeConfigSnapshot);
  const handlers = await handlersFor({
    agentId: "work",
    config: await captureRuntimeConfigAsyncReader()(),
  });
  expect((await handlers.listTools()).tools.map((tool) => tool.name)).toEqual(["automations"]);

  await write({ tools: { deny: ["cron"] } });
  for (const name of ["automations", "cron"]) {
    await expect(handlers.callTool({ name, arguments: { action: "status" } })).resolves.toEqual({
      content: [
        {
          type: "text",
          text: `Tool error: ${operatorRefusalText("tool-policy-denies", "call automations")}`,
        },
      ],
      isError: true,
    });
  }
});

it("passes the disabled cron trigger gate through MCP", async () => {
  vi.stubEnv(SESSION_ENV, "agent:worker:main");
  const [tool] = await resolveOpenClawToolsForMcp({
    config: { cron: { triggers: { enabled: false } } },
  });
  assert.isDefined(tool, "expected the automations tool to be resolved");
  expect(tool.parameters).not.toHaveProperty("properties.job.properties.trigger");
});

it("requires the managed bridge to pass a real agent session key", async () => {
  vi.stubEnv(SESSION_ENV, "");
  await expect(resolveOpenClawToolsForMcp()).rejects.toThrow(SESSION_ENV);
});
