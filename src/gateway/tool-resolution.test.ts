import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  getAdmittedRunDelegatedAuthority,
  prepareSystemAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import { isAgentToolExecutionAvailable } from "../agents/agent-tool-availability.js";
import { buildCliMcpGrantContext } from "../agents/cli-runner/mcp-grant-context.js";
import type { RunCliAgentParams } from "../agents/cli-runner/types.js";
import { createAdmittedHostCapabilityTestFixture } from "../agents/harness/host-capability.test-support.js";
import { removeSpillFiles } from "../agents/sessions/tools/private-temp-file.js";
import { resolveSpawnRequesterConversationTarget } from "../agents/spawn-requester-origin.js";
import { createAgentToolsSandboxContext } from "../agents/test-helpers/agent-tools-sandbox-context.js";
import { createHostSandboxFsBridge } from "../agents/test-helpers/host-sandbox-fs-bridge.js";
import {
  getGatewayToolCallerIdentity,
  wrapToolWithGatewayCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import * as gatewayTools from "../agents/tools/gateway.js";
import * as inProcessGateway from "../agents/tools/in-process-gateway.js";
import * as spawnTools from "../agents/tools/sessions-spawn-tool.js";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  claimAgentRunApprovalAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import {
  registerComputerUseProvider,
  type ComputerUseProvider,
} from "../plugins/computer-use-registration.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import type { OpenClawPluginNodeHostCommand } from "../plugins/types.node-host.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createChannelTestPluginBase,
  createDirectOutboundTestAdapter,
  createTestRegistry,
} from "../test-utils/channel-plugins.js";
import { computerCapabilities } from "./desktop/computer.test-support.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "./mcp-http.runtime.js";
import { resolveSpawnPolicy } from "./session-create-inheritance.js";
import { registerGatewayToolFinalEffectTests } from "./tool-resolution.effects.test-support.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

const { guardedFetch } = vi.hoisted(() => ({ guardedFetch: vi.fn() }));
vi.mock("../agents/tools/web-guarded-fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/web-guarded-fetch.js")>()),
  fetchWithWebToolsNetworkGuard: guardedFetch,
}));

async function resolveTools(overrides: Partial<Parameters<typeof resolveGatewayScopedTools>[0]>) {
  return await resolveGatewayScopedTools({
    cfg: {},
    sessionKey: "agent:main:main",
    surface: "loopback",
    ...overrides,
  });
}
const toolNames = (result: { tools: { name: string }[] }) => result.tools.map(({ name }) => name);

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

beforeEach(() => setRuntimeConfigSnapshot({}));

it.each([
  ["webchat", false, "callable"],
  ["whatsapp", false, "refused"],
  ["webchat", true, "absent"],
] as const)("gates ask_user in %s (deny: %s): %s", async (messageProvider, deny, expected) => {
  const result = await resolveTools({
    cfg: {
      plugins: { enabled: false },
      tools: { allow: ["ask_user"], deny: deny ? ["ask_user"] : [] },
    },
    messageProvider,
    senderIsOwner: true,
  });
  const askUser = result.tools.find((tool) => tool.name === "ask_user");
  if (expected === "absent") {
    expect(askUser).toBeUndefined();
    return;
  }
  assert(askUser);
  expect(isAgentToolExecutionAvailable(askUser)).toBe(expected === "callable");
  if (expected === "refused") {
    const refused = await askUser.execute("whatsapp-question", { question: "Which one?" });
    expect(JSON.stringify(refused.content)).toContain("Ask the question in your reply instead.");
  }
});

it("forwards CLI MCP progressCardVisibleInChat=false into the loopback progress_card tool", async () => {
  vi.spyOn(inProcessGateway, "callInProcessGatewayTool").mockResolvedValueOnce({
    card: {
      sessionKey: "agent:main:main",
      markdown: "Building",
      steps: [{ step: "Run tests", status: "in_progress" }],
      revision: 1,
      updatedAt: 1,
    },
  });
  const grant = buildCliMcpGrantContext({
    run: {
      sessionKey: "agent:main:main",
      workspaceDir: "/workspace",
      messageProvider: "whatsapp",
      progressCardVisibleInChat: false,
      senderIsOwner: true,
    } as RunCliAgentParams,
    config: {},
    requireExplicitMessageTarget: false,
    agentId: "main",
    modelProvider: "anthropic",
    modelId: "claude-opus-4-6",
  });
  const result = await resolveMcpLoopbackScopedTools({
    cfg: {
      plugins: { enabled: false },
      tools: { allow: ["progress_card"] },
    },
    context: grant,
  });
  const progressCard = result.tools.find((tool) => tool.name === "progress_card");
  assert(progressCard);
  const receipt = await progressCard.execute("cli-whatsapp-card", {
    markdown: "Building",
    plan: [{ step: "Run tests", status: "in_progress" }],
  });
  expect(receipt.details).toMatchObject({ visibleInChat: false });
  expect(JSON.stringify(receipt.content)).toContain("not visible in this chat surface");
});

it("keeps CLI side-chat history reads within the source session", async () => {
  const source = "agent:main:source";
  const other = "agent:main:other";
  const transport = vi
    .spyOn(inProcessGateway, "callAgentToolGatewayRequest")
    .mockResolvedValueOnce({ key: source, agentId: "main" })
    .mockResolvedValueOnce({ messages: [{ role: "user", content: "source marker" }] })
    .mockResolvedValueOnce({ key: other, agentId: "main" })
    .mockResolvedValueOnce({ messages: [{ role: "user", content: "other marker" }] });
  onTestFinished(() => transport.mockRestore());
  const run = {
    sessionKey: "agent:main:side-chat",
    runId: "side-chat-read-scope",
    sessionReadScopeKey: source,
    workspaceDir: "/workspace",
    senderIsOwner: true,
    provider: "claude-cli",
    prompt: "Read the source",
    timeoutMs: 1000,
    sessionId: "side-chat-session",
    sessionFile: "in-memory:side-chat-session",
  };
  const grant = buildCliMcpGrantContext({
    run,
    config: {},
    requireExplicitMessageTarget: true,
    agentId: "main",
    modelProvider: "anthropic",
    modelId: "claude-opus-4-6",
  });
  const result = await resolveMcpLoopbackScopedTools({
    cfg: { plugins: { enabled: false }, tools: { allow: ["sessions_history"], toolSearch: false } },
    context: grant,
  });
  const history = result.tools.find((tool) => tool.name === "sessions_history");
  assert(history);
  expect(JSON.stringify(await history.execute("source", { sessionKey: source }))).toContain(
    "source marker",
  );
  expect((await history.execute("other", { sessionKey: other })).details).toMatchObject({
    status: "forbidden",
  });
  expect(
    transport.mock.calls.filter(([request]) => request.method === "chat.history"),
  ).toHaveLength(1);
});

it("retains a computer execution across MCP catalog rebuilds and releases it with its run", async () => {
  const cfg = { plugins: { enabled: false }, tools: { allow: ["computer"] } };
  const admissions = ["computer-first", "computer-next"].map((runId) =>
    prepareSystemAgentRunAdmission(cfg, runId, "main", "mcp-computer-test"),
  );
  const contexts = await Promise.all(admissions.map((admission) => admission.admit("embedded")));
  const closed = contexts.map(() => createDeferredCore());
  const opens: string[] = [];
  const closes: string[] = [];
  const commands = new Map<string, OpenClawPluginNodeHostCommand>();
  const restrictedActions = [
    "browser_set_input_files",
    "browser_download",
    "get_recording_state",
    "start_recording",
    "stop_recording",
    "replay_trajectory",
  ] as const;
  const capabilities: ReturnType<ComputerUseProvider["capabilities"]> = {
    ...computerCapabilities(
      { id: "fixture", label: "Fixture", generation: "computer-generation" },
      ["screenshot", "list_windows", ...restrictedActions],
    ),
    features: { recording: true, agentCursor: false, multiDisplay: false },
  };
  registerComputerUseProvider(
    { registerNodeHostCommand: (command) => commands.set(command.command, command) },
    {
      id: "fixture",
      label: "Fixture",
      capabilities: () => capabilities,
      isAvailable: () => true,
      openExecution: async ({ executionId }) => {
        opens.push(executionId);
        return {
          snapshot: async () =>
            JSON.stringify({
              format: "png",
              displayFrameId: "fixture-frame",
              base64:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
            }),
          act: async () => JSON.stringify({ ok: true }),
          close: async (reason) => {
            closes.push(reason);
          },
        };
      },
    },
  );
  const transport = vi
    .spyOn(gatewayTools, "callGatewayTool")
    .mockImplementation(async <T>(method: string, _options: unknown, request?: unknown) => {
      let response: unknown;
      if (method === "node.list") {
        response = {
          nodes: [
            {
              nodeId: "computer-node",
              platform: "linux",
              connected: true,
              commands: [...commands.keys()],
              computerUse: capabilities,
            },
          ],
        };
      } else if (method === "computer.status") {
        response = { configured: false, available: false };
      } else if (method === "node.invoke") {
        assert(isRecord(request) && isRecord(request.params), "Malformed fixture node invocation");
        const command = commands.get(String(request.command));
        assert(command, "Unexpected node command");
        const params = request.params;
        if (params.action === "__close_execution") {
          expect(getGatewayToolCallerIdentity()).toBeUndefined();
        }
        response = { payload: JSON.parse(await command.handle(JSON.stringify(params))) };
        if (params.action === "__close_execution") {
          const index = contexts.findIndex(
            (context) => context.operationalRunInstance.instanceId === params.executionId,
          );
          closed[index]?.resolve();
        }
      } else {
        throw new Error(`Unexpected Gateway method: ${method}`);
      }
      return response as T;
    });
  const expectOrdinaryActions = (parameters: unknown) => {
    for (const action of restrictedActions) {
      expect(parameters).not.toMatchObject({
        properties: { action: { enum: expect.arrayContaining([action]) } },
      });
    }
  };
  const resolveComputer = async (index: number) => {
    const admittedRunContext = contexts[index]!;
    const resolved = await resolveMcpLoopbackScopedTools({
      cfg,
      admittedRunContext,
      context: {
        sessionKey: "agent:main:computer",
        senderIsOwner: true,
        runId: admittedRunContext.operationalRunInstance.runId,
        toolsAllow: ["computer"],
        modelHasVision: true,
      },
    });
    const computer = resolved.tools.find((tool) => tool.name === "computer");
    assert(computer, "MCP computer tool was not available");
    return wrapToolWithGatewayCallerIdentity(computer, {
      agentId: "main",
      sessionKey: "agent:main:computer",
      operationalRunInstance: admittedRunContext.operationalRunInstance,
      approvalAuthority: getAdmittedRunDelegatedAuthority(admittedRunContext),
    });
  };
  try {
    const first = await resolveComputer(0);
    await first.execute("first-observation", { action: "screenshot", target: "node" });
    expectOrdinaryActions(first.parameters);
    const approval = claimAgentRunApprovalAuthority(
      getAdmittedRunDelegatedAuthority(contexts[0]!)!,
      [],
    );
    releaseAgentRunDelegatedAuthority(approval);
    await first.execute("after-approval", { action: "screenshot" });
    expect(closes).toEqual([]);
    const rebuilt = await resolveComputer(0);
    await rebuilt.execute("rebuilt-observation", { action: "screenshot", target: "node" });
    expectOrdinaryActions(rebuilt.parameters);
    expect(opens).toEqual([contexts[0]!.operationalRunInstance.instanceId]);
    admissions[0]!.close();
    await closed[0]!.promise;
    const next = await resolveComputer(1);
    await next.execute("next-observation", { action: "screenshot", target: "node" });
    expect(opens).toEqual(contexts.map((context) => context.operationalRunInstance.instanceId));
    admissions[1]!.close();
    await closed[1]!.promise;
    expect(closes).toEqual(["run-ended", "run-ended"]);
  } finally {
    admissions.forEach((admission) => admission.close());
    await commands.get("screen.snapshot")?.onDisconnect?.();
    transport.mockRestore();
  }
});

it("preserves visible session restrictions when direct creation is enabled later", async () => {
  const storePath = path.join(tempDirs.make("direct-spawn-policy-"), "sessions.json");
  const cfg: OpenClawConfig = {
    session: { store: storePath },
    plugins: { enabled: false },
    gateway: { tools: { allow: ["sessions_spawn"] } },
  };
  setRuntimeConfigSnapshot(cfg);
  using spawn = vi.spyOn(spawnTools, "createSessionsSpawnTool");
  const direct = await resolveTools({ cfg, surface: "http", senderIsOwner: true });
  expect(toolNames(direct)).toContain("sessions_spawn");
  const deny = spawn.mock.lastCall?.[0]?.inheritedToolDenylist;
  expect(deny).toContain("sessions_create");
  const saved = resolveSpawnPolicy(
    { spawnToolPolicy: { version: 1, allow: [], deny: [...(deny ?? [])] } },
    "agent:main:main",
    undefined,
  );
  const sessions = [
    {
      id: "legacy",
      policy: {
        spawnedBy: "agent:main:main",
        inheritedToolPolicyVersion: 1 as const,
        inheritedToolDeny: ["sessions_send"],
      },
      available: true,
    },
    { id: "restricted", policy: saved, available: false },
  ];
  for (const { id, policy } of sessions) {
    replaceSessionEntrySync(
      { storePath, sessionKey: "agent:main:dashboard:" + id },
      { sessionId: id, updatedAt: 1, ...policy },
    );
  }
  const upgraded = { ...cfg, gateway: { tools: { allow: ["sessions_spawn", "sessions_create"] } } };
  setRuntimeConfigSnapshot(upgraded);
  expect(
    toolNames(await resolveTools({ cfg: upgraded, surface: "http", senderIsOwner: true })),
  ).toContain("sessions_create");
  for (const { id, available } of sessions) {
    const child = await resolveTools({
      cfg: upgraded,
      sessionKey: "agent:main:dashboard:" + id,
      sessionId: id,
      senderIsOwner: true,
    });
    expect(toolNames(child).includes("sessions_create")).toBe(available);
    expect(toolNames(child)).not.toContain("sessions_send");
  }
});

it("keeps the parent room when spawning from a threaded CLI turn", async () => {
  using spawn = vi.spyOn(spawnTools, "createSessionsSpawnTool");
  await resolveTools({
    messageProvider: "matrix",
    currentConversationOrigin: "run-bound-grant",
    currentChannelId: "!room:example.org",
    currentThreadTs: "t-123",
  });
  expect(resolveSpawnRequesterConversationTarget(spawn.mock.calls[0]?.[0] ?? {})).toEqual({
    to: "!room:example.org",
    threadId: "t-123",
  });
});

it("adds the message tool for Telegram room delivery", async () => {
  const registry = captureActivePluginRegistrySnapshot();
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "telegram",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({ id: "telegram" }),
          outbound: createDirectOutboundTestAdapter({ channel: "telegram" }),
        },
      },
    ]),
  );
  try {
    const result = await resolveTools({
      cfg: { tools: { profile: "minimal" } },
      sessionKey: "agent:main:telegram:group:-100123",
      messageProvider: "telegram",
      inboundEventKind: "room_event",
    });
    expect(toolNames(result)).toContain("message");
  } finally {
    restoreActivePluginRegistrySnapshot(registry);
  }
});

it.each<{
  name: string;
  tools?: OpenClawConfig["tools"];
  child?: Partial<SessionEntry>;
  verified?: boolean;
  expected: string[];
  inherited: string[];
}>([
  {
    name: "a captured allowlist without message",
    child: { inheritedToolAllow: ["read", "sessions_history", "sessions_spawn"] },
    expected: ["message", "read", "sessions_history", "sessions_spawn"],
    inherited: ["read", "sessions_history", "sessions_spawn"],
  },
  {
    name: "a captured allowlist with message",
    child: { inheritedToolAllow: ["message", "read", "sessions_spawn"] },
    expected: ["message", "read", "sessions_spawn"],
    inherited: ["message", "read", "sessions_spawn"],
  },
  {
    name: "an operator allowlist without message",
    tools: { allow: ["read", "sessions_spawn"] },
    expected: ["message", "read", "sessions_spawn"],
    inherited: ["read", "sessions_spawn"],
  },
  {
    name: "a profile without message",
    tools: { profile: "coding", allow: ["message", "read", "sessions_spawn"] },
    expected: ["message", "read", "sessions_spawn"],
    inherited: ["read", "sessions_spawn"],
  },
  {
    name: "a profile with message added",
    tools: { profile: "minimal", alsoAllow: ["message", "read", "sessions_spawn"] },
    child: { inheritedToolAllow: ["message", "read", "sessions_spawn"] },
    expected: ["message", "read", "sessions_spawn"],
    inherited: ["message", "read", "sessions_spawn"],
  },
  {
    name: "a captured message deny",
    child: { inheritedToolAllow: ["read", "sessions_spawn"], inheritedToolDeny: ["message"] },
    expected: ["read", "sessions_spawn"],
    inherited: ["read", "sessions_spawn"],
  },
  {
    name: "an operator message deny",
    tools: { allow: ["read", "sessions_spawn"], deny: ["message"] },
    expected: ["read", "sessions_spawn"],
    inherited: ["read", "sessions_spawn"],
  },
  {
    name: "an unverified completion",
    tools: { allow: ["read", "sessions_spawn"] },
    verified: false,
    expected: ["read", "sessions_spawn"],
    inherited: ["read", "sessions_spawn"],
  },
])(
  "limits a direct-chat completion with $name to its requester's tools and same-chat replies",
  async ({ tools, child, verified = true, expected, inherited }) => {
    const registry = captureActivePluginRegistrySnapshot();
    onTestFinished(() => restoreActivePluginRegistrySnapshot(registry));
    const sendText = vi.fn(async () => ({ channel: "telegram" as const, messageId: "sent-1" }));
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: {
            ...createChannelTestPluginBase({ id: "telegram" }),
            outbound: { deliveryMode: "direct", sendText },
            messaging: { targetResolver: { looksLikeId: () => true } },
          },
        },
      ]),
    );
    const storePath = path.join(tempDirs.make("openclaw-completion-reply-"), "sessions.json");
    const cfg: OpenClawConfig = {
      session: { store: storePath },
      plugins: { enabled: false },
      channels: { telegram: { enabled: true } },
      tools,
    };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:telegram:direct:1001";
    const childSessionKey = "agent:main:subagent:checked-child";
    replaceSessionEntrySync({ storePath, sessionKey }, { sessionId: "requester", updatedAt: 1 });
    replaceSessionEntrySync(
      { storePath, sessionKey: childSessionKey },
      {
        sessionId: "checked-child",
        updatedAt: 1,
        spawnedBy: sessionKey,
        spawnDepth: 1,
        subagentRole: "leaf",
        subagentControlScope: "none",
        inheritedToolPolicyVersion: 1,
        ...child,
      },
    );
    using spawn = vi.spyOn(spawnTools, "createSessionsSpawnTool");
    const admission = prepareSystemAgentRunAdmission(cfg, randomUUID(), "main", "completion-reply");
    onTestFinished(() => admission.close());
    const result = await resolveTools({
      cfg,
      admittedRunContext: await admission.admit("embedded"),
      sessionKey,
      sessionId: "requester",
      senderIsOwner: true,
      messageProvider: "telegram",
      agentTo: "1001",
      currentChannelId: "1001",
      modelProvider: "claude-cli",
      modelId: "opus",
      sourceReplyDeliveryMode: "message_tool_only",
      mediatedToolNames: ["read"],
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: childSessionKey,
        sourceTool: "subagent_announce",
      },
      trustedInternalHandoff: verified
        ? {
            kind: "subagent-completion",
            sourceSessionKey: childSessionKey,
            sourceSessionId: "checked-child",
            targetSessionKey: sessionKey,
            targetSessionId: "requester",
            provider: "claude-cli",
            model: "opus",
          }
        : undefined,
    });
    const callable = result.tools.filter(isAgentToolExecutionAvailable).map(({ name }) => name);
    expect(callable.toSorted()).toEqual(expected);
    expect(spawn.mock.lastCall?.[0]?.inheritedToolAllowlist?.toSorted()).toEqual(inherited);

    if (!expected.includes("message")) {
      return;
    }
    const message = result.tools.find((tool) => tool.name === "message");
    assert(message);
    await expect(
      message.execute("other-chat", { action: "send", target: "2002", message: "Checked." }),
    ).rejects.toThrow("Completion source replies cannot target another");
    expect(sendText).not.toHaveBeenCalled();
    await message.execute("same-chat", { action: "send", message: "Checked." });
    expect(sendText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: "1001", text: "Checked." }),
    );
  },
);

it("rejects collector mode after gateway policy removes its reader", async () => {
  const result = await resolveTools({
    cfg: {
      agents: { entries: { main: {} } },
      tools: { profile: "coding" },
      gateway: { tools: { deny: ["agents_wait"] } },
    },
  });
  const spawn = result.tools.find((tool) => tool.name === "sessions_spawn");
  expect(spawn).toBeDefined();
  expect(toolNames(result)).not.toContain("agents_wait");
  expect(spawn?.parameters).not.toHaveProperty("properties.collect");
  await expect(spawn!.execute("uncollectable", { task: "inspect", collect: true })).rejects.toThrow(
    "Collector results are unavailable",
  );
});

it("keeps default-agent credentials out of unbound gateway calls", async () => {
  const cfg = { agents: { defaults: { imageModel: { primary: "openai/gpt-5.4-mini" } } } };
  const unbound = await resolveTools({ cfg });
  const grantBound = await resolveTools({ cfg, agentDir: "/agents/cli" });
  expect(toolNames(unbound)).not.toContain("view_image");
  expect(toolNames(grantBound)).toContain("view_image");
});

it("keeps unknown and disabled model vision distinct in loopback tools", async () => {
  const cfg = { tools: { allow: ["computer"] } };
  for (const modelHasVision of [undefined, false]) {
    const result = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: "agent:main:vision-context",
        senderIsOwner: true,
        modelHasVision,
      },
    });
    expect(toolNames(result).includes("computer")).toBe(modelHasVision !== false);
  }
});

it.each(["worker", "main"])(
  "binds runtime policy to %s without reassigning the session",
  async (agent) => {
    const resolving = resolveTools({
      cfg: {
        plugins: { enabled: false },
        agents: {
          ownership: "explicit",
          entries: {
            main: { tools: { profile: "full" } },
            worker: { tools: { profile: "coding" } },
          },
        },
      },
      agentId: "main",
      runtimePolicySessionKey: "agent:worker:main",
      runtimePolicyAgentId: agent,
      senderIsOwner: true,
    });
    if (agent === "main") {
      await expect(resolving).rejects.toThrowError(
        expect.objectContaining({ code: "AGENT_SELECTION_REQUIRED" }),
      );
      return;
    }
    const result = await resolving;
    expect(result.agentId).toBe("main");
    expect(result.tools.find((tool) => tool.name === "gateway")?.parameters).toHaveProperty(
      "properties.action.enum",
      ["update.run", "restart", "update.cleanup"],
    );
  },
);

it.each([
  ["policy group", resolveMcpLoopbackPolicyTools, ["group:fs"], ["ls", "read"]],
  ["exact ls", resolveMcpLoopbackScopedTools, ["ls"], ["ls"]],
  ["exact group", resolveMcpLoopbackScopedTools, ["group:fs"], []],
] as const)(
  "materializes %s without widening its cap",
  async (_label, resolve, toolsAllow, expected) => {
    const scope = {
      cfg: {
        plugins: { enabled: false },
        tools: { profile: "minimal" as const, alsoAllow: ["ls", "read"] },
      },
      context: {
        sessionKey: "agent:main:cron:listing-surface",
        workspaceDir: path.join(os.tmpdir(), "openclaw-listing-surface"),
        senderIsOwner: true,
        toolsAllow: [...toolsAllow],
      },
    };
    const allowed = await resolve(scope);
    expect(toolNames(allowed)).toEqual(expected);
    const denied = await resolve({
      ...scope,
      cfg: { ...scope.cfg, tools: { ...scope.cfg.tools, deny: ["ls"] } },
    });
    expect(toolNames(denied)).toEqual(expected.filter((name) => name !== "ls"));
  },
);

it("keeps managed shell tools subject to explicit denies", async () => {
  const cfg = {
    plugins: { enabled: false },
    tools: { profile: "coding", deny: ["exec", "process"] },
  } satisfies OpenClawConfig;
  const context = { sessionKey: "agent:main:managed-shell", workspaceDir: os.tmpdir() };
  const projected = await resolveMcpLoopbackScopedTools({
    cfg,
    context,
    defaultMediatedToolNames: ["exec", "process"],
  });
  const toolsAllow = toolNames(projected);
  const granted = await resolveMcpLoopbackScopedTools({
    cfg,
    context: { ...context, toolsAllow },
  });
  for (const result of [projected, granted]) {
    expect(toolNames(result).filter((name) => ["exec", "process", "read"].includes(name))).toEqual(
      [],
    );
  }
});

it("applies sandbox tool denies to sandboxed loopback turns", async () => {
  const result = await resolveTools({
    cfg: {
      agents: { defaults: { sandbox: { mode: "all" } } },
      tools: { sandbox: { tools: { deny: ["sessions_list"] } } },
    },
  });
  const names = toolNames(result);
  expect(names).not.toContain("sessions_list");
  expect(names).toContain("sessions_history");
});

it("keeps mediated filesystem tools on the prepared sandbox bridge", async () => {
  const host = tempDirs.make("openclaw-mediated-host-");
  const root = tempDirs.make("openclaw-mediated-sandbox-");
  const outside = path.join(host, "outside.txt");
  await fs.writeFile(outside, "host-only-secret");
  await fs.writeFile(path.join(root, "inside.txt"), "sandbox-content");
  const cfg: OpenClawConfig = {
    plugins: { enabled: false },
    agents: { defaults: { sandbox: { mode: "all" } } },
    tools: { profile: "coding" },
  };
  const scope = {
    cfg,
    context: { sessionKey: "agent:main:contained", workspaceDir: host, senderIsOwner: true },
    defaultMediatedToolNames: ["read", "write", "ls"],
  };
  expect(toolNames(await resolveMcpLoopbackScopedTools(scope))).not.toContain("read");
  const preparedSandbox = createAgentToolsSandboxContext({
    workspaceDir: root,
    fsBridge: createHostSandboxFsBridge(root),
  });
  const projected = await resolveMcpLoopbackScopedTools({ ...scope, preparedSandbox });
  const granted = await resolveMcpLoopbackScopedTools({
    ...scope,
    preparedSandbox,
    context: { ...scope.context, toolsAllow: toolNames(projected) },
  });
  const read = granted.tools.find((tool) => tool.name === "read");
  const write = granted.tools.find((tool) => tool.name === "write");
  assert(read);
  assert(write);
  expect(JSON.stringify(await read.execute("inside", { path: "inside.txt" }))).toContain(
    "sandbox-content",
  );
  await expect(read.execute("outside", { path: outside })).rejects.toThrow();
  await write.execute("allowed-write", { path: "created.txt", content: "allowed" });
  expect(await fs.readFile(path.join(root, "created.txt"), "utf8")).toBe("allowed");
  await expect(fs.stat(path.join(host, "created.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("bounds an owner's loopback file tools to the session root of a mode-set session", async () => {
  const root = tempDirs.make("openclaw-mode-root-");
  const outside = path.join(tempDirs.make("openclaw-mode-out-"), "x.txt");
  await fs.writeFile(outside, "outside\n");
  const context = { sessionKey: "agent:main:mode-owner", workspaceDir: root, senderIsOwner: true };
  const readOutside = async (sessionPermissionPolicy?: { mode: "read-only"; root: string }) => {
    const { tools } = await resolveMcpLoopbackScopedTools({
      cfg: { plugins: { enabled: false } },
      context: { ...context, ...(sessionPermissionPolicy ? { sessionPermissionPolicy } : {}) },
      defaultMediatedToolNames: ["read", "write"],
    });
    const read = tools.find((tool) => tool.name === "read");
    assert(read);
    const outcome = await Promise.resolve(read.execute("call-1", { path: outside })).then(
      (result) => JSON.stringify(result),
      (error: unknown) => String(error),
    );
    return { outcome, names: toolNames({ tools }) };
  };
  const bounded = await readOutside({ mode: "read-only", root });
  expect(bounded.outcome).toContain("escapes");
  expect(bounded.names).not.toContain("write");
  expect((await readOutside()).outcome).toContain("outside");
});

registerGatewayToolFinalEffectTests();

it.runIf(process.platform !== "win32").each(["loopback", "harness"])(
  "recovers a native session's exec output through its rebuilt %s read tool",
  async (surface) => {
    const root = tempDirs.make("openclaw-loopback-output-");
    const sessionId = randomUUID();
    const context = {
      sessionKey: "agent:main:" + sessionId,
      sessionId,
      workspaceDir: root,
      senderIsOwner: true,
    };
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      tools: {
        fs: { workspaceOnly: true },
        exec: { host: "gateway", security: "full", ask: "off" },
      },
    };
    const resolve = async (session = context) => {
      if (surface === "harness") {
        const host = await createAdmittedHostCapabilityTestFixture({
          ...session,
          agentId: "main",
          runId: randomUUID(),
          config: cfg,
        });
        onTestFinished(() => {
          host.closeHost();
          host.closeAdmission();
        });
        return {
          tools: await host.hostCapabilities.createToolSurfaceAsync!({
            ...session,
            agentId: "main",
            config: cfg,
          }),
        };
      }
      return resolveMcpLoopbackScopedTools({
        cfg,
        context: session,
        defaultMediatedToolNames: ["exec", "read", "write"],
      });
    };
    onTestFinished(() => removeSpillFiles({ agentId: "main", sessionId }));
    const exec = (await resolve()).tools.find((tool) => tool.name === "exec");
    assert(exec);
    const output = await exec.execute("large-output", {
      command: "seq 1 50000",
      yieldMs: 10000,
    });
    const text = output.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n");
    const file = /Full output: (\S+)/.exec(text)?.[1];
    assert(file, "large exec output advertises its full output file");
    onTestFinished(() => fs.rm(file, { force: true }));
    const tools = (await resolve()).tools;
    const read = tools.find((tool) => tool.name === "read");
    const write = tools.find((tool) => tool.name === "write");
    assert(read);
    assert(write);
    const page = await read.execute("recover-output", { path: file, offset: 25000, limit: 2 });
    expect(JSON.stringify(page.content)).toContain("25000\\n25001");
    const peer = (
      await resolve({ ...context, sessionKey: "agent:main:other", sessionId: randomUUID() })
    ).tools.find((tool) => tool.name === "read");
    assert(peer);
    await expect(peer.execute("other-session", { path: file })).rejects.toThrow(/escapes/);
    await expect(
      write.execute("mutate-output", { path: file, content: "changed" }),
    ).rejects.toThrow(/escapes/);
  },
);

it.runIf(process.platform !== "win32")(
  "recovers a native session's web_fetch output through its loopback read tool",
  async () => {
    const root = tempDirs.make("openclaw-loopback-fetch-");
    const sessionId = randomUUID();
    onTestFinished(() => removeSpillFiles({ agentId: "main", sessionId }));
    guardedFetch.mockImplementation(async () => ({
      response: new Response(`${"fetched line\n".repeat(2_000)}FETCH_TAIL\n`, {
        headers: { "content-type": "text/plain" },
      }),
      finalUrl: "https://example.com/large",
      release: async () => {},
    }));
    const { tools } = await resolveMcpLoopbackScopedTools({
      cfg: {
        plugins: { enabled: false },
        tools: { fs: { workspaceOnly: true }, web: { fetch: { maxChars: 1_000 } } },
      },
      context: { sessionKey: `agent:main:${sessionId}`, sessionId, workspaceDir: root },
      defaultMediatedToolNames: ["read"],
    });
    const fetched = await tools
      .find((tool) => tool.name === "web_fetch")!
      .execute("fetch", { url: "https://example.com/large" });
    const file = (fetched.details as { spill?: { path: string } }).spill?.path;
    assert(file);
    const page = await tools
      .find((tool) => tool.name === "read")!
      .execute("read", { path: file, offset: 1_990, limit: 50 });
    expect(JSON.stringify(page.content)).toContain("FETCH_TAIL");
  },
);

it.each([
  { label: "owner", senderIsOwner: true, storedAllow: ["read", "exec"] },
  { label: "non-owner", senderIsOwner: false, storedAllow: ["read", "exec"] },
] as const)(
  "keeps a $label sessions_create parent's stored allowlist on completion handoffs without widening execution",
  async ({ senderIsOwner, storedAllow }) => {
    const root = tempDirs.make("openclaw-loopback-completion-allow-");
    const storePath = path.join(root, "sessions.json");
    const parentSessionKey = "agent:main:dashboard:created-parent";
    const parentSessionId = "created-parent-session";
    const childSessionKey = "agent:main:subagent:created-child";
    const childSessionId = "created-child-session";
    const cfg: OpenClawConfig = {
      session: { store: storePath },
      plugins: { enabled: false },
    };
    setRuntimeConfigSnapshot(cfg);
    replaceSessionEntrySync(
      { storePath, sessionKey: parentSessionKey },
      {
        sessionId: parentSessionId,
        updatedAt: 1,
        spawnedBy: "agent:main:main",
        spawnDepth: 1,
        inheritedToolPolicyVersion: 1,
        inheritedToolAllow: [...storedAllow],
      },
    );
    replaceSessionEntrySync(
      { storePath, sessionKey: childSessionKey },
      {
        sessionId: childSessionId,
        updatedAt: 2,
        spawnedBy: parentSessionKey,
        spawnDepth: 2,
        inheritedToolPolicyVersion: 1,
        inheritedToolAllow: ["read"],
      },
    );

    const ordinaryAdmission = prepareSystemAgentRunAdmission(
      cfg,
      randomUUID(),
      "main",
      "loopback-ordinary-allowlist",
    );
    const completionAdmission = prepareSystemAgentRunAdmission(
      cfg,
      randomUUID(),
      "main",
      "loopback-completion-allowlist",
    );
    const ordinaryAdmitted = await ordinaryAdmission.admit("embedded");
    const completionAdmitted = await completionAdmission.admit("embedded");
    onTestFinished(() => {
      ordinaryAdmission.close();
      completionAdmission.close();
    });

    const ordinary = await resolveMcpLoopbackScopedTools({
      cfg,
      admittedRunContext: ordinaryAdmitted,
      context: {
        sessionKey: parentSessionKey,
        sessionId: parentSessionId,
        workspaceDir: root,
        senderIsOwner,
      },
      defaultMediatedToolNames: ["exec", "read", "write"],
    });
    const completion = await resolveMcpLoopbackScopedTools({
      cfg,
      admittedRunContext: completionAdmitted,
      context: {
        sessionKey: parentSessionKey,
        sessionId: parentSessionId,
        workspaceDir: root,
        senderIsOwner,
        modelProvider: "claude-cli",
        modelId: "opus",
        trustedInternalHandoff: {
          kind: "subagent-completion",
          sourceSessionKey: childSessionKey,
          sourceSessionId: childSessionId,
          targetSessionKey: parentSessionKey,
          targetSessionId: parentSessionId,
          provider: "claude-cli",
          model: "opus",
        },
        inputProvenance: {
          kind: "inter_session",
          sourceTool: "subagent_announce",
          sourceSessionKey: childSessionKey,
        },
      },
      defaultMediatedToolNames: ["exec", "read", "write"],
    });

    const ordinaryNames = ordinary.tools.map((tool) => tool.name).toSorted();
    const completionNames = completion.tools.map((tool) => tool.name).toSorted();
    expect(ordinaryNames).toEqual(["exec", "read"]);
    expect(completionNames).toEqual(ordinaryNames);
    expect(completionNames).not.toContain("write");
    expect(completionNames).not.toContain("web_fetch");

    const completionRead = completion.tools.find((tool) => tool.name === "read");
    const completionExec = completion.tools.find((tool) => tool.name === "exec");
    assert(completionRead && completionExec);
    expect(isAgentToolExecutionAvailable(completionRead)).toBe(true);
    expect(isAgentToolExecutionAvailable(completionExec)).toBe(false);
  },
);
