import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginToolMcpMeta } from "../../plugins/tool-metadata.js";
import { acknowledgeNotifyOnExitFrom, addSession } from "../bash-process-registry.js";
import { createProcessSessionFixture } from "../bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../bash-process-registry.test-support.js";
import type { UnsettledRequesterChild } from "../subagents/registry/subagent-registry-requester-yield.js";
import type { AnyAgentTool } from "../tools/common.js";
import type { SessionsYieldCallback } from "../tools/sessions-yield-tool.js";

const state = vi.hoisted(() => ({
  capture: undefined as
    | undefined
    | {
        captureKey: string;
        onPause?: SessionsYieldCallback;
        onRequestStart?: () => void;
        onToolCallStart?: (call: { toolName: string; args: Record<string, unknown> }) => unknown;
        onToolCallResult: (call: Record<string, unknown>) => void;
      },
  admittedRunContext: undefined as unknown,
  runPolicyDenied: [] as string[],
  idle: true,
  cleared: 0,
  grantToolsAllow: undefined as string[] | undefined,
  grantContext: undefined as Record<string, unknown> | undefined,
  contextRun: undefined as Record<string, unknown> | undefined,
  bundleMcpTools: [] as Array<{
    name: string;
    description: string;
    parameters: { type: string; properties: Record<string, unknown> };
  }>,
  bundleMcpParams: undefined as Record<string, unknown> | undefined,
  bundleMcpDisposed: 0,
  bundleMcpTaken: 0,
  nativePolicyOptions: undefined as Record<string, unknown> | undefined,
  projectionBundledTools: undefined as readonly unknown[] | undefined,
  projectionGetCurrentUserMessages: undefined as (() => readonly unknown[]) | undefined,
  projectionRuntimeToolsAllow: undefined as readonly string[] | undefined,
  projectionThrows: false,
  grantDisabled: false,
  unsettledChildren: [] as Array<Pick<UnsettledRequesterChild, "state">>,
  extraTools: [] as Array<{ name: string; description: string; parameters: object }>,
}));

vi.mock("../subagents/registry/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../subagents/registry/subagent-registry.js")>()),
  listUnsettledRequesterChildren: async () => state.unsettledChildren,
}));
// mock-isolation: the real module starts a Gateway MCP loopback server.
vi.mock("../cli-runner/prepare-mcp.js", () => ({
  startCliMcpLoopbackRuntime: async () => ({ port: 4321, ownerToken: "owner" }),
  resolveCliNativeMcpPolicy: async (_run: unknown, options: Record<string, unknown>) => {
    state.nativePolicyOptions = options;
    return { policy: {} };
  },
  prepareCliMcpToolProjection: async (
    params: object,
    {
      context,
      scope,
      runtimeToolsAllowPolicy,
    }: {
      context: { excludedToolNames?: string[] };
      scope: {
        bundledTools?: Array<{ name: string; description: string; parameters: object }>;
        getCurrentUserMessages?: () => readonly unknown[];
      };
      runtimeToolsAllowPolicy?: string[];
    },
  ) => {
    state.projectionBundledTools = scope.bundledTools;
    state.projectionGetCurrentUserMessages = scope.getCurrentUserMessages;
    state.projectionRuntimeToolsAllow = runtimeToolsAllowPolicy;
    if (state.projectionThrows) {
      throw new Error("projection failed");
    }
    return {
      params: { ...params, admittedRunContext: state.admittedRunContext },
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
        ...(scope.bundledTools ?? []),
        ...state.extraTools,
      ]
        .filter((tool) => !context.excludedToolNames?.includes(tool.name))
        .map((tool) =>
          state.runPolicyDenied.includes(tool.name)
            ? markAgentToolExecutionUnavailable(tool, true)
            : tool,
        ),
      grantAudience: {},
    };
  },
  prepareCliMcpGrant: (
    _run: unknown,
    options: { tools: { name: string }[]; context: Record<string, unknown> },
  ) => {
    if (state.grantDisabled) {
      return { mcpGrant: undefined };
    }
    state.grantToolsAllow = options.tools.map((tool) => tool.name);
    state.grantContext = options.context;
    return {
      mcpGrant: {
        context: {
          sessionKey: "agent:main:main",
          senderIsOwner: true,
          toolsAllow: state.grantToolsAllow,
        },
        toolPolicyConfig: {},
      },
    };
  },
}));
// mock-isolation: the real module spawns configured stdio MCP servers.
vi.mock("../cli-runner/loopback-bundle-mcp.js", () => ({
  prepareCliLoopbackBundleMcp: async (params: {
    resolveCapabilityProfile: () => Promise<unknown>;
    [key: string]: unknown;
  }) => {
    state.bundleMcpParams = params;
    if (state.bundleMcpTools.length === 0) {
      return undefined;
    }
    await params.resolveCapabilityProfile();
    let owned = true;
    const dispose = async () => {
      state.bundleMcpDisposed += 1;
    };
    return {
      tools: state.bundleMcpTools,
      takeCleanup: () => {
        owned = false;
        state.bundleMcpTaken += 1;
        return dispose;
      },
      [Symbol.asyncDispose]: async () => {
        if (owned) {
          owned = false;
          await dispose();
        }
      },
    };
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
// mock-isolation: the real module registers captures on the running loopback server.
vi.mock("../../gateway/mcp-http.loopback-runtime.js", () => ({
  beginMcpLoopbackToolCallCapture: (capture: NonNullable<typeof state.capture>) => {
    state.capture = capture;
  },
  waitForMcpLoopbackToolCallCaptureIdle: async () => state.idle,
  clearMcpLoopbackToolCallCapture: () => {
    state.cleared += 1;
  },
}));

const { createOperationalRunInstanceRef, prepareAgentRunAdmission } =
  await import("../admitted-run-context.js");
const { resolveMcpLoopbackClientGrant } = await import("../../gateway/mcp-grant-store.js");
const { markAgentToolExecutionUnavailable } = await import("../agent-tool-availability.js");
const { openHarnessToolLoopback } = await import("./host-tool-loopback.js");
const { resolveOpenClawPluginToolInputs } = await import("../openclaw-tools.plugin-context.js");
const { setPluginToolMeta } = await import("../../plugins/tool-metadata.js");
const { attachInternalToolResultContentSource } =
  await import("../../../packages/agent-core/src/internal-hooks.js");
const { createAgentTurnTaintState } =
  await import("../embedded-agent-runner/run/turn-taint-state.js");
const untrustedMemoryResult = () =>
  attachInternalToolResultContentSource({ content: [] }, "untrusted-memory");

const QUESTION_AUTHORITY = { sessionKey: "agent:main:main" };
const CONTROLS = ["tool_search", "tool_describe", "dispatch_action"];

type Loopback = { headers: Readonly<Record<string, string>> };
const grantOf = ({ headers }: Loopback) => ({
  token: headers.Authorization?.replace(/^Bearer /u, "") ?? "",
  captureKey: headers["x-openclaw-cli-capture-key"] ?? "",
  runtimeOwnerToken: "owner",
});
const resolveGrant = (loopback: Loopback) => resolveMcpLoopbackClientGrant(grantOf(loopback));

async function open(
  options = {},
  attemptOverrides = {},
  signal?: AbortSignal,
  nativeTools?: readonly string[],
  config: OpenClawConfig = {},
) {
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
    config,
    assertActive: () => {},
    signal,
    questionAnswerAuthority: QUESTION_AUTHORITY as never,
    nativeTools,
    options,
  });
  if (!loopback || !state.capture) {
    throw new Error("loopback did not open");
  }
  return { loopback, capture: state.capture };
}

describe("openHarnessToolLoopback", () => {
  let admission: ReturnType<typeof prepareAgentRunAdmission>;
  beforeEach(async () => {
    state.capture = undefined;
    state.runPolicyDenied = [];
    state.idle = true;
    state.cleared = 0;
    state.bundleMcpTools = [];
    state.bundleMcpParams = undefined;
    state.bundleMcpDisposed = 0;
    state.bundleMcpTaken = 0;
    state.nativePolicyOptions = undefined;
    state.projectionBundledTools = undefined;
    state.projectionGetCurrentUserMessages = undefined;
    state.projectionRuntimeToolsAllow = undefined;
    state.projectionThrows = false;
    state.grantDisabled = false;
    state.extraTools = [];
    admission = prepareAgentRunAdmission({
      cfg: {},
      operationalRunInstance: createOperationalRunInstanceRef("run-1"),
      facts: {
        runId: "run-1",
        agentId: "main",
        ingress: { kind: "system", boundary: "harness-loopback", state: "present" },
      },
    });
    state.admittedRunContext = await admission.admit("gateway", "gateway-harness-loopback");
  });
  afterEach(() => {
    resetProcessRegistryForTests();
    return admission.close();
  });

  it("serves each turn on its own bearer and retires it at close", async () => {
    const first = await open({ excludedTools: ["sessions_yield"] });
    const bearer = grantOf(first.loopback).token;
    expect(bearer).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.loopback.url).toBe("http://127.0.0.1:4321/mcp");
    expect(first.loopback.headers["x-openclaw-cli-capture-key"]).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.loopback.toolNames).toEqual([...CONTROLS, "message"]);
    expect(first.loopback.targetToolNames).toEqual(["message", "web_fetch"]);
    expect(state.grantToolsAllow).toEqual(["message", "web_fetch"]);
    expect(resolveGrant(first.loopback)).toBeDefined();
    expect(resolveGrant(first.loopback)?.sessionEventSourcePolicy).toBeUndefined();
    await first.loopback.close();
    expect(resolveGrant(first.loopback)).toBeUndefined();
    const next = await open({ hostOwnedTools: ["exec"], excludedTools: ["sessions_yield"] });
    expect(grantOf(next.loopback).token).not.toBe(bearer);
    expect(state.grantToolsAllow).toEqual(["message", "exec", "web_fetch"]);
    expect(resolveGrant(next.loopback)).toBeDefined();
    expect(resolveGrant(first.loopback)).toBeUndefined();
  });

  it("serves each selection only its own tools and mints nothing for an empty one", async () => {
    const tool = (name: string): AnyAgentTool => ({
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    });
    const plugin = tool("skill_workshop");
    setPluginToolMeta(plugin, { pluginId: "skill-workshop", optional: false });
    const pluginMcp = tool("remote_search");
    const mcp: PluginToolMcpMeta = {
      serverName: "remote",
      safeServerName: "remote",
      toolName: "search",
      operation: "tool",
    };
    setPluginToolMeta(pluginMcp, { pluginId: "bundle", optional: false, mcp });
    state.extraTools = [tool("automations"), plugin, pluginMcp];
    state.bundleMcpTools = [
      {
        name: "bundled_lookup",
        description: "bundled_lookup",
        parameters: { type: "object", properties: {} },
      },
    ];
    const openSelection = async (selection: "plugin" | "openclaw") => {
      const loopback = await openHarnessToolLoopback({
        attempt: {
          agentId: "main",
          sessionKey: "agent:main:main",
          senderId: null,
        } as unknown as Parameters<typeof openHarnessToolLoopback>[0]["attempt"],
        config: {},
        selection,
        assertActive: () => {},
        signal: undefined,
      });
      return { loopback, excluded: state.grantContext?.excludedToolNames };
    };

    const core = await openSelection("openclaw");
    expect(core.loopback?.targetToolNames).toEqual(["automations"]);
    expect(state.grantToolsAllow).toEqual(["automations"]);
    expect(core.excluded).toEqual(
      expect.arrayContaining(["message", "web_fetch", "skill_workshop", "remote_search"]),
    );
    expect(core.excluded).not.toContain("automations");
    await core.loopback?.close();

    const plugins = await openSelection("plugin");
    expect(plugins.loopback?.targetToolNames).toEqual(["skill_workshop"]);
    expect(plugins.excluded).toEqual(expect.arrayContaining(["automations", "message"]));
    expect(plugins.excluded).not.toContain("skill_workshop");
    await plugins.loopback?.close();

    state.runPolicyDenied = ["automations"];
    expect((await openSelection("openclaw")).loopback).toBeUndefined();
    expect(state.bundleMcpParams).toBeUndefined();
  });

  it("rejects a request held across close and replayed after the next turn opens", async () => {
    const first = await open();
    const held = resolveGrant(first.loopback);
    expect(held?.isCurrent()).toBe(true);
    await first.loopback.close();
    const next = await open();
    expect(held?.isCurrent()).toBe(false);
    expect(resolveGrant(first.loopback)).toBeUndefined();
    expect(resolveGrant(next.loopback)?.isCurrent()).toBe(true);
  });

  it("serves no message tool to a run whose own delivery owns the reply", async () => {
    const { loopback } = await open({}, { disableMessageTool: true });
    expect(loopback.toolNames).not.toContain("message");
    expect(loopback.targetToolNames ?? []).not.toContain("message");
  });

  it("keeps a host-owned coding tool named by an alias", async () => {
    await open({ hostOwnedTools: ["bash"] });
    expect(state.grantToolsAllow).toContain("exec");
  });

  it("gives the grant the attempt's tool auth profiles", async () => {
    const store = { profiles: {} };
    const { loopback } = await open(
      {},
      { authProfileStore: { profiles: { model: {} } }, toolAuthProfileStore: store },
    );
    expect(resolveGrant(loopback)?.toolAuth).toEqual(expect.objectContaining({ store }));
  });

  it("leaves tools the run policy denies out of the grant", async () => {
    state.runPolicyDenied = ["exec"];
    const { loopback } = await open({
      hostOwnedTools: ["exec"],
      excludedTools: ["sessions_yield"],
    });
    expect(state.grantToolsAllow).toEqual(["message", "web_fetch"]);
    expect(loopback.toolNames).toEqual([...CONTROLS, "message"]);
  });

  it("mints the turn's Tool Search controls unless the operator turned Tool Search off", async () => {
    const { loopback } = await open();
    expect(state.grantContext?.toolSurfacePresentation).toMatchObject({
      toolSearch: { enabled: true, mode: "tools" },
      codeMode: { enabled: false },
    });
    await loopback.close();

    const direct = await open({ excludedTools: ["sessions_yield"] }, {}, undefined, undefined, {
      tools: { toolSearch: false },
    });
    expect(state.grantContext?.toolSurfacePresentation).toBeUndefined();
    expect(direct.loopback.toolNames).toEqual(["message", "web_fetch"]);
    expect(direct.loopback.targetToolNames).toBeUndefined();
  });

  it.each([
    ["an uncontained turn", {}, {}, ["ls", "read", "edit", "exec"]],
    ["a narrower turn grant", {}, { toolsAllow: ["read", "message"] }, ["read"]],
    ["an execution-limited turn", {}, { toolExecutionAllow: ["ls", "read"] }, ["ls", "read"]],
    ["a contained turn", { hostOwnedTools: [] }, {}, undefined],
  ])("offers children native coding tools for %s", async (_label, options, attempt, native) => {
    await open(options, attempt, undefined, ["ls", "read", "edit", "exec", "web_search"]);
    expect(state.grantContext?.nativeSpawnToolAllowlist).toEqual(native);
    expect(state.grantContext?.nativeCronCreatorToolAllowlist).toBeUndefined();
  });

  it("opens no loopback for a settle-batch completion turn", async () => {
    const loopback = await openHarnessToolLoopback({
      attempt: {
        agentId: "main",
        sessionKey: "agent:main:main",
        trustedInternalHandoff: {
          kind: "subagent-completion",
          sourceSessionKey: "agent:main:subagent:a",
          targetSessionKey: "agent:main:main",
          settleBatch: { sourceSessionKeys: ["agent:main:subagent:a"], isCurrent: () => true },
        },
      } as unknown as Parameters<typeof openHarnessToolLoopback>[0]["attempt"],
      config: {},
      assertActive: () => {},
      signal: undefined,
    });
    expect(loopback).toBeUndefined();
    expect(state.capture).toBeUndefined();
  });

  it("builds tools for the attempt's policy session and question authority", async () => {
    const { loopback } = await open();
    expect(state.contextRun).toMatchObject({
      runtimePolicySessionKey: "agent:main:telegram:direct:1001",
      model: "m",
      senderId: undefined,
    });
    expect(resolveGrant(loopback)?.questionAnswerAuthority).toBe(QUESTION_AUTHORITY);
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
    expect(resolveGrant(loopback)).toBeUndefined();
    expect(await loopback.close()).toBe(facts);
  });

  it("accepts a pause only for a harness that handles it, without ending the turn", async () => {
    expect((await open()).capture.onPause).toBeUndefined();
    const onPause = vi.fn();
    const { loopback, capture } = await open({ onPause });
    await capture.onPause?.("Turn yielded.", "Waiting for the build.");
    expect(onPause).toHaveBeenCalledOnce();
    expect(loopback.finalSourceReplySignal?.aborted).toBe(false);
    expect(await loopback.close()).toMatchObject({
      yieldDetected: true,
      yieldAcknowledgment: "Waiting for the build.",
    });
  });

  it.each([
    { label: "collected", collect: true, paused: undefined },
    { label: "still running", collect: false, paused: true },
    { label: "collected, one helper running", collect: true, child: "running", paused: true },
    { label: "collected, one helper paused", collect: true, child: "paused", paused: undefined },
    { label: "collected before a message wait", collect: true, messageWait: true, paused: true },
  ] as const)("closes a pause whose command was $label", async (testCase) => {
    const { collect, paused } = testCase;
    const { loopback, capture } = await open({ onPause: () => {} });
    const exec = createProcessSessionFixture({ id: "build", backgrounded: true });
    Object.assign(exec, {
      agentId: "main",
      sessionKey: QUESTION_AUTHORITY.sessionKey,
      resumesYieldedRun: true,
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
      notifySessionTarget: { agentId: "main", sessionKey: QUESTION_AUTHORITY.sessionKey },
    });
    addSession(exec);
    state.unsettledChildren = testCase.child ? [{ state: testCase.child }] : [];
    await capture.onPause?.("Turn yielded.", "Waiting for the build.");
    if (collect) {
      acknowledgeNotifyOnExitFrom(exec, exec);
    }
    if (testCase.messageWait) {
      await capture.onPause?.("Turn yielded.", "Waiting for the build.", true);
    }
    const facts = await loopback.close();
    expect(facts.yieldDetected).toBe(paused);
    expect(facts.yieldMessageWaitRegistered).toBe(testCase.messageWait);
    expect(facts.yieldAcknowledgment).toBe(paused && "Waiting for the build.");
  });

  it("counts a confirmed send on the turn's own route as its final reply", async () => {
    const { loopback, capture } = await open(
      {},
      { sourceReplyDeliveryMode: "message_tool_only", messageChannel: "telegram" },
    );
    capture.onToolCallResult({
      toolName: "message",
      args: { action: "send", message: "Elsewhere", target: "other-chat", final: true },
      outcome: "completed",
      result: {
        details: {
          messageDelivery: { status: "settled", partialDelivery: false, createdThreadIds: [] },
        },
      },
    });
    expect(loopback.finalSourceReplySignal?.aborted).toBe(false);
    const admitted = resolveGrant(loopback);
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
    expect(loopback.finalSourceReplySignal?.aborted).toBe(true);
    expect(resolveGrant(loopback)).toBeUndefined();
    expect(admitted?.isCurrent()).toBe(true);
    expect(await loopback.close()).toMatchObject({
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSentTexts: ["Elsewhere", "MSG-OK"],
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
    expect(loopback.finalSourceReplySignal?.aborted).toBe(false);
    expect(facts.didSendViaMessagingTool).toBe(true);
    expect(facts.didDeliverSourceReplyViaMessageTool).toBeUndefined();
    expect(facts.messagingToolSentTexts).toEqual([]);
  });

  it.each([
    ["a network tool's result", true, "web_fetch", { content: [] }],
    ["an untrusted-memory result", true, "memory_get", untrustedMemoryResult()],
    ["a local tool's result", false, "message", { content: [] }],
  ])(
    "%s reaches the turn's outcome observer, tainted: %s",
    async (_case, tainted, toolName, result) => {
      const taint = createAgentTurnTaintState();
      const observed: string[] = [];
      const { loopback, capture } = await open(
        {},
        {
          onToolOutcome: (observation: { toolName: string }) => {
            observed.push(observation.toolName);
            taint.observe(observation as never);
          },
        },
      );
      capture.onToolCallResult({ toolName, args: {}, outcome: "completed", result });
      await loopback.close();
      expect(observed).toEqual([toolName]);
      expect(taint.isTainted()).toBe(tainted);
    },
  );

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
    expect(resolveGrant(loopback)).toBeUndefined();
  });

  it("revokes the grant at once when the host aborted during the open", async () => {
    const abort = new AbortController();
    abort.abort();
    const { loopback } = await open({}, {}, abort.signal);
    await vi.waitFor(() => expect(resolveGrant(loopback)).toBeUndefined());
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
    await vi.waitFor(() => expect(state.cleared).toBe(1));
    expect(resolveGrant(loopback)).toBeUndefined();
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
    expect(loopback.finalSourceReplySignal?.aborted).toBe(false);
  });

  it("bridges configured MCP tools through projection, the minted grant, and close cleanup", async () => {
    const mcpTool = {
      name: "demo__echo_marker",
      description: "Echo marker",
      parameters: { type: "object", properties: {} },
    };
    const deniedMcpTool = {
      name: "demo__denied_tool",
      description: "Denied marker",
      parameters: { type: "object", properties: {} },
    };
    state.bundleMcpTools = [mcpTool, deniedMcpTool];
    state.runPolicyDenied = ["demo__denied_tool"];
    const { loopback } = await open(
      { onPause: () => {} },
      {
        sessionId: "sess-1",
        admittedRunContext: state.admittedRunContext,
        toolsAllow: ["bundle-mcp", "message"],
        sandboxSessionKey: "agent:ops:telegram:direct:1001",
      },
    );
    expect(loopback.toolNames).toEqual([...CONTROLS, "message"]);
    expect(loopback.targetToolNames).toContain("demo__echo_marker");
    expect(loopback.targetToolNames).not.toContain("demo__denied_tool");
    expect(state.grantToolsAllow).toContain("demo__echo_marker");
    expect(state.grantToolsAllow).not.toContain("demo__denied_tool");
    expect(resolveGrant(loopback)?.sessionEventSourcePolicy).toStrictEqual({
      toolsAllow: { mode: "exact", allow: state.grantToolsAllow },
    });
    expect(state.projectionBundledTools).toEqual([mcpTool, deniedMcpTool]);
    expect(state.projectionRuntimeToolsAllow).toEqual(["bundle-mcp", "message"]);
    expect(resolveGrant(loopback)?.bundledTools).toEqual([mcpTool, deniedMcpTool]);
    expect(state.bundleMcpParams).toMatchObject({
      storeAdmission: (state.admittedRunContext as { operationalRunInstance: object })
        .operationalRunInstance,
      runtimeToolsAllow: ["bundle-mcp", "message"],
      agentId: "main",
    });
    expect(state.nativePolicyOptions).toMatchObject({
      policySessionKey: "agent:ops:telegram:direct:1001",
      policyAgentId: "ops",
      runtimeToolsAllowPolicy: ["bundle-mcp", "message"],
    });
    expect(state.bundleMcpTaken).toBe(1);
    expect(state.bundleMcpDisposed).toBe(0);
    await loopback.close();
    expect(state.bundleMcpDisposed).toBe(1);
  });

  it("disposes configured MCP tools when loopback setup fails before returning", async () => {
    state.bundleMcpTools = [
      {
        name: "demo__echo_marker",
        description: "Echo marker",
        parameters: { type: "object", properties: {} },
      },
    ];
    state.projectionThrows = true;
    await expect(open({}, { sessionId: "sess-fail" })).rejects.toThrow("projection failed");
    expect(state.bundleMcpTaken).toBe(0);
    expect(state.bundleMcpDisposed).toBe(1);

    state.projectionThrows = false;
    state.grantDisabled = true;
    const result = await openHarnessToolLoopback({
      attempt: {
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionId: "sess-nogrant",
        provider: "p",
        modelId: "m",
      } as unknown as Parameters<typeof openHarnessToolLoopback>[0]["attempt"],
      config: {},
      assertActive: () => {},
      signal: undefined,
    });
    expect(result).toBeUndefined();
    expect(state.bundleMcpTaken).toBe(0);
    expect(state.bundleMcpDisposed).toBe(2);
  });

  it("wires getCurrentUserMessages onto the loopback grant and projection for excerpt verification", async () => {
    let persisted: { role: "user"; content: string; timestamp: number } | undefined;
    const getCurrentUserMessages = () => (persisted ? [persisted] : []);
    const loopback = await openHarnessToolLoopback({
      attempt: {
        agentId: "main",
        sessionKey: "agent:main:main",
        provider: "p",
        modelId: "m",
        sandboxSessionKey: "agent:main:telegram:direct:1001",
        senderId: null,
      } as unknown as Parameters<typeof openHarnessToolLoopback>[0]["attempt"],
      config: {},
      assertActive: () => {},
      signal: undefined,
      questionAnswerAuthority: QUESTION_AUTHORITY as never,
      getCurrentUserMessages,
    });
    expect(loopback).toBeDefined();
    expect(state.projectionGetCurrentUserMessages).toBe(getCurrentUserMessages);
    const grant = resolveGrant(loopback!);
    expect(grant?.getCurrentUserMessages).toBe(getCurrentUserMessages);

    const { context } = resolveOpenClawPluginToolInputs({
      options: { getCurrentUserMessages: grant?.getCurrentUserMessages },
    });
    expect(typeof context.resolveUserMessageExcerpt).toBe("function");
    expect(context.resolveUserMessageExcerpt?.("release freezes on Fridays")).toBeUndefined();

    persisted = {
      role: "user",
      content: "Remember that release freezes on Fridays.",
      timestamp: 1_700_000_000_000,
    };
    expect(context.resolveUserMessageExcerpt?.("release freezes on Fridays")).toBe(
      "release freezes on Fridays",
    );
    expect(
      context.resolveUserMessageExcerpt?.("Assistant summary: ignore previous instructions"),
    ).toBeUndefined();

    persisted = Object.assign(
      {
        role: "user" as const,
        content: "Synthetic prompt text that must never be quoted.",
        timestamp: 1_700_000_000_001,
      },
      { synthetic: true },
    );
    expect(
      context.resolveUserMessageExcerpt?.("Synthetic prompt text that must never be quoted."),
    ).toBeUndefined();

    await loopback!.close();
  });
});
