import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  wrapToolWithBeforeToolCallHook,
  type AgentHarnessAttemptParamsV2,
  type AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { materializeStaticMcpToolsForHarnessRun } from "openclaw/plugin-sdk/codex-mcp-projection";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcpxNativeToolsMcpBridge,
  fitArgsToCallDeadline,
  ownsNativeShell,
  prepareAcpxNativeToolsTurn,
  supportsAcpxNativeToolsHttpMcp,
} from "./native-tools-mcp.js";

type MaterializeStaticParams = Parameters<typeof materializeStaticMcpToolsForHarnessRun>[0];
const middlewareState = vi.hoisted(() => ({ fail: false }));
const configuredMcpState = vi.hoisted(() => ({
  materializeStatic: vi.fn(
    async (
      _params: MaterializeStaticParams,
    ): Promise<{ tools: unknown[]; dispose: () => Promise<void>; diagnosticNotice?: string }> => ({
      tools: [],
      dispose: async () => {},
    }),
  ),
  scopedFails: false,
}));
vi.mock("openclaw/plugin-sdk/codex-mcp-projection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/codex-mcp-projection")>()),
  materializeStaticMcpToolsForHarnessRun: configuredMcpState.materializeStatic,
}));
vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>()),
  materializeRequesterScopedMcpToolsForHarnessRun: async () => {
    if (configuredMcpState.scopedFails) {
      throw new Error("requester runtime failed");
    }
    return undefined;
  },
  createAgentToolResultMiddlewareRunner: () => ({
    applyToolResultMiddleware: async (event: { result: unknown }) => {
      if (middlewareState.fail) {
        throw new Error("presentation failed");
      }
      return event.result;
    },
  }),
}));

function createAttemptInput(
  tools: AnyAgentTool[],
  overrides: Partial<AgentHarnessAttemptParamsV2> = {},
): AgentHarnessAttemptParamsV2 {
  const createToolSurfaceAsync = vi.fn(async () =>
    tools.map((tool) => wrapToolWithBeforeToolCallHook(tool)),
  );
  return {
    agentId: "main",
    sessionId: "sess-1",
    sessionKey: "agent:main:main",
    sessionFile: "/tmp/sess-1.jsonl",
    workspaceDir: "/tmp/ws",
    cwd: "/tmp/ws",
    runId: "run-1",
    prompt: "hello",
    provider: "acp-antigravity",
    modelId: "gemini-test",
    model: {
      id: "gemini-test",
      provider: "acp-antigravity",
      api: "acp",
      contextWindow: 200_000,
    },
    config: {},
    timeoutMs: 30_000,
    messageChannel: "telegram",
    messageProvider: "telegram",
    hostCapabilities: {
      assertActive: vi.fn(),
      createToolSurfaceAsync,
      bindToolSurface: vi.fn((bound: AnyAgentTool[]) =>
        bound.map((tool) => wrapToolWithBeforeToolCallHook(tool)),
      ),
      runBeforeToolCall: vi.fn(async (req) => ({ blocked: false, params: req.params })),
      requestApproval: vi.fn(async () => undefined),
      waitForApproval: vi.fn(async () => undefined),
    },
    ...overrides,
  } as unknown as AgentHarnessAttemptParamsV2;
}

async function postMcp(
  url: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

describe("ownsNativeShell", () => {
  it("keeps the native shell off when policy drops exec or all tools but OpenClaw owns the shell", () => {
    expect(ownsNativeShell({ bridged: true, includeShell: true, toolNames: ["read"] })).toBe(true);
    expect(ownsNativeShell({ bridged: true, includeShell: false, toolNames: ["exec"] })).toBe(true);
    expect(ownsNativeShell({ bridged: true, includeShell: false, toolNames: ["read"] })).toBe(
      false,
    );
    expect(ownsNativeShell({ bridged: false, includeShell: true })).toBe(true);
    expect(ownsNativeShell({ bridged: false, includeShell: false, toolNames: ["exec"] })).toBe(
      false,
    );
  });
});

describe("AcpxNativeToolsMcpBridge", () => {
  let bridge: AcpxNativeToolsMcpBridge | undefined;

  afterEach(async () => {
    middlewareState.fail = false;
    await bridge?.close();
    bridge = undefined;
  });

  it("gates HTTP MCP support to declared native ACP agents", () => {
    expect(supportsAcpxNativeToolsHttpMcp("antigravity")).toBe(true);
    expect(supportsAcpxNativeToolsHttpMcp("pi")).toBe(false);
  });

  it("does not give a delayed HTTP request the next turn's authority", async () => {
    bridge = new AcpxNativeToolsMcpBridge();
    const lease = await bridge.ensureSessionRoute("delayed");
    if (!("url" in lease.mcpServer) || !("headers" in lease.mcpServer)) {
      throw new Error("expected HTTP server");
    }
    const mcpServer = lease.mcpServer;
    const callTool = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "executed" }],
    }));
    const first = {
      schemaEntries: [],
      catalogFingerprint: "first",
      isAcceptingCalls: () => true,
      callTool,
      abort: vi.fn(),
    };
    lease.attachTurn(first);
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test" },
    });
    let incoming!: ReturnType<typeof request>;
    const completed = new Promise<unknown>((resolve, reject) => {
      incoming = request(
        mcpServer.url,
        {
          method: "POST",
          headers: {
            Authorization: mcpServer.headers[0]!.value,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            Expect: "100-continue",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => resolve(JSON.parse(text)));
        },
      );
      incoming.on("error", reject);
    });
    await new Promise<void>((resolve) => {
      incoming.on("continue", resolve);
      incoming.flushHeaders();
    });
    lease.detachTurn(first);
    lease.attachTurn({ ...first, catalogFingerprint: "second" });
    incoming.end(body);
    expect(await completed).toMatchObject({
      error: { message: expect.stringContaining("No active OpenClaw turn") },
    });
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "records source-reply finality %s before failed presentation",
    async (final) => {
      const message: AnyAgentTool = {
        name: "message",
        label: "Message",
        description: "Send",
        parameters: { type: "object", properties: {}, additionalProperties: true },
        execute: async () => ({
          content: [{ type: "text", text: "sent" }],
          details: {
            messageDelivery: {
              status: "settled",
              partialDelivery: false,
              createdThreadIds: [],
              sourceReplyDelivered: true,
            },
          },
        }),
      };
      const prepared = await prepareAcpxNativeToolsTurn({
        input: createAttemptInput([message]),
        agentId: "main",
        sessionKey: "agent:main:main",
        signal: new AbortController().signal,
        assertActive: () => {},
      });
      prepared!.activate();
      middlewareState.fail = true;
      const result = await prepared!.turn.callTool(
        "message",
        {
          action: "send",
          channel: "telegram",
          to: "12345",
          message: "hello",
          final,
        },
        new AbortController().signal,
      );
      expect(result.isError).toBe(true);
      expect(prepared!.getDeliveryFacts()).toMatchObject({
        didSendViaMessagingTool: true,
        messagingToolSentTexts: ["hello"],
        messagingToolSentTargets: [expect.objectContaining({ sourceReplyFinal: final })],
      });
      expect(prepared!.getDeliveryFacts().sourceReplyDelivered).toBe(final ? true : undefined);
      await prepared!.close();
    },
  );

  it("serves configured MCP server tools and releases them when the turn closes", async () => {
    const calendarCalls: unknown[] = [];
    const getEvents: AnyAgentTool = {
      name: "mirrorcalendar__get_events",
      label: "get_events",
      description: "Calendar events",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async (_id, args) => {
        calendarCalls.push(args);
        return { content: [{ type: "text", text: "EVENTS" }], details: {} };
      },
    };
    const dispose = vi.fn(async () => {});
    configuredMcpState.materializeStatic.mockResolvedValueOnce({ tools: [getEvents], dispose });
    const read: AnyAgentTool = {
      name: "read",
      label: "Read",
      description: "Read",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    };
    const input = createAttemptInput([read]);
    const prepared = await prepareAcpxNativeToolsTurn({
      input,
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
    });
    expect(prepared!.toolNames).toEqual(["read", "mirrorcalendar__get_events"]);
    const staticCall = configuredMcpState.materializeStatic.mock.calls.at(-1)?.[0];
    expect([...(staticCall?.reservedToolNames ?? [])]).toEqual(["read"]);
    const approve = staticCall!.requestInteractiveCodexApproval!;
    const approval = {
      safeToolName: "mirrorcalendar__get_events",
      toolCallId: "call-1",
      serverName: "mirrorcalendar",
      toolName: "get_events",
      mode: "prompt" as const,
      isActive: () => true,
    };
    await expect(approve(approval)).rejects.toThrow("approval not granted");
    vi.mocked(input.hostCapabilities.requestApproval).mockResolvedValueOnce({ id: "a1" });
    vi.mocked(input.hostCapabilities.waitForApproval).mockResolvedValueOnce({
      decision: "allow-once",
      terminalReason: "user",
    });
    await expect(approve(approval)).resolves.toBeUndefined();
    expect(input.hostCapabilities.bindToolSurface).toHaveBeenCalledWith([getEvents], {
      cwd: "/tmp/ws",
    });
    prepared!.activate();
    const result = await prepared!.turn.callTool(
      "mirrorcalendar__get_events",
      { day: "today" },
      new AbortController().signal,
    );
    expect(JSON.stringify(result)).toContain("EVENTS");
    expect(calendarCalls).toEqual([{ day: "today" }]);
    await prepared!.close();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("gives unattended scheduled runs no MCP approval prompts and tells the model what is missing even when no tool is left", async () => {
    const notice = "Configured MCP is incomplete for this run: mirrorcalendar unavailable.";
    configuredMcpState.materializeStatic.mockResolvedValueOnce({
      tools: [],
      dispose: async () => {},
      diagnosticNotice: notice,
    });
    const read: AnyAgentTool = {
      name: "read",
      label: "Read",
      description: "Read",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    };
    const notices: string[] = [];
    const prepared = await prepareAcpxNativeToolsTurn({
      input: createAttemptInput([read], {
        trigger: "cron",
        scheduledToolPolicy: { version: 1, mode: "trusted" },
        toolsAllow: ["mirrorcalendar__get_events"],
      }),
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
      onMcpNotice: (value) => notices.push(value),
    });
    const staticCall = configuredMcpState.materializeStatic.mock.calls.at(-1)?.[0];
    expect(staticCall?.requestInteractiveCodexApproval).toBeUndefined();
    expect(prepared).toBeUndefined();
    expect(notices).toEqual([notice]);
  });

  it("lets a cron job be created in a turn without configured MCP tools", async () => {
    const read: AnyAgentTool = {
      name: "read",
      label: "Read",
      description: "Read",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    };
    const input = createAttemptInput([read]);
    const prepared = await prepareAcpxNativeToolsTurn({
      input,
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
    });
    const options = vi
      .mocked(input.hostCapabilities.createToolSurfaceAsync!)
      .mock.calls.at(-1)?.[0];
    expect(options?.cronCreatorToolAllowlistCaptureRef?.value).toBeDefined();
    await prepared!.close();
  });

  it("lets a cron job created in this turn keep the configured MCP tools the turn sees", async () => {
    const getEvents: AnyAgentTool = {
      name: "mirrorcalendar__get_events",
      label: "get_events",
      description: "Calendar events",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    };
    configuredMcpState.materializeStatic.mockResolvedValueOnce({
      tools: [getEvents],
      dispose: async () => {},
    });
    const read: AnyAgentTool = {
      name: "read",
      label: "Read",
      description: "Read",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    };
    const input = createAttemptInput([read]);
    const prepared = await prepareAcpxNativeToolsTurn({
      input,
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
    });
    const options = vi
      .mocked(input.hostCapabilities.createToolSurfaceAsync!)
      .mock.calls.at(-1)?.[0];
    const names = (options?.cronCreatorToolAllowlistRef ?? []).map((entry) =>
      typeof entry === "string" ? entry : entry.name,
    );
    expect(names).toEqual(expect.arrayContaining(["read", "mirrorcalendar__get_events"]));
    expect(options?.cronCreatorToolAllowlistCaptureRef?.value).toBeDefined();
    await prepared!.close();
  });

  it("keeps served MCP tools and says only requester-scoped ones are missing when that step fails", async () => {
    configuredMcpState.scopedFails = true;
    const getEvents: AnyAgentTool = {
      name: "mirrorcalendar__get_events",
      label: "get_events",
      description: "Calendar events",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    };
    configuredMcpState.materializeStatic.mockResolvedValueOnce({
      tools: [getEvents],
      dispose: async () => {},
    });
    try {
      const notices: string[] = [];
      const prepared = await prepareAcpxNativeToolsTurn({
        input: createAttemptInput([]),
        agentId: "main",
        sessionKey: "agent:main:main",
        signal: new AbortController().signal,
        assertActive: () => {},
        onMcpNotice: (value) => notices.push(value),
      });
      expect(prepared!.toolNames).toEqual(["mirrorcalendar__get_events"]);
      expect(notices).toEqual([
        expect.stringMatching(/^Requester-scoped configured MCP tools are unavailable/),
      ]);
      await prepared!.close();
    } finally {
      configuredMcpState.scopedFails = false;
    }
  });

  it("leaves configured MCP servers out of workspace-only turns", async () => {
    const calls = configuredMcpState.materializeStatic.mock.calls.length;
    const read: AnyAgentTool = {
      name: "read",
      label: "Read",
      description: "Read",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    };
    const prepared = await prepareAcpxNativeToolsTurn({
      input: createAttemptInput([read], { requireWorkspaceOnly: true }),
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
    });
    expect(prepared!.toolNames).toEqual(["read"]);
    expect(configuredMcpState.materializeStatic.mock.calls.length).toBe(calls);
    await prepared!.close();
  });

  it("keeps OpenClaw tools when configured MCP servers fail to start", async () => {
    configuredMcpState.materializeStatic.mockRejectedValueOnce(new Error("spawn failed"));
    const warn = vi.fn();
    const read: AnyAgentTool = {
      name: "read",
      label: "Read",
      description: "Read",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    };
    const prepared = await prepareAcpxNativeToolsTurn({
      input: createAttemptInput([read]),
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
      logger: { warn },
    });
    expect(prepared!.toolNames).toEqual(["read"]);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("configured MCP servers unavailable");
    await prepared!.close();
  });

  it("does not record edit text as a new send", async () => {
    const message: AnyAgentTool = {
      name: "message",
      label: "Message",
      description: "Edit",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({
        content: [],
        details: {
          messageDelivery: { status: "settled", partialDelivery: false, createdThreadIds: [] },
        },
      }),
    };
    const prepared = await prepareAcpxNativeToolsTurn({
      input: createAttemptInput([message]),
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
    });
    prepared!.activate();
    await prepared!.turn.callTool(
      "message",
      { action: "edit", message: "replacement" },
      new AbortController().signal,
    );
    expect(prepared!.getDeliveryFacts().messagingToolSentTexts).toEqual([]);
    await prepared!.close();
  });

  it("serves only the run's allowed tools, and none to a deny-all run", async () => {
    const tools = ["web_search", "cron", "sessions_spawn"].map((name): AnyAgentTool => ({
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [], details: {} }),
    }));
    const prepare = (toolsAllow: string[]) =>
      prepareAcpxNativeToolsTurn({
        input: createAttemptInput(tools, { toolsAllow }),
        agentId: "main",
        sessionKey: "agent:main:main",
        signal: new AbortController().signal,
        assertActive: () => {},
      });
    const narrowed = await prepare(["web_search"]);
    expect(narrowed!.turn.schemaEntries.map((entry) => entry.name)).toEqual(["web_search"]);
    await narrowed!.close();
    expect(await prepare([])).toBeUndefined();
  });

  it("keeps the message tool for a message-tool-only reply under a narrowed allowlist", async () => {
    const tools = ["web_search", "message"].map((name): AnyAgentTool => ({
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    }));
    const prepared = await prepareAcpxNativeToolsTurn({
      input: createAttemptInput(tools, {
        toolsAllow: ["web_search"],
        sourceReplyDeliveryMode: "message_tool_only",
      }),
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
    });
    expect(prepared!.toolNames).toContain("message");
    await prepared!.close();
  });

  it("records the current chat as the target of a send without one", async () => {
    const message: AnyAgentTool = {
      name: "message",
      label: "Message",
      description: "Send",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({
        content: [],
        details: {
          messageDelivery: { status: "settled", partialDelivery: false, createdThreadIds: [] },
        },
      }),
    };
    const prepared = await prepareAcpxNativeToolsTurn({
      input: createAttemptInput([message], { currentChannelId: "12345" }),
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
    });
    prepared!.activate();
    await prepared!.turn.callTool(
      "message",
      { action: "send", message: "done" },
      new AbortController().signal,
    );
    expect(prepared!.getDeliveryFacts().messagingToolSentTargets).toHaveLength(1);
    await prepared!.close();
  });

  it("reports each tool outcome to the host and keeps the last tool error", async () => {
    const failing: AnyAgentTool = {
      name: "cron",
      label: "Cron",
      description: "Cron",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => {
        throw new Error("scheduler offline");
      },
    };
    const lastToolError = { toolName: "cron", error: "scheduler offline" };
    const observeToolTerminal = vi.fn(() => ({ lastToolError }));
    const prepared = await prepareAcpxNativeToolsTurn({
      input: createAttemptInput([failing], {
        observeToolTerminal,
      } as unknown as Partial<AgentHarnessAttemptParamsV2>),
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
    });
    prepared!.activate();
    await prepared!.turn.callTool("cron", { action: "add" }, new AbortController().signal);
    expect(observeToolTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "cron", outcome: "failure", executionStarted: true }),
    );
    expect(prepared!.getDeliveryFacts().lastToolError).toEqual(lastToolError);
    expect(prepared!.getDeliveryFacts().successfulCronAdds).toBe(0);
    await prepared!.close();
  });

  it("reports accepted child sessions and cron additions", async () => {
    const spawn: AnyAgentTool = {
      name: "sessions_spawn",
      label: "Spawn",
      description: "Spawn",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({
        content: [],
        details: { status: "accepted", runId: "child-run", childSessionKey: "agent:main:child" },
      }),
    };
    const cron: AnyAgentTool = {
      name: "cron",
      label: "Cron",
      description: "Cron",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({ content: [], details: {} }),
    };
    const prepared = await prepareAcpxNativeToolsTurn({
      input: createAttemptInput([spawn, cron]),
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
    });
    prepared!.activate();
    await prepared!.turn.callTool("sessions_spawn", { task: "x" }, new AbortController().signal);
    await prepared!.turn.callTool("cron", { action: "add" }, new AbortController().signal);
    const facts = prepared!.getDeliveryFacts();
    expect(facts.acceptedSessionSpawns.map((entry) => entry.childSessionKey)).toEqual([
      "agent:main:child",
    ]);
    expect(facts.successfulCronAdds).toBe(1);
    await prepared!.close();
  });

  it("rejects browser Origin headers on the HTTP MCP bridge", async () => {
    bridge = new AcpxNativeToolsMcpBridge();
    const lease = await bridge.ensureSessionRoute("origin-check");
    if (!("url" in lease.mcpServer) || !("headers" in lease.mcpServer)) {
      throw new Error("expected HTTP server");
    }
    const res = await fetch(lease.mcpServer.url, {
      method: "POST",
      headers: {
        Authorization: lease.mcpServer.headers[0]!.value,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(403);
  });
  it("serves authenticated HTTP MCP tools during a turn and fails closed after detach", async () => {
    bridge = new AcpxNativeToolsMcpBridge();
    const executeEcho = vi.fn(async (_id: string, args: unknown) => ({
      content: [{ type: "text" as const, text: `echo:${JSON.stringify(args)}` }],
      details: { ok: true },
    }));
    const executeMessage = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "sent" }],
      details: { ok: true, messageId: "sent-1", chatId: "12345" },
    }));
    const echoTool: AnyAgentTool = {
      name: "memory_search",
      description: "Search memory",
      parameters: {
        anyOf: [
          {
            type: "object",
            properties: { query: { type: "string" }, limit: { type: "number" } },
            required: ["query"],
          },
          {
            type: "object",
            properties: { query: { type: "string" }, scope: { type: "string" } },
            required: ["query"],
          },
        ],
      },
      execute: executeEcho,
    } as unknown as AnyAgentTool;
    const messageTool: AnyAgentTool = {
      name: "message",
      description: "Send a chat message",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string" },
          message: { type: "string" },
          to: { type: "string" },
        },
      },
      execute: executeMessage,
    } as unknown as AnyAgentTool;

    const brokenTool: AnyAgentTool = {
      name: "broken_schema",
      description: "Has a schema the runtime rejects",
      parameters: { type: "object", properties: { score: { type: "number", maximum: Infinity } } },
      execute: vi.fn(),
    } as unknown as AnyAgentTool;

    const onAgentToolResult = vi.fn();
    const input = createAttemptInput([echoTool, messageTool, brokenTool], { onAgentToolResult });
    const ac = new AbortController();
    const prepared = await prepareAcpxNativeToolsTurn({
      input,
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: ac.signal,
      assertActive: () => input.hostCapabilities.assertActive(),
    });
    expect(prepared).toBeDefined();

    const lease = await bridge.ensureSessionRoute("agent:main:harness:acp-antigravity:sess-1");
    expect("type" in lease.mcpServer && lease.mcpServer.type).toBe("http");
    if (!("type" in lease.mcpServer) || lease.mcpServer.type !== "http") {
      throw new Error("expected http MCP server");
    }
    const url = lease.mcpServer.url;
    const authHeader = lease.mcpServer.headers.find((h) => h.name === "Authorization")?.value ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "");

    lease.attachTurn(prepared!.turn);
    const premature = await postMcp(
      url,
      {
        jsonrpc: "2.0",
        id: 0,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "early" } },
      },
      token,
    );
    expect(premature.json).toMatchObject({
      error: { message: expect.stringContaining("No active OpenClaw turn") },
    });
    expect(executeEcho).not.toHaveBeenCalled();
    prepared!.activate();

    expect((await postMcp(url, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await postMcp(url, { jsonrpc: "2.0", id: 1, method: "ping" }, "wrong")).status).toBe(
      401,
    );

    const init = await postMcp(
      url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      },
      token,
    );
    expect(init.status).toBe(200);
    expect(init.json).toMatchObject({
      id: 1,
      result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } },
    });

    const notif = await postMcp(
      url,
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      token,
    );
    expect(notif.status).toBe(202);

    const listed = await postMcp(url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, token);
    expect(listed.status).toBe(200);
    expect(listed.json).toMatchObject({
      result: {
        tools: [
          { name: "memory_search", inputSchema: { anyOf: expect.any(Array) } },
          { name: "message" },
        ],
      },
    });
    expect(JSON.stringify(listed.json)).not.toContain("broken_schema");

    const called = await postMcp(
      url,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "antigravity" } },
      },
      token,
    );
    expect(called.status).toBe(200);
    expect(called.json).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { content: [{ type: "text", text: 'echo:{"query":"antigravity"}' }] },
    });
    expect(executeEcho).toHaveBeenCalledTimes(1);
    expect(onAgentToolResult).toHaveBeenCalledTimes(1);

    const invalid = await postMcp(
      url,
      {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "memory_search", arguments: {} },
      },
      token,
    );
    expect(invalid.json).toMatchObject({ result: { isError: true } });
    expect(executeEcho).toHaveBeenCalledTimes(1);

    const sent = await postMcp(
      url,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "message",
          arguments: { action: "send", message: "progress update", to: "12345" },
        },
      },
      token,
    );
    expect(sent.status).toBe(200);
    expect(prepared!.getDeliveryFacts().didSendViaMessagingTool).toBe(true);
    expect(prepared!.getDeliveryFacts().messagingToolSentTexts).toEqual(["progress update"]);

    lease.detachTurn(prepared!.turn);
    await prepared!.close();
    const afterDetach = await postMcp(
      url,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "stale" } },
      },
      token,
    );
    expect(afterDetach.status).toBe(200);
    expect(afterDetach.json).toMatchObject({
      id: 5,
      error: { message: expect.stringContaining("No active OpenClaw turn") },
    });
    expect(executeEcho).toHaveBeenCalledTimes(1);

    const uncommittedLease = await bridge.ensureSessionRoute(
      "agent:main:harness:acp-antigravity:sess-1",
    );
    expect(uncommittedLease.previousCatalogFingerprint).toBeUndefined();
    lease.commitCatalog(prepared!.turn.catalogFingerprint);
    const nextLease = await bridge.ensureSessionRoute("agent:main:harness:acp-antigravity:sess-1");
    expect(nextLease.previousCatalogFingerprint).toBe(prepared!.turn.catalogFingerprint);

    expect(bridge.retireSessionRoute("agent:main:harness:acp-antigravity:sess-1")).toBe(true);
    expect(bridge.retireSessionRoute("agent:main:harness:acp-antigravity:sess-1")).toBe(false);
    expect((await postMcp(url, { jsonrpc: "2.0", id: 6, method: "ping" }, token)).status).toBe(401);
  });

  it("answers every tool call before Antigravity's tool limit, so no call is repeated", async () => {
    bridge = new AcpxNativeToolsMcpBridge({ toolCallDeadlineMs: 50 });
    let waitSignal: AbortSignal | undefined;
    const waitTool = {
      name: "agents_wait",
      description: "Wait for helpers",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(
        (_id: string, _args: unknown, signal?: AbortSignal) =>
          new Promise(() => {
            waitSignal = signal;
          }),
      ),
    } as unknown as AnyAgentTool;
    const input = createAttemptInput([waitTool]);
    const prepared = await prepareAcpxNativeToolsTurn({
      input,
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => input.hostCapabilities.assertActive(),
    });
    const lease = await bridge.ensureSessionRoute("agent:main:harness:acp-antigravity:sess-1");
    if (!("type" in lease.mcpServer) || lease.mcpServer.type !== "http") {
      throw new Error("expected http MCP server");
    }
    const token = lease.mcpServer.headers[0]!.value.replace(/^Bearer\s+/i, "");
    lease.attachTurn(prepared!.turn);
    prepared!.activate();

    const called = await postMcp(
      lease.mcpServer.url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agents_wait", arguments: {} },
      },
      token,
    );
    expect(called.json).toMatchObject({
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: expect.stringContaining("check its effects before calling it again"),
          },
        ],
      },
    });
    expect(waitSignal?.aborted).toBe(true);
  });

  it("runs a blocking exec as one that returns a running handle when it could outlive the limit", () => {
    expect(fitArgsToCallDeadline("exec", { command: "make", awaitResults: true })).toEqual({
      command: "make",
      awaitResults: false,
      yieldMs: 120_000,
    });
    expect(
      fitArgsToCallDeadline("exec", { command: "make", awaitResults: true, timeoutSeconds: 900 }),
    ).toMatchObject({ awaitResults: false, timeoutSeconds: 900 });
    const killedInTime = { command: "make", awaitResults: true, timeoutSeconds: 600 };
    expect(fitArgsToCallDeadline("exec", killedInTime)).toBe(killedInTime);
    const plain = { command: "ls", yieldMs: 5_000 };
    expect(fitArgsToCallDeadline("exec", plain)).toBe(plain);
    const other = { awaitResults: true };
    expect(fitArgsToCallDeadline("agents_wait", other)).toBe(other);
  });

  it("evicts idle routes after TTL and logs message delivery metadata without body text", async () => {
    const info = vi.fn();
    const warn = vi.fn();
    bridge = new AcpxNativeToolsMcpBridge({ logger: { info, warn }, idleRouteTtlMs: 0 });
    const lease1 = await bridge.ensureSessionRoute("stale-route");
    if (!("url" in lease1.mcpServer) || !("headers" in lease1.mcpServer)) {
      throw new Error("expected HTTP server");
    }
    expect(lease1.mcpServer.name).toBe("openclaw-native-tools");
    await bridge.ensureSessionRoute("fresh-route");
    expect(
      (
        await postMcp(
          lease1.mcpServer.url,
          { jsonrpc: "2.0", id: 1, method: "ping" },
          lease1.mcpServer.headers[0]!.value.replace(/^Bearer\s+/, ""),
        )
      ).status,
    ).toBe(401);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("rejected auth status=401"));

    const message: AnyAgentTool = {
      name: "message",
      label: "Message",
      description: "Send",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => ({
        content: [{ type: "text", text: "sent" }],
        details: {
          messageDelivery: {
            status: "settled",
            partialDelivery: false,
            createdThreadIds: [],
            sourceReplyDelivered: true,
          },
        },
      }),
    };
    const prepared = await prepareAcpxNativeToolsTurn({
      input: {
        ...createAttemptInput([message]),
        messageToolFinalByDefault: false,
        sourceReplyDeliveryMode: "message_tool_only",
      },
      agentId: "main",
      sessionKey: "agent:main:main",
      signal: new AbortController().signal,
      assertActive: () => {},
      logger: { info, warn },
    });
    prepared!.activate();
    await prepared!.turn.callTool(
      "message",
      { action: "send", channel: "telegram", to: "12345", message: "SECRET-BODY-TEXT" },
      new AbortController().signal,
    );
    expect(prepared!.getDeliveryFacts().messagingToolSentTargets).toMatchObject([
      { sourceReplyFinal: false },
    ]);
    expect(prepared!.getDeliveryFacts().sourceReplyDelivered).toBeUndefined();
    const deliveryLog = info.mock.calls.map(([line]) => String(line)).join("\n");
    expect(deliveryLog).toContain("acpx-native-tools-mcp: message-delivery");
    expect(deliveryLog).not.toContain("SECRET-BODY-TEXT");
    await prepared!.close();
  });

  it("writes and cleans up per-session native shell markers safely", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "acpx-native-shell-marker-"));
    try {
      bridge = new AcpxNativeToolsMcpBridge({ stateDir });
      const markerDir = path.join(stateDir, "acpx-native-shell");
      const m1 = path.join(markerDir, "conv-1");
      const m2 = path.join(markerDir, "conv-2");

      await bridge.ensureSessionRoute("res-1");
      await bridge.ensureSessionRoute("res-2");
      bridge.syncNativeShellMarker("res-1", "conv-1", true);
      expect(existsSync(m1)).toBe(true);

      const m3 = path.join(markerDir, "conv-3");
      bridge.syncNativeShellMarker("res-none", "conv-3", true);
      expect(existsSync(m3)).toBe(true);
      expect(bridge.retireSessionRoute("res-none")).toBe(false);
      expect(existsSync(m3)).toBe(false);

      expect(() => bridge!.syncNativeShellMarker("res-2", "../escape", true)).toThrow();
      expect(() => bridge!.syncNativeShellMarker("res-2", undefined, true)).toThrow();
      expect(existsSync(path.join(stateDir, "escape"))).toBe(false);

      bridge.syncNativeShellMarker("res-1", "conv-2", true);
      expect(existsSync(m1)).toBe(false);
      expect(existsSync(m2)).toBe(true);

      bridge.syncNativeShellMarker("res-1", "conv-2", false);
      expect(existsSync(m2)).toBe(false);

      bridge.syncNativeShellMarker("res-1", "conv-1", true);
      bridge.syncNativeShellMarker("res-2", "conv-2", true);
      bridge.retireSessionRoute("res-1");
      expect(existsSync(m1)).toBe(false);
      expect(existsSync(m2)).toBe(true);

      await bridge.close();
      expect(existsSync(m2)).toBe(false);
      expect(() => bridge!.syncNativeShellMarker("res-1", "conv-1", true)).toThrow();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
