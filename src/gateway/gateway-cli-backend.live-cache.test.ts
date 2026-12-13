import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawPluginToolFactory } from "../plugins/types.js";
import { GatewayClient } from "./client.js";
import {
  CLI_ANNOUNCE_BARRIER_TOOL_NAME,
  createCliBackendProbePlugin,
  verifyCliBackendAnnounceOrdering,
} from "./gateway-cli-backend.live-cache.test-helpers.js";

const { loadHistory, listRuns } = vi.hoisted(() => ({ loadHistory: vi.fn(), listRuns: vi.fn() }));
// mock-isolation: the announcement sampling probe must read only the scripted transcript, never real session or registry state.
vi.mock("../agents/cli-runner/session-history.js", () => ({
  loadCliSessionHistoryMessages: loadHistory,
}));
// mock-isolation: the announcement sampling probe must read only the scripted transcript, never real session or registry state.
vi.mock("../agents/subagents/registry/subagent-registry.test-helpers.js", () => ({
  listSubagentRunsForRequester: listRuns,
}));
// mock-isolation: the announcement sampling probe must read only the scripted transcript, never real session or registry state.
vi.mock("../config/sessions/session-accessor.js", () => ({
  resolveSessionTranscriptRuntimeTarget: vi.fn(),
}));
// mock-isolation: the announcement sampling probe must read only the scripted transcript, never real session or registry state.
vi.mock("./session-utils.js", () => ({
  loadGatewaySessionEntryReadOnlyAsync: async () => ({ entry: { sessionId: "announce-session" } }),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("keeps the CLI announcement controller barrier out of child tools", async () => {
  const { pluginPath } = await createCliBackendProbePlugin(tempDirs.make("cli-announce-scope-"), {
    mcpSchema: false,
    announceBarrierUrl: "http://127.0.0.1:1/unused",
  });
  const registrations: Array<AnyAgentTool | OpenClawPluginToolFactory> = [];
  const require = createRequire(import.meta.url);
  const plugin: {
    register(api: { registerTool(tool: AnyAgentTool | OpenClawPluginToolFactory): void }): void;
  } = require(path.join(pluginPath, "index.cjs"));
  plugin.register({ registerTool: (tool) => registrations.push(tool) });
  const toolsFor = (sessionKey: string) =>
    registrations.flatMap((registration) => {
      const tools =
        typeof registration === "function" ? registration({ sessionKey }) : registration;
      return tools ? (Array.isArray(tools) ? tools : [tools]) : [];
    });
  expect(toolsFor("agent:dev:cli-announce-proof").map((tool) => tool.name)).toEqual([
    CLI_ANNOUNCE_BARRIER_TOOL_NAME,
  ]);
  expect(toolsFor("agent:dev:subagent:proof")).toEqual([]);
});

it.each([
  { placement: "same Gateway turn", inParent: true },
  { placement: "separate Gateway turn", inParent: false },
])("checks completion cache reuse in a $placement", async ({ inParent }) => {
  const childToken = "CLI_ANNOUNCE_CHILD_0123456789abcdef";
  const warm = { input: 2, cacheRead: 95, cacheWrite: 3 };
  const coldAggregate = { input: 4, cacheRead: 77, cacheWrite: 19 };
  const result = (texts: string[], lastCallUsage: typeof warm) => ({
    result: {
      payloads: texts.map((text) => ({ text })),
      meta: { agentMeta: { usage: coldAggregate, lastCallUsage } },
    },
  });
  const parent = Promise.withResolvers<ReturnType<typeof result>>();
  let release: () => void = () => expect.unreachable("parent request was not received");
  const client = new GatewayClient({});
  const request = vi
    .spyOn(client, "request")
    .mockImplementationOnce((_method, params) => {
      const prompt = (params as { message: string }).message;
      const parentToken = prompt.match(/CLI_ANNOUNCE_PARENT_[A-F0-9]+/)?.[0] ?? "";
      const taskName = prompt.match(/taskName=(cli_announce_[a-f0-9]+)/)?.[1];
      expect(parentToken).not.toBe("");
      const run = {
        runId: "announce-child",
        taskName,
        completion: { resultText: childToken },
        execution: { outcome: { status: "ok" } },
      };
      listRuns.mockReturnValue([run]);
      loadHistory.mockResolvedValue([
        { role: "assistant", content: parentToken },
        { role: "assistant", content: childToken, usage: inParent ? coldAggregate : warm },
      ]);
      release = () => {
        listRuns.mockReturnValue([
          { ...run, delivery: { status: "delivered", deliveredAt: 1, announcedAt: 1 } },
        ]);
        parent.resolve(
          result(
            inParent ? [parentToken, childToken] : [parentToken],
            inParent ? warm : coldAggregate,
          ),
        );
      };
      return parent.promise;
    })
    .mockImplementationOnce(async (_method, params) => {
      const prompt = (params as { message: string }).message;
      return result([prompt.match(/CLI_ANNOUNCE_FOLLOWUP_[A-F0-9]+/)?.[0] ?? ""], warm);
    });
  try {
    await verifyCliBackendAnnounceOrdering({
      client,
      announceBarrier: { url: "", calls: 1, release: () => release(), close: async () => {} },
      requestTimeoutMs: 10_000,
      logStep: () => {},
      minCacheHitRate: 0.9,
    });
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    request.mockRestore();
    listRuns.mockReset();
    loadHistory.mockReset();
  }
});
