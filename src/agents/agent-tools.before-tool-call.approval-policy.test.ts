import fs from "node:fs/promises";
import { join } from "node:path";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { resetDiagnosticEventsForTest } from "../infra/diagnostic-events.js";
import { resetDiagnosticRunActivityForTest } from "../logging/diagnostic-run-activity.js";
import { resetDiagnosticSessionStateForTest } from "../logging/diagnostic-session-state.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { toToolDefinitions } from "./agent-tool-definition-adapter.js";
import {
  runBeforeToolCallHook,
  wrapToolWithBeforeToolCallHook,
} from "./agent-tools.before-tool-call.js";
import { createOpenClawCodingTools } from "./agent-tools.js";
import type { ExtensionContext } from "./sessions/extensions/types.js";
import type { AnyAgentTool } from "./tools/common.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { callGatewayTool } from "./tools/gateway.js";

const hookRunner = vi.hoisted(() => ({
  hasHooks: (hookName: string) => hookName === "before_tool_call",
  runBeforeToolCall: vi.fn(),
}));
vi.mock("../plugins/hook-runner-global.js", () => ({ getGlobalHookRunner: () => hookRunner }));
vi.mock("./tools/gateway.js", () => ({ callGatewayTool: vi.fn() }));
const mockCallGateway = vi.mocked(callGatewayTool);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function requireApproval(pluginId?: string) {
  hookRunner.runBeforeToolCall.mockResolvedValue({
    requireApproval: { title: "Review diff", description: "Review selected tool call", pluginId },
  });
}

function approvalChannel(
  id: string,
  label: string,
  approvalCapability: NonNullable<ChannelPlugin["approvalCapability"]>,
) {
  const plugin = { ...createChannelTestPluginBase({ id, label }), approvalCapability };
  setActivePluginRegistry(createTestRegistry([{ pluginId: id, source: "test", plugin }]));
}
function allowApproval(id: string) {
  mockCallGateway.mockResolvedValueOnce({ id, status: "accepted" });
  mockCallGateway.mockResolvedValueOnce({ id, decision: "allow-once" });
}

beforeEach(() => {
  setRuntimeConfigSnapshot({});
  resetDiagnosticSessionStateForTest();
  resetDiagnosticEventsForTest();
  hookRunner.runBeforeToolCall.mockReset();
  mockCallGateway.mockReset();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetDiagnosticRunActivityForTest();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

it.each([
  { prefs: {}, record: 120_000, observer: 130_000 },
  { prefs: { "approvals.plugin": 300_000 }, record: 120_000, observer: 310_000 },
  { prefs: { "approvals.plugin": 2_500 }, record: 120_000, observer: 12_500 },
  {
    prefs: { "approvals.plugin": 700_000 },
    timeoutMs: 800_000,
    record: 600_000,
    observer: 610_000,
  },
  { prefs: { "approvals.plugin": 300_000 }, timeoutMs: 5_000, record: 5_000, observer: 15_000 },
])(
  "separates plugin observation ($observer ms) from the registration lifetime",
  async ({ prefs, timeoutMs, record, observer }) => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify(prefs));
    try {
      hookRunner.runBeforeToolCall.mockResolvedValue({
        requireApproval: {
          title: "Review",
          description: "Review fixture",
          pluginId: "fixture",
          timeoutMs,
        },
      });
      mockCallGateway
        .mockResolvedValueOnce({ id: "plugin:fixture" })
        .mockResolvedValueOnce({ id: "plugin:fixture", decision: null });
      await runBeforeToolCallHook({ toolName: "fixture", params: {}, ctx: { agentId: "main" } });
      expect(mockCallGateway.mock.calls[0]?.[2]).toMatchObject({ timeoutMs: record });
      expect(
        mockCallGateway.mock.calls.map(([method, options]) => [method, options.timeoutMs]),
      ).toEqual([
        ["plugin.approval.request", observer],
        ["plugin.approval.waitDecision", observer],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("uses one request for an in-process tool approval without reviewer scope", async () => {
  requireApproval("diffs");
  mockCallGateway.mockResolvedValueOnce({ id: "plugin:approved", decision: "allow-once" });
  const gatewayContext = {} as GatewayRequestContext;

  const result = await withGatewayToolCallerIdentity(
    {
      agentId: "main",
      sessionKey: "main",
      gatewayContextResolver: () => gatewayContext,
    },
    () => runBeforeToolCallHook({ toolName: "diffs", params: {}, ctx: { agentId: "main" } }),
  );

  expect(result.blocked).toBe(false);
  expect(mockCallGateway).toHaveBeenCalledTimes(1);
  expect(mockCallGateway.mock.calls[0]?.[0]).toBe("plugin.approval.request");
  expect(mockCallGateway.mock.calls[0]?.[2]).toMatchObject({ twoPhase: false });
  expect(mockCallGateway.mock.calls[0]?.[3]).toEqual({ expectFinal: true });
});

it.each(["wrapped", "adapted"] as const)(
  "binds a %s tool approval to its registered owner rather than the approval hook owner",
  async (path) => {
    requireApproval("review-hook");
    allowApproval("server-id-diffs");
    const execute = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    const selectedTool = { name: "diffs", execute } as unknown as AnyAgentTool;
    setPluginToolMeta(selectedTool, { pluginId: "diffs", optional: false });
    const context = { agentId: "main", sessionKey: "main" };
    if (path === "wrapped") {
      await wrapToolWithBeforeToolCallHook(selectedTool, context).execute("call-diffs", {});
    } else {
      const [definition] = toToolDefinitions([selectedTool], context);
      await definition?.execute("call-diffs", {}, undefined, undefined, {} as ExtensionContext);
    }
    expect(mockCallGateway.mock.calls[0]?.[2]).toMatchObject({
      policySubject: { pluginKey: "diffs", tool: "diffs" },
    });
    expect(execute).toHaveBeenCalledTimes(1);
  },
);

it.each(["slack", "telegram"] as const)(
  "includes %s setup guidance on approval failure",
  async (channel) => {
    const native = channel === "telegram";
    const channelLabel = native ? "Telegram" : "Slack";
    const guidance = native
      ? "Configure Telegram native approval setup."
      : "Check `approvals.plugin.slack` and the connected bot workspace.";
    const setup = vi.fn(() => guidance);
    approvalChannel(channel, channelLabel, {
      ...(native
        ? {
            native: {
              describeDeliveryCapabilities: () => ({
                enabled: true,
                preferredSurface: "origin" as const,
                supportsOriginSurface: true,
                supportsApproverDmSurface: false,
              }),
            },
          }
        : {}),
      getActionAvailabilityState: () => ({ kind: "enabled" }),
      getExecInitiatingSurfaceState: () => ({ kind: native ? "disabled" : "enabled" }),
      describePluginApprovalSetup: setup,
    });
    requireApproval();
    if (native) {
      const accepted = { id: "server-id", status: "accepted", deliveryRoute: "turn-source" };
      mockCallGateway.mockResolvedValueOnce(accepted);
    }
    mockCallGateway.mockResolvedValueOnce({ id: "server-id", decision: null });
    const result = await runBeforeToolCallHook({
      toolName: native ? "bash" : "diffs",
      params: {},
      ctx: {
        agentId: "main",
        sessionKey: "main",
        turnSourceChannel: channel,
        ...(native ? { turnSourceTo: "-100123456789" } : {}),
        turnSourceAccountId: "default",
      },
    });
    const failure = native
      ? "Approval timed out"
      : "Plugin approval unavailable (no approval route)";
    expect(result).toHaveProperty("reason", `${failure}\n\n${guidance}`);
    if (native) {
      expect(result).toMatchObject({ blocked: true, disposition: "timed_out" });
    } else {
      expect(setup).toHaveBeenCalledWith({ channel, channelLabel, accountId: "default" });
      expect(mockCallGateway).toHaveBeenCalledTimes(1);
    }
  },
);

it("uses the transport channel when tool policy provider differs", async () => {
  requireApproval("my-plugin");

  const tempDir = tempDirs.make("openclaw-hook-route-");
  await fs.writeFile(join(tempDir, "note.txt"), "hello");
  allowApproval("transport-route-id");

  const tools = createOpenClawCodingTools({
    workspaceDir: tempDir,
    messageProvider: "discord-voice",
    messageChannel: "discord",
    currentChannelId: "native-channel-1",
    currentMessagingTarget: "channel:deliverable-1",
    agentAccountId: "acct-1",
    currentThreadTs: "thread-1",
    approvalReviewerDeviceId: "device-tui-reviewer",
  });
  const readTool = tools.find((tool) => tool.name === "read");
  assert.ok(readTool, "missing read tool");
  await readTool.execute("tool-hook-route", { path: "note.txt" });

  const requestCall = mockCallGateway.mock.calls[0];
  expect(requestCall?.[0]).toBe("plugin.approval.request");
  expect(requestCall?.[2]).toMatchObject({
    turnSourceChannel: "discord",
    turnSourceTo: "channel:deliverable-1",
    turnSourceAccountId: "acct-1",
    turnSourceThreadId: "thread-1",
    approvalReviewerDeviceIds: ["device-tui-reviewer"],
  });
});

it("passes the run trigger to before_tool_call hooks beside the requester", async () => {
  hookRunner.runBeforeToolCall.mockResolvedValue(undefined);
  const requester = { channel: "discord", senderIsOwner: false };
  const params = { path: "/tmp/MEMORY.md", content: "note" };

  await runBeforeToolCallHook({
    toolName: "write",
    params,
    ctx: { agentId: "main", sessionKey: "main", runId: "flush-1", trigger: "memory", requester },
  });
  await runBeforeToolCallHook({
    toolName: "write",
    params,
    ctx: { agentId: "main", sessionKey: "main", runId: "turn-1", requester },
  });

  expect(hookRunner.runBeforeToolCall.mock.calls[0]?.[1]).toMatchObject({
    runId: "flush-1",
    trigger: "memory",
    requester,
  });
  expect(hookRunner.runBeforeToolCall.mock.calls[1]?.[1]).not.toHaveProperty("trigger");
});
