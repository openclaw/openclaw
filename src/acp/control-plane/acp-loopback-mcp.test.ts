import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAdmittedRunDelegatedAuthority } from "../../agents/admitted-run-context.js";
import { hasCompletedSourceReplyDeliveryEvidence } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import { prepareChannelRunAdmission } from "../../auto-reply/reply/channel-run-admission.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "../../gateway/mcp-http.js";
import { getActiveMcpLoopbackRuntime } from "../../gateway/mcp-http.loopback-runtime.js";
import { isAcpLoopbackMcpBridgeEnabled, prepareAcpTurnLoopbackMcp } from "./acp-loopback-mcp.js";

const prepareBundleMock = vi.hoisted(() => vi.fn());
const messageExecuteOverride = vi.hoisted(() => ({
  impl: undefined as
    | ((args: Record<string, unknown>) => Promise<Record<string, unknown>>)
    | undefined,
}));
vi.mock("../../agents/loopback-bundle-mcp-shared.js", () => ({
  prepareLoopbackBundleMcpShared: prepareBundleMock,
}));
vi.mock("../../config/io.js", () => ({
  getRuntimeConfig: () => ({}),
}));
vi.mock("../../agents/agent-tools.before-tool-call.js", () => ({
  runBeforeToolCallHook: async ({ params }: { params: unknown }) => ({ blocked: false, params }),
}));
vi.mock("../../gateway/tool-resolution.js", () => ({
  resolveGatewayScopedTools: vi.fn(async (params: { bundledTools?: readonly AnyAgentTool[] }) => {
    const messageTool = {
      name: "message",
      label: "message",
      description: "Send a message",
      parameters: { type: "object", properties: { action: { type: "string" } } },
      execute: vi.fn(async (_toolCallId: string, args: Record<string, unknown>) => {
        if (messageExecuteOverride.impl) {
          return await messageExecuteOverride.impl(args);
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: true }) }],
        };
      }),
    } as unknown as AnyAgentTool;
    const tools = [messageTool, ...(params.bundledTools ?? [])];
    return {
      agentId: "main",
      tools,
      toolSchema: tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.parameters as Record<string, unknown>,
      })),
    };
  }),
}));

const admissionsToClose: Array<
  Awaited<ReturnType<ReturnType<typeof prepareChannelRunAdmission>["admit"]>>
> = [];

afterEach(async () => {
  messageExecuteOverride.impl = undefined;
  vi.clearAllMocks();
  for (const ctx of admissionsToClose.splice(0)) {
    closeAdmittedRunDelegatedAuthority(ctx);
  }
  await closeMcpLoopbackServer();
});

async function createAdmittedContext(runId: string) {
  const ctx = await prepareChannelRunAdmission({
    cfg: {},
    runId,
    agentId: "main",
    ingressKind: "acp",
    boundary: "test.acp-loopback",
  }).admit("acp");
  admissionsToClose.push(ctx);
  return ctx;
}

describe("prepareAcpTurnLoopbackMcp", () => {
  it.each([
    { senderIsOwner: true, expected: true },
    { senderIsOwner: false, expected: false },
  ])(
    "passes owner audience=$expected into memory audience resolution",
    async ({ senderIsOwner, expected }) => {
      const memoryAudienceRuntime =
        await import("../../agents/embedded-agent-runner/run/attempt-memory-audience.js");
      const memoryAudienceSpy = vi
        .spyOn(memoryAudienceRuntime, "resolveEmbeddedAttemptMemoryAudience")
        .mockResolvedValue({ release: () => {} });
      prepareBundleMock.mockResolvedValue({ tools: [], takeCleanup: () => async () => {} });
      try {
        const admittedRunContext = await createAdmittedContext(`run-owner-${expected}`);
        await prepareAcpTurnLoopbackMcp({
          cfg: {},
          sessionKey: `agent:main:acp:owner-${expected}`,
          agentId: "main",
          runId: `run-owner-${expected}`,
          workspaceDir: process.cwd(),
          admittedRunContext,
          senderIsOwner,
        });
        expect(memoryAudienceSpy).toHaveBeenCalledWith(
          expect.objectContaining({ run: expect.objectContaining({ senderIsOwner: expected }) }),
        );
      } finally {
        memoryAudienceSpy.mockRestore();
      }
    },
  );

  it("cleans bundle resources when turn memory preparation fails", async () => {
    const memoryAudienceRuntime =
      await import("../../agents/embedded-agent-runner/run/attempt-memory-audience.js");
    const memoryAudienceSpy = vi
      .spyOn(memoryAudienceRuntime, "resolveEmbeddedAttemptMemoryAudience")
      .mockRejectedValueOnce(new Error("synthetic memory audience failure"));
    const disposeBundled = vi.fn(async () => {});
    prepareBundleMock.mockResolvedValue({
      tools: [],
      takeCleanup: () => disposeBundled,
      [Symbol.asyncDispose]: disposeBundled,
    });

    try {
      const admittedRunContext = await createAdmittedContext("run-loopback-cleanup");
      await expect(
        prepareAcpTurnLoopbackMcp({
          cfg: {},
          sessionKey: "agent:main:acp:cleanup",
          agentId: "main",
          runId: "run-loopback-cleanup",
          workspaceDir: process.cwd(),
          admittedRunContext,
        }),
      ).rejects.toThrow("synthetic memory audience failure");
      expect(disposeBundled).toHaveBeenCalledOnce();
    } finally {
      memoryAudienceSpy.mockRestore();
    }
  });

  it("rejects agent:harness: session keys and accepts canonical sessionKey", async () => {
    const admittedRunContext = await createAdmittedContext("run-harness-reject");
    await expect(
      prepareAcpTurnLoopbackMcp({
        cfg: {},
        sessionKey: "agent:main:harness:123",
        agentId: "main",
        runId: "run-harness-reject",
        workspaceDir: process.cwd(),
        admittedRunContext,
      }),
    ).rejects.toThrow(/harness/i);
  });

  it("mints, transfers, activates, serves bundledTools over mcp-http, captures messaging, and revokes on cleanup", async () => {
    const mockBundledTool = {
      name: "ext_echo",
      label: "ext_echo",
      description: "Echo from cfg.mcp.servers",
      parameters: { type: "object", properties: { msg: { type: "string" } } },
      execute: vi.fn(async () => ({
        content: [{ type: "text" as const, text: "pong" }],
      })),
    } as unknown as AnyAgentTool;
    const disposeBundled = vi.fn(async () => {});
    prepareBundleMock.mockResolvedValue({
      tools: [mockBundledTool],
      takeCleanup: () => disposeBundled,
      [Symbol.asyncDispose]: disposeBundled,
    });

    const admittedRunContext = await createAdmittedContext("run-loopback-e2e");
    await ensureMcpLoopbackServer();
    const runtime = getActiveMcpLoopbackRuntime();
    expect(runtime).toBeDefined();

    const prepared = await prepareAcpTurnLoopbackMcp({
      cfg: { mcp: { servers: { ext: { command: "echo" } } } },
      sessionKey: "agent:main:acp:test-1",
      agentId: "main",
      sessionId: "sess-1",
      runId: "run-loopback-e2e",
      workspaceDir: process.cwd(),
      admittedRunContext,
      senderIsOwner: true,
    });

    expect(prepared.acpMcpServer.name).toBe("openclaw");
    expect(prepared.acpMcpServer.args).toContain("--loopback-bridge");
    const envMap = Object.fromEntries(prepared.acpMcpServer.env.map((e) => [e.name, e.value]));
    expect(envMap.OPENCLAW_MCP_LOOPBACK_URL).toBe(`http://127.0.0.1:${runtime!.port}/mcp`);
    expect(envMap.OPENCLAW_MCP_TOKEN).toBeTruthy();
    expect(envMap.OPENCLAW_MCP_CLI_CAPTURE_KEY).toBeTruthy();

    // Verify tools/list exposes bundledTools from cfg.mcp.servers
    const listRes = await fetch(envMap.OPENCLAW_MCP_LOOPBACK_URL!, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${envMap.OPENCLAW_MCP_TOKEN}`,
        "x-openclaw-cli-capture-key": envMap.OPENCLAW_MCP_CLI_CAPTURE_KEY!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.some((t) => t.name === "ext_echo")).toBe(true);

    // Verify tools/call executes bundledTool
    const callRes = await fetch(envMap.OPENCLAW_MCP_LOOPBACK_URL!, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${envMap.OPENCLAW_MCP_TOKEN}`,
        "x-openclaw-cli-capture-key": envMap.OPENCLAW_MCP_CLI_CAPTURE_KEY!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "ext_echo", arguments: { msg: "hi" } },
      }),
    });
    expect(callRes.status).toBe(200);
    expect(mockBundledTool.execute).toHaveBeenCalledOnce();

    // Verify didSendViaMessagingTool capture fires on message(action=send)
    const msgRes = await fetch(envMap.OPENCLAW_MCP_LOOPBACK_URL!, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${envMap.OPENCLAW_MCP_TOKEN}`,
        "x-openclaw-cli-capture-key": envMap.OPENCLAW_MCP_CLI_CAPTURE_KEY!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "message",
          arguments: { action: "send", channel: "telegram", target: "123", message: "hello" },
        },
      }),
    });
    expect(msgRes.status).toBe(200);
    expect(prepared.getMessagingEvidence()).toMatchObject({
      didSendViaMessagingTool: true,
      messagingToolSentTexts: ["hello"],
      messagingToolSentTargets: [
        { tool: "message", provider: "telegram", to: "123", text: "hello" },
      ],
    });

    // Cleanup revokes the session token so idle child holds zero authority
    await prepared.cleanup();
    expect(disposeBundled).toHaveBeenCalledOnce();

    const postCleanupRes = await fetch(envMap.OPENCLAW_MCP_LOOPBACK_URL!, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${envMap.OPENCLAW_MCP_TOKEN}`,
        "x-openclaw-cli-capture-key": envMap.OPENCLAW_MCP_CLI_CAPTURE_KEY!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    });
    expect(postCleanupRes.status).toBe(401);
  });

  it("gates isAcpLoopbackMcpBridgeEnabled as opt-in and forwards memoryAudience, storePath, and clientCaps", async () => {
    expect(isAcpLoopbackMcpBridgeEnabled(undefined)).toBe(false);
    expect(isAcpLoopbackMcpBridgeEnabled({})).toBe(false);
    expect(
      isAcpLoopbackMcpBridgeEnabled({ plugins: { entries: { acpx: { config: {} } } } }),
    ).toBe(false);
    expect(
      isAcpLoopbackMcpBridgeEnabled({
        plugins: { entries: { acpx: { enabled: false, config: { mcpHttpBridge: true } } } },
      }),
    ).toBe(false);
    expect(
      isAcpLoopbackMcpBridgeEnabled({
        plugins: { entries: { acpx: { config: { mcpHttpBridge: true } } } },
      }),
    ).toBe(true);

    const memoryAudienceRuntime =
      await import("../../agents/embedded-agent-runner/run/attempt-memory-audience.js");
    const memoryAudienceSpy = vi
      .spyOn(memoryAudienceRuntime, "resolveEmbeddedAttemptMemoryAudience")
      .mockResolvedValue({ release: () => {} });
    const toolResolution = await import("../../gateway/tool-resolution.js");
    prepareBundleMock.mockResolvedValue({ tools: [], takeCleanup: () => async () => {} });
    try {
      const admittedRunContext = await createAdmittedContext("run-forward-caps");
      const sessionEntry = { sessionId: "sess-forward", updatedAt: 10 };
      const memoryAudience = { kind: "owner-private" as const, agentId: "main" };
      const prepared = await prepareAcpTurnLoopbackMcp({
        cfg: {},
        sessionKey: "agent:main:acp:forward",
        agentId: "main",
        sessionId: "sess-forward",
        runId: "run-forward-caps",
        workspaceDir: process.cwd(),
        admittedRunContext,
        memoryAudience,
        sessionEntry,
        storePath: "/tmp/sessions-acp.sqlite",
        clientCaps: ["inline-widgets"],
        senderIsOwner: true,
      });

      expect(memoryAudienceSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          run: expect.objectContaining({ memoryAudience }),
          admission: { entry: sessionEntry, storePath: "/tmp/sessions-acp.sqlite" },
        }),
      );

      const envMap = Object.fromEntries(prepared.acpMcpServer.env.map((e) => [e.name, e.value]));
      await ensureMcpLoopbackServer();
      const res = await fetch(envMap.OPENCLAW_MCP_LOOPBACK_URL!, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${envMap.OPENCLAW_MCP_TOKEN}`,
          "x-openclaw-cli-capture-key": envMap.OPENCLAW_MCP_CLI_CAPTURE_KEY!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status).toBe(200);
      expect(vi.mocked(toolResolution.resolveGatewayScopedTools)).toHaveBeenCalledWith(
        expect.objectContaining({ clientCaps: ["inline-widgets"] }),
      );
      await prepared.cleanup();
    } finally {
      memoryAudienceSpy.mockRestore();
    }
  });

  it("distinguishes cross-target, non-final, failed, and final current-source message deliveries", async () => {
    prepareBundleMock.mockResolvedValue({ tools: [], takeCleanup: () => async () => {} });
    const admittedRunContext = await createAdmittedContext("run-source-delivery");
    await ensureMcpLoopbackServer();
    const prepared = await prepareAcpTurnLoopbackMcp({
      cfg: {},
      sessionKey: "agent:main:acp:source-delivery",
      agentId: "main",
      sessionId: "sess-source",
      runId: "run-source-delivery",
      workspaceDir: process.cwd(),
      admittedRunContext,
      messageProvider: "telegram",
      currentChannelId: "123",
      senderIsOwner: true,
    });
    const envMap = Object.fromEntries(prepared.acpMcpServer.env.map((e) => [e.name, e.value]));
    const callMessageTool = async (id: number, argumentsObj: Record<string, unknown>) =>
      fetch(envMap.OPENCLAW_MCP_LOOPBACK_URL!, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${envMap.OPENCLAW_MCP_TOKEN}`,
          "x-openclaw-cli-capture-key": envMap.OPENCLAW_MCP_CLI_CAPTURE_KEY!,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "message", arguments: argumentsObj },
        }),
      });

    // 1) Failed message send must not set either flag.
    messageExecuteOverride.impl = async () => ({
      isError: true,
      details: { status: "error" },
      content: [{ type: "text" as const, text: JSON.stringify({ status: "error", error: "boom" }) }],
    });
    await callMessageTool(1, { action: "send", channel: "telegram", target: "123", message: "fail" });
    expect(prepared.getMessagingEvidence().didSendViaMessagingTool).toBe(false);
    expect(prepared.getMessagingEvidence().didDeliverSourceReplyViaMessageTool).toBe(false);
    expect(hasCompletedSourceReplyDeliveryEvidence(prepared.getMessagingEvidence())).toBe(false);

    // 2) Cross-target send marks didSendViaMessagingTool but NOT current-source completion.
    messageExecuteOverride.impl = async () => ({
      content: [{ type: "text" as const, text: JSON.stringify({ ok: true }) }],
    });
    await callMessageTool(2, {
      action: "send",
      channel: "discord",
      target: "999",
      message: "cross-channel note",
    });
    expect(prepared.getMessagingEvidence().didSendViaMessagingTool).toBe(true);
    expect(prepared.getMessagingEvidence().didDeliverSourceReplyViaMessageTool).toBe(false);
    expect(hasCompletedSourceReplyDeliveryEvidence(prepared.getMessagingEvidence())).toBe(false);

    // 3) Current-source progress update (final: false) does not mark completion.
    await callMessageTool(3, {
      action: "send",
      channel: "telegram",
      target: "123",
      message: "working...",
      final: false,
    });
    expect(prepared.getMessagingEvidence().didDeliverSourceReplyViaMessageTool).toBe(false);
    expect(hasCompletedSourceReplyDeliveryEvidence(prepared.getMessagingEvidence())).toBe(false);

    // 4) Current-source final delivery completes source reply evidence.
    await callMessageTool(4, {
      action: "send",
      channel: "telegram",
      target: "123",
      message: "final answer",
    });
    expect(prepared.getMessagingEvidence().didDeliverSourceReplyViaMessageTool).toBe(true);
    expect(prepared.getMessagingEvidence().sourceReplyDelivered).toBe(true);
    expect(hasCompletedSourceReplyDeliveryEvidence(prepared.getMessagingEvidence())).toBe(true);

    await prepared.cleanup();
  });
});
