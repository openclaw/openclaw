import path from "node:path";
import { expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { unavailableStatus } from "./computer-use-status.js";
import * as computerUse from "./computer-use.js";
import { resolveCodexComputerUseConfig } from "./config.js";
import * as elicitationBridge from "./elicitation-bridge.js";
import {
  pluginDetail,
  pluginInstalled,
  pluginList,
  pluginSummary,
} from "./plugin-inventory.test-helpers.js";
import { requestParams } from "./run-attempt-continuity.test-support.js";
import {
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import { createSandboxContext } from "./sandbox-exec-server.test-helpers.js";
import { attachSqliteSessionTarget } from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks();

it("routes Computer Use MCP elicitations through the native bridge", async () => {
  const response = { action: "accept" as const, content: { approve: true }, _meta: null };
  const bridgeSpy = vi
    .spyOn(elicitationBridge, "routeCodexAppServerElicitationRequest")
    .mockResolvedValue({ kind: "handled", response: structuredClone(response) });
  const marketplace = { name: "openai-bundled", path: "/marketplaces/openai-bundled" };
  const plugin = pluginSummary("computer-use@openai-bundled", {
    name: "computer-use",
    source: { type: "local", path: "/marketplaces/openai-bundled/plugins/computer-use" },
    installed: true,
    enabled: true,
  });
  const detail = pluginDetail("computer-use", [], {
    marketplaceName: marketplace.name,
    marketplacePath: marketplace.path,
    mcpServers: ["computer-use"],
  });
  detail.plugin.summary = plugin;
  const responses: Record<string, unknown> = {
    "plugin/installed": pluginInstalled([plugin], marketplace),
    "plugin/list": pluginList([plugin], marketplace),
    "plugin/read": detail,
    "mcpServerStatus/list": {
      data: [{ name: "desktop-control", tools: { "computer-use.get_app_state": {} } }],
      nextCursor: null,
    },
  };
  const elicitation = createStartedThreadHarness(async (method) =>
    Object.hasOwn(responses, method) ? responses[method] : undefined,
  );
  const abortController = new AbortController();
  const params = createTestParams();
  params.abortSignal = abortController.signal;
  await attachSqliteSessionTarget(
    params,
    path.join(tempDir, "sessions.json"),
    "session-computer-use",
  );
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const run = runCodexAppServerAttempt(params, {
    pluginConfig: {
      computerUse: {
        enabled: true,
        marketplaceName: "openai-bundled",
        mcpServerName: "desktop-control",
      },
    },
  });
  await run.waitForTurnAccepted();
  const result = await elicitation.handleServerRequest({
    id: "request-elicitation-1",
    method: "mcpServer/elicitation/request",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      serverName: "desktop-control",
      mode: "form",
    },
  });
  expect(result).toEqual(response);
  expect(bridgeSpy.mock.calls[0]?.[0]).toMatchObject({
    threadId: "thread-1",
    turnId: "turn-1",
    requestParams: { serverName: "desktop-control" },
    computerUse: {
      mcpServerName: "desktop-control",
      pluginName: "computer-use",
      marketplaceName: "openai-bundled",
    },
  });
  expect(requestParams(elicitation, "turn/start")).toMatchObject({
    approvalPolicy: { granular: { mcp_elicitations: true } },
  });
  abortController.abort("user_cancelled");
  expect(readAttemptTerminal(await run).promptError).toBeNull();
});

it("uses the Computer Use plugin and server selected by startup readiness", async () => {
  const response = { action: "decline" as const, content: null, _meta: null };
  const bridge = vi
    .spyOn(elicitationBridge, "routeCodexAppServerElicitationRequest")
    .mockResolvedValue({ kind: "handled", response });
  const readiness = vi.spyOn(computerUse, "ensureCodexComputerUse").mockResolvedValue({
    ...unavailableStatus(resolveCodexComputerUseConfig({}), "check_failed", "fixture"),
    ready: true,
    pluginName: "unified-computer-use",
    mcpServerName: "cua_repl",
    marketplaceName: "openai-bundled",
  });
  const peer = createStartedThreadHarness();
  const controller = new AbortController();
  const params = createTestParams();
  params.abortSignal = controller.signal;
  await attachSqliteSessionTarget(
    params,
    path.join(tempDir, "sessions.json"),
    "session-unified-consent",
  );
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const run = runCodexAppServerAttempt(params, {
    pluginConfig: { computerUse: { enabled: true } },
  });
  await run.waitForTurnAccepted();
  try {
    await expect(
      peer.handleServerRequest({
        id: "unified-consent",
        method: "mcpServer/elicitation/request",
        params: { threadId: "thread-1", turnId: "turn-1", serverName: "cua_repl", mode: "form" },
      }),
    ).resolves.toEqual(response);
    expect(bridge.mock.calls[0]?.[0].computerUse).toMatchObject({
      pluginName: "unified-computer-use",
      mcpServerName: "cua_repl",
      marketplaceName: "openai-bundled",
    });
  } finally {
    controller.abort("user_cancelled");
    expect(readAttemptTerminal(await run).promptError).toBeNull();
    readiness.mockRestore();
  }
});

it.each([false, true])(
  "gates Computer Use readiness on the native tool surface (sandboxed: %s)",
  async (sandboxed) => {
    const harness = createStartedThreadHarness(async (method) =>
      method === "plugin/list" || method === "plugin/installed"
        ? { marketplaces: [], marketplaceLoadErrors: [] }
        : method === "mcpServerStatus/list"
          ? { data: [], nextCursor: null }
          : undefined,
    );
    const abortController = new AbortController();
    const params = createTestParams();
    params.abortSignal = abortController.signal;
    if (sandboxed) {
      params.sandbox = createSandboxContext({});
    }
    await attachSqliteSessionTarget(
      params,
      path.join(tempDir, "sessions.json"),
      "session-computer-use-sandbox",
    );
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const run = runCodexAppServerAttempt(params, {
      pluginConfig: { computerUse: { enabled: true, marketplaceName: "openai-bundled" } },
    });
    const computerUseMethods = () =>
      harness.requests
        .map(({ method }) => method)
        .filter((method) => method.startsWith("plugin/") || method === "mcpServerStatus/list");
    if (!sandboxed) {
      await expect(run).rejects.toMatchObject({
        name: "AgentHarnessPreflightError",
        message: expect.stringContaining("Codex Computer Use readiness failed"),
      });
      expect(computerUseMethods()).not.toEqual([]);
      expect(harness.requests.some(({ method }) => method === "thread/start")).toBe(false);
      return;
    }
    await run.waitForTurnAccepted();
    expect(computerUseMethods()).toEqual([]);
    abortController.abort("user_cancelled");
    expect(readAttemptTerminal(await run).promptError).toBeNull();
  },
);
