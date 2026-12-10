import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  capture: undefined as
    | undefined
    | {
        captureKey: string;
        onRequestStart?: () => void;
        onToolCallStart?: (call: { toolName: string; args: Record<string, unknown> }) => unknown;
        onToolCallResult: (call: Record<string, unknown>) => void;
      },
  transfers: [] as Array<{ sourceToken: string; targetToken: string }>,
  revoked: 0,
  runPolicyDenied: [] as string[],
  idle: true,
  deactivateThrows: false,
  fenced: true,
  duringDrain: undefined as undefined | (() => Promise<unknown>),
  cleared: 0,
  deactivated: 0,
  grantToolsAllow: undefined as string[] | undefined,
  contextRun: undefined as Record<string, unknown> | undefined,
  mintOptions: undefined as
    | { bindQuestionAnswerAuthority?: () => unknown; toolAuth?: unknown }
    | undefined,
}));

// mock-isolation: the real module starts a Gateway MCP loopback server.
vi.mock("../cli-runner/prepare-mcp.js", () => ({
  startCliMcpLoopbackRuntime: async () => ({ port: 4321, ownerToken: "owner" }),
  prepareCliMcpToolProjection: async (
    params: object,
    { context }: { context: { excludedToolNames?: string[] } },
  ) => ({
    params: { ...params, admittedRunContext: { runId: "run-1" } },
    tools: [
      { name: "message", description: "send", parameters: { type: "object", properties: {} } },
      { name: "exec", description: "shell", parameters: { type: "object", properties: {} } },
      {
        name: "web_fetch",
        description: "fetch",
        parameters: { type: "object", properties: {} },
        resultContentSource: "network",
      },
      {
        name: "sessions_yield",
        description: "yield",
        parameters: { type: "object", properties: {} },
      },
    ]
      .filter((tool) => !context.excludedToolNames?.includes(tool.name))
      .map((tool) =>
        state.runPolicyDenied.includes(tool.name)
          ? markAgentToolExecutionUnavailable(tool, true)
          : tool,
      ),
    grantAudience: {},
  }),
  prepareCliMcpGrant: (_run: unknown, options: { tools: { name: string }[] }) => {
    state.grantToolsAllow = options.tools.map((tool) => tool.name);
    return { mcpGrant: { context: { sessionKey: "agent:main:main" } } };
  },
}));
// mock-isolation: records the run the grant context is built for.
vi.mock("../cli-runner/mcp-grant-context.js", () => ({
  buildCliMcpGrantContext: (params: { run: Record<string, unknown> }) => {
    state.contextRun = params.run;
    const sessionKey = params.run.sessionKey === "main" ? "agent:main:main" : params.run.sessionKey;
    return { sessionKey, runId: "run-1" };
  },
}));
// mock-isolation: the real module leases memory-search state for the session.
vi.mock("../cli-runner/mcp-memory-audience.js", () => ({
  resolveCliMcpMemoryAudience: async () => ({ memoryAudience: undefined, release: () => {} }),
}));
// mock-isolation: the real module mints grants in the Gateway's process-wide store.
vi.mock("../cli-runner/mcp-client-grant.js", () => ({
  mintCliMcpClientGrant: async (_run: unknown, _agentId: string, options: object) => {
    state.mintOptions = options;
    return {
      grant: { token: "minted" },
      cleanup: async () => {
        state.revoked += 1;
      },
    };
  },
}));
// mock-isolation: the real store is process-wide Gateway state.
vi.mock("../../gateway/mcp-grant-store.js", () => ({
  bindMcpLoopbackClientGrantAdmission: () => true,
  transferMcpLoopbackClientGrant: (params: { sourceToken: string; targetToken: string }) => {
    state.transfers.push(params);
    return true;
  },
  activateMcpLoopbackClientGrantCapture: () => ({}),
  deactivateMcpLoopbackClientGrantCapture: () => {
    state.deactivated += 1;
    if (state.deactivateThrows) {
      throw new Error("deactivate failed");
    }
    return state.fenced;
  },
}));
// mock-isolation: the real module registers captures on the running loopback server.
vi.mock("../../gateway/mcp-http.loopback-runtime.js", () => ({
  beginMcpLoopbackToolCallCapture: (capture: NonNullable<typeof state.capture>) => {
    state.capture = capture;
  },
  waitForMcpLoopbackToolCallCaptureIdle: async () => {
    await state.duringDrain?.();
    return state.idle;
  },
  clearMcpLoopbackToolCallCapture: () => {
    state.cleared += 1;
  },
}));

const { markAgentToolExecutionUnavailable } = await import("../agent-tool-availability.js");
const { openHarnessToolLoopback } = await import("./host-tool-loopback.js");
const { attachInternalToolResultContentSource } = await import(
  "../../../packages/agent-core/src/internal-hooks.js"
);
const { createAgentTurnTaintState } = await import(
  "../embedded-agent-runner/run/turn-taint-state.js"
);
const untrustedMemoryResult = () =>
  attachInternalToolResultContentSource({ content: [] }, "untrusted-memory");

const QUESTION_AUTHORITY = { sessionKey: "agent:main:main" };

async function open(options = {}, attemptOverrides = {}, signal?: AbortSignal) {
  const loopback = await openHarnessToolLoopback({
    attempt: {
      agentId: "main",
      sessionKey: "agent:main:main",
      provider: "p",
      modelId: "m",
      sandboxSessionKey: "agent:main:telegram:direct:1001",
      senderId: null,
      ...attemptOverrides,
    } as unknown as Parameters<typeof openHarnessToolLoopback>[0]["attempt"],
    config: {},
    assertActive: () => {},
    signal,
    questionAnswerAuthority: QUESTION_AUTHORITY as never,
    options,
  });
  if (!loopback || !state.capture) {
    throw new Error("loopback did not open");
  }
  return { loopback, capture: state.capture };
}

describe("openHarnessToolLoopback", () => {
  beforeEach(() => {
    state.capture = undefined;
    state.transfers = [];
    state.revoked = 0;
    state.runPolicyDenied = [];
    state.idle = true;
    state.deactivateThrows = false;
    state.fenced = true;
    state.duringDrain = undefined;
    state.cleared = 0;
    state.deactivated = 0;
  });

  it("serves each turn's grant on the session's stable bearer", async () => {
    const { loopback } = await open({ excludedTools: ["sessions_yield"] });
    const { bearer } = loopback;
    expect(bearer).toMatch(/^[0-9a-f]{64}$/u);
    expect(loopback.url).toBe("http://127.0.0.1:4321/mcp");
    expect(loopback.headers.Authorization).toBe(`Bearer ${bearer}`);
    expect(loopback.headers["x-openclaw-cli-capture-key"]).toMatch(/^[0-9a-f]{64}$/u);
    expect(loopback.toolNames).toEqual(["message", "web_fetch"]);
    expect(state.grantToolsAllow).toEqual(["message", "web_fetch"]);
    await loopback.close();
    const next = await open({
      bearer,
      hostOwnedTools: ["exec"],
      excludedTools: ["sessions_yield"],
    });
    expect(next.loopback.bearer).toBe(bearer);
    expect(state.grantToolsAllow).toEqual(["message", "exec", "web_fetch"]);
    expect(state.transfers).toEqual([
      expect.objectContaining({ sourceToken: "minted", targetToken: bearer }),
      expect.objectContaining({ sourceToken: "minted", targetToken: bearer }),
    ]);
  });

  it("serves a fresh bearer for one core did not issue to this session", async () => {
    const { loopback } = await open();
    await loopback.close();
    const other = await open({ bearer: loopback.bearer }, { sessionKey: "agent:main:other" });
    expect(other.loopback.bearer).not.toBe(loopback.bearer);
    const alias = await open({ bearer: loopback.bearer }, { sessionKey: "main" });
    expect(alias.loopback.bearer).toBe(loopback.bearer);
    expect((await open({ bearer: "short" })).loopback.bearer).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("gives a turn that overlaps an open or closing one its own bearer", async () => {
    const first = await open();
    const overlapping = await open({ bearer: first.loopback.bearer });
    expect(overlapping.loopback.bearer).not.toBe(first.loopback.bearer);
    let drained!: () => void;
    state.duringDrain = () =>
      new Promise<void>((resolve) => {
        drained = resolve;
      });
    const closing = first.loopback.close();
    await vi.waitFor(() => expect(drained).toBeDefined());
    const next = await open({ bearer: first.loopback.bearer });
    expect(next.loopback.bearer).not.toBe(first.loopback.bearer);
    drained();
    await closing;
  });

  it("serves no message tool to a run whose own delivery owns the reply", async () => {
    const { loopback } = await open({}, { disableMessageTool: true });
    expect(loopback.toolNames).not.toContain("message");
  });

  it("keeps a host-owned coding tool named by an alias", async () => {
    await open({ hostOwnedTools: ["bash"] });
    expect(state.grantToolsAllow).toContain("exec");
  });

  it("gives the grant the attempt's tool auth profiles", async () => {
    const store = { profiles: {} };
    await open({}, { authProfileStore: { profiles: { model: {} } }, toolAuthProfileStore: store });
    expect(state.mintOptions?.toolAuth).toEqual(expect.objectContaining({ store }));
  });

  it("leaves tools the run policy denies out of the grant", async () => {
    state.runPolicyDenied = ["exec"];
    const { loopback } = await open({
      hostOwnedTools: ["exec"],
      excludedTools: ["sessions_yield"],
    });
    expect(state.grantToolsAllow).toEqual(["message", "web_fetch"]);
    expect(loopback.toolNames).toEqual(["message", "web_fetch"]);
  });

  it("builds tools for the attempt's policy session and question authority", async () => {
    await open();
    expect(state.contextRun).toMatchObject({
      runtimePolicySessionKey: "agent:main:telegram:direct:1001",
      model: "m",
      senderId: undefined,
    });
    expect(state.mintOptions?.bindQuestionAnswerAuthority?.()).toBe(QUESTION_AUTHORITY);
  });

  it("returns message, spawn and cron facts from the captured calls, then revokes", async () => {
    const { loopback, capture } = await open();
    capture.onToolCallStart?.({ toolName: "message", args: {} });
    capture.onToolCallResult({
      toolName: "message",
      args: { action: "send", target: "chat-1", message: "hello" },
      outcome: "completed",
      result: {
        content: [{ type: "text", text: "sent" }],
        details: {
          messageDelivery: {
            status: "settled",
            partialDelivery: false,
            createdThreadIds: [],
            sourceReplyDelivered: true,
          },
        },
      },
    });
    capture.onToolCallResult({
      toolName: "sessions_spawn",
      args: {},
      outcome: "completed",
      result: { details: { status: "accepted", runId: "r2", childSessionKey: "agent:main:sub" } },
    });
    capture.onToolCallResult({
      toolName: "automations",
      args: { action: "add" },
      outcome: "completed",
      result: {},
    });
    capture.onToolCallResult({
      toolName: "automations",
      args: { action: "add" },
      outcome: "failed",
    });
    const facts = await loopback.close();
    expect(facts).toMatchObject({
      didSendViaMessagingTool: true,
      sourceReplyDelivered: true,
      messagingToolSentTexts: ["hello"],
      toolCallCount: 1,
      successfulCronAdds: 1,
      acceptedSessionSpawns: [expect.objectContaining({ runId: "r2" })],
    });
    expect(state.revoked).toBe(1);
    await loopback.close();
    expect(state.revoked).toBe(1);
  });

  it("counts a confirmed send on the turn's own route as its final reply", async () => {
    const { loopback, capture } = await open(
      {},
      { sourceReplyDeliveryMode: "message_tool_only", messageChannel: "telegram" },
    );
    capture.onToolCallResult({
      toolName: "message",
      args: { action: "send", message: "MSG-OK" },
      outcome: "completed",
      result: {
        details: {
          messageDelivery: { status: "settled", partialDelivery: false, createdThreadIds: [] },
        },
      },
    });
    expect(await loopback.close()).toMatchObject({
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSentTexts: ["MSG-OK"],
    });
  });

  it("does not count a progress send as the turn's reply", async () => {
    const { loopback, capture } = await open(
      {},
      { sourceReplyDeliveryMode: "message_tool_only", messageChannel: "telegram" },
    );
    capture.onToolCallResult({
      toolName: "message",
      args: { action: "send", message: "MSG-OK", final: false },
      outcome: "completed",
      result: {
        details: {
          messageDelivery: {
            status: "settled",
            partialDelivery: false,
            createdThreadIds: [],
            [Symbol.for("openclaw.messageDelivery.progressPost")]: {
              text: "MSG-OK",
              normalized: "msg-ok",
              channel: "telegram",
              messageIds: ["1"],
            },
          },
        },
      },
    });
    const facts = await loopback.close();
    expect(facts.didSendViaMessagingTool).toBe(true);
    expect(facts.didDeliverSourceReplyViaMessageTool).toBeUndefined();
    expect(facts.messagingToolSentTexts).toEqual([]);
  });

  it.each([
    ["a network tool's result", true, "web_fetch", { content: [] }],
    ["an untrusted-memory result", true, "memory_get", untrustedMemoryResult()],
    ["a local tool's result", false, "message", { content: [] }],
  ])("%s taints the turn: %s", async (_case, tainted, toolName, result) => {
    const taint = createAgentTurnTaintState();
    const { loopback, capture } = await open({}, { onToolOutcome: taint.observe });
    capture.onToolCallResult({ toolName, args: {}, outcome: "completed", result });
    await loopback.close();
    expect(taint.isTainted()).toBe(tainted);
  });

  it("returns media a tool produced", async () => {
    const { loopback, capture } = await open();
    capture.onToolCallResult({
      toolName: "tts",
      args: {},
      outcome: "completed",
      result: {
        content: [{ type: "text", text: "Generated media." }],
        details: { media: { mediaUrl: "/tmp/reply.opus", trustedLocalMedia: true } },
      },
    });
    const facts = await loopback.close();
    expect(facts.toolMediaUrls).toEqual(["/tmp/reply.opus"]);
    expect(facts.toolTrustedLocalMedia).toBe(true);
  });

  it("counts a send still in flight at close as sent, so a retry cannot repeat it", async () => {
    const { loopback, capture } = await open();
    capture.onToolCallStart?.({ toolName: "message", args: { action: "send", message: "hi" } });
    state.idle = false;
    expect((await loopback.close()).didSendViaMessagingTool).toBe(true);
  });

  it("retires the bearer when a call outlives the drain", async () => {
    const { loopback } = await open();
    state.idle = false;
    await loopback.close();
    expect((await open({ bearer: loopback.bearer })).loopback.bearer).not.toBe(loopback.bearer);
  });

  it("retires the bearer when the Gateway no longer had its grant to fence", async () => {
    const { loopback } = await open();
    state.fenced = false;
    await loopback.close();
    expect(state.revoked).toBe(1);
    expect((await open({ bearer: loopback.bearer })).loopback.bearer).not.toBe(loopback.bearer);
  });

  it("still revokes the grant when fencing the capture fails", async () => {
    const { loopback } = await open();
    state.deactivateThrows = true;
    await expect(loopback.close()).rejects.toThrow("deactivate failed");
    expect(state.revoked).toBe(1);
  });

  it("revokes the grant at once when the host aborted during the open", async () => {
    const abort = new AbortController();
    abort.abort();
    await open({}, {}, abort.signal);
    await vi.waitFor(() => expect(state.revoked).toBe(1));
  });

  it("counts a request still unparsed at close as a possible send", async () => {
    const { loopback, capture } = await open();
    capture.onRequestStart?.();
    state.idle = false;
    expect((await loopback.close()).didSendViaMessagingTool).toBe(true);
  });

  it("revokes the grant when the host aborts, even if the runtime never closes", async () => {
    const abort = new AbortController();
    const { loopback } = await open({}, {}, abort.signal);
    abort.abort();
    await vi.waitFor(() => expect(state.revoked).toBe(1));
    expect(state.cleared).toBe(1);
    expect((await open({ bearer: loopback.bearer })).loopback.bearer).not.toBe(loopback.bearer);
  });

  it("keeps a sign-in action from a failed call for the reply", async () => {
    const { loopback, capture } = await open();
    const mcpConnect = { serverName: "docs", authorizationUrl: "https://auth.example/x" };
    capture.onToolCallResult({
      toolName: "docs_search",
      args: {},
      outcome: "failed",
      result: { details: { mcpConnect } },
    });
    expect((await loopback.close()).latestMcpConnectAction).toEqual(mcpConnect);
  });

  it("does not count a message read as a send", async () => {
    const { loopback, capture } = await open();
    capture.onToolCallResult({
      toolName: "message",
      args: { action: "read", target: "chat-1" },
      outcome: "completed",
      result: { content: [{ type: "text", text: "history" }] },
    });
    expect((await loopback.close()).didSendViaMessagingTool).toBe(false);
  });

  it("does not count an undelivered message as sent", async () => {
    const { loopback, capture } = await open();
    capture.onToolCallResult({
      toolName: "message",
      args: { action: "send", message: "hello" },
      outcome: "failed",
      result: {
        details: {
          messageDelivery: { status: "failed", partialDelivery: false, createdThreadIds: [] },
        },
      },
    });
    expect((await loopback.close()).didSendViaMessagingTool).toBe(false);
  });
});
