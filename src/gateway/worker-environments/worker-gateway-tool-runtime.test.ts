import { Type } from "typebox";
import { Value } from "typebox/value";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { WORKER_PROTOCOL_FEATURES } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import {
  isWorkerGatewayToolFrameWithinBudget,
  WORKER_GATEWAY_MCP_GUEST_RESULT_PROTOCOL_FEATURE,
  WorkerToolSurfaceSchema,
  type WorkerGatewayToolInvokeParams,
  type WorkerGatewayToolUpdateFrame,
  type WorkerToolSurface,
} from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { WORKER_PROTOCOL_MAX_PAYLOAD_BYTES } from "../../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import { PlacedSessionsSpawnSchema } from "../../../packages/gateway-protocol/src/schema/worker-session-tools.js";
import { validateWorkerGatewayToolResponseFrame } from "../../../packages/gateway-protocol/src/worker-response-validators.js";
import {
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
  markAgentToolExecutionUnavailable,
} from "../../agents/agent-tool-availability.js";
import {
  bindAgentToolExecutionLocation,
  copyAgentToolMetadata,
} from "../../agents/agent-tool-metadata.js";
import {
  buildBlockedToolResult,
  wrapToolWithBeforeToolCallHook,
} from "../../agents/agent-tools.before-tool-call.js";
import {
  createCatalogCodeModeHarness,
  mcpTool,
  resetCodeModeTestState,
} from "../../agents/code-mode.test-support.js";
import { projectMcpCallToolResult } from "../../agents/mcp-content.js";
import { stringEnum } from "../../agents/schema/string-enum.js";
import { bindToolPolicyNames } from "../../agents/tool-operation-identity.js";
import { isToolOperationAdmitted } from "../../agents/tool-operation-scope.js";
import { createToolSurfacePresentationForTest } from "../../agents/tool-surface-plan.test-support.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import { createSessionsYieldTool } from "../../agents/tools/sessions-yield-tool.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getPluginToolMeta, setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createWorkerGatewayToolProxies } from "../../worker/worker-gateway-tools.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import { createWorkerConnectionIdentity } from "./connection-identity.test-support.js";
import { createWorkerGatewayToolRuntime } from "./worker-gateway-tool-runtime.js";

const identity: WorkerConnectionIdentity = createWorkerConnectionIdentity(null, {
  sessionId: "session",
  runId: "run",
  protocolFeatures: ["worker-gateway-tools-v1"],
  credentialExpiresAtMs: 1,
});
const policy: WorkerToolSurface["policy"] = {
  workspaceOnly: true,
  readOnly: false,
  applyPatchEnabled: true,
  applyPatchWorkspaceOnly: true,
  imageSanitization: {},
};
const success = { content: [{ type: "text" as const, text: "done" }], details: { status: "ok" } };
const sink = { send: () => {} };
const presentation = createToolSurfacePresentationForTest();
const preparedTools = (tools: AnyAgentTool[]) => ({ tools, policy, presentation });

function tool(
  name = "remote",
  execute: AnyAgentTool["execute"] = async () => success,
  overrides: Partial<AnyAgentTool> = {},
): AnyAgentTool {
  const result = {
    name,
    label: name,
    description: `Run ${name}`,
    parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
    execute,
    ...overrides,
  };
  bindAgentToolExecutionLocation(result, { kind: "gateway" });
  return result;
}

function fixture(tools: AnyAgentTool[], prepare = async () => preparedTools(tools)) {
  let current = true;
  const controller = new AbortController();
  const prepareTools = vi.fn(prepare);
  const runtime = createWorkerGatewayToolRuntime({
    assertCurrent: () => {
      if (!current) {
        throw new Error("turn authority lost");
      }
    },
    signal: controller.signal,
    prepare: prepareTools,
  });
  onTestFinished(() => runtime.close());
  return {
    runtime,
    controller,
    prepareTools,
    revoke: () => {
      current = false;
    },
  };
}

function controlledExecution(reportSteps = false) {
  const entered = createDeferredCore<AbortSignal>();
  const release = createDeferredCore();
  const execute = vi.fn<AnyAgentTool["execute"]>(async (_id, _args, signal, onUpdate) => {
    if (!signal) {
      throw new Error("Fixture requires a call signal");
    }
    entered.resolve(signal);
    if (reportSteps) {
      onUpdate?.({ ...success, details: { step: 1 } });
    }
    await release.promise;
    if (reportSteps) {
      onUpdate?.({ ...success, details: { step: 2 } });
    }
    return success;
  });
  return { entered, release, execute };
}

async function issued(tools: AnyAgentTool[]) {
  const f = fixture(tools);
  const surface = await f.runtime.getSurface(identity);
  const invocation = request(surface);
  const invoke = (
    params = invocation,
    output: Parameters<typeof f.runtime.invoke>[2] = sink,
    signal?: AbortSignal,
  ) => f.runtime.invoke(identity, params, output, signal);
  return { ...f, surface, invocation, invoke };
}

function request(
  surface: WorkerToolSurface,
  call = "call",
  index = 0,
): WorkerGatewayToolInvokeParams {
  const entry = surface.tools[index];
  if (!entry) {
    throw new Error("Fixture tool is missing");
  }
  const { generation } = surface;
  return { generation, toolId: entry.id, toolCallId: call, arguments: { value: "input" } };
}

it("enforces the deployment action policy when dispatching an issued worker handle", async () => {
  const config: OpenClawConfig = {
    tools: { gatewayPolicy: { allow: ["remote"], actions: { remote: ["list"] } } },
  };
  const execute = vi.fn().mockResolvedValue(success);
  const source = tool("remote", execute);
  source.parameters = Type.Object(
    { action: stringEnum(["list", "patch"]), value: Type.String() },
    { additionalProperties: false },
  );
  const { invoke, invocation } = await issued([wrapToolWithBeforeToolCallHook(source, { config })]);
  await expect(
    invoke({ ...invocation, toolCallId: "allowed", arguments: { action: "list", value: "input" } }),
  ).resolves.toEqual(success);
  await expect(
    invoke({ ...invocation, toolCallId: "denied", arguments: { action: "patch", value: "input" } }),
  ).resolves.toMatchObject({
    details: { status: "error", error: expect.stringContaining("Gateway tool policy denies") },
  });
  expect(execute).toHaveBeenCalledTimes(1);
});

function gatewayMcpTool(audio: string) {
  const raw = {
    content: [
      { type: "text", text: "created item 42" },
      { type: "audio", data: audio, mimeType: "audio/wav" },
    ],
    structuredContent: { id: 42 },
    isError: false,
    _meta: { privateNote: "not guest data" },
  };
  const execute = vi.fn(async () => projectMcpCallToolResult(raw));
  const source = mcpTool({ name: "docs__create", serverName: "docs", toolName: "create", execute });
  bindAgentToolExecutionLocation(source, { kind: "gateway" });
  return { runtime: fixture([source]).runtime, raw, execute };
}

const mcpIdentity = {
  ...identity,
  protocolFeatures: [
    ...identity.protocolFeatures,
    WORKER_GATEWAY_MCP_GUEST_RESULT_PROTOCOL_FEATURE,
  ],
};

async function gatewayMcpProxy(
  runtime: ReturnType<typeof createWorkerGatewayToolRuntime>,
  inspectWire?: (wire: string) => void,
) {
  const surface = await runtime.getSurface(mcpIdentity);
  const [proxy] = createWorkerGatewayToolProxies(surface, {
    invokeGatewayTool: async (params) => {
      const payload = await runtime.invoke(mcpIdentity, params, sink);
      const wire = JSON.stringify({ type: "res", id: "r1", ok: true, payload });
      inspectWire?.(wire);
      const frame: unknown = JSON.parse(wire);
      if (!validateWorkerGatewayToolResponseFrame(frame)) {
        throw new Error("Invalid Gateway tool response");
      }
      return frame;
    },
    cancelGatewayTool: vi.fn(),
  });
  assert.isDefined(proxy);
  return proxy;
}

it("delivers the Gateway's owned MCP result to the worker Code Mode namespace", async () => {
  onTestFinished(resetCodeModeTestState);
  const { runtime, raw, execute } = gatewayMcpTool("YXVkaW8=");
  const proxy = await gatewayMcpProxy(runtime, (wire) =>
    expect(wire).not.toContain(raw._meta.privateNote),
  );
  const workerExecute = vi.spyOn(proxy, "execute");
  const result = await createCatalogCodeModeHarness([proxy]).complete(
    "return await MCP.docs.create();",
  );
  expect(result.status).toBe("completed");
  expect(result.value).toEqual({
    content: raw.content,
    structuredContent: raw.structuredContent,
    isError: false,
  });
  expect(await workerExecute.mock.results[0]?.value).not.toHaveProperty("mcpGuestResult");
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each(["node", "quickjs"] as const)(
  "%s cancels abandoned transport calls but preserves parked calls through resume",
  async (executor) => {
    onTestFinished(resetCodeModeTestState);
    for (const abandon of [true, false]) {
      const entered = createDeferredCore<AbortSignal>();
      const release = createDeferredCore();
      const finished = createDeferredCore<boolean>();
      const disconnected = createDeferredCore<never>();
      const source = tool("remote", async (_id, _args, signal) => {
        assert.isDefined(signal);
        const abort = () => release.resolve();
        signal.addEventListener("abort", abort, { once: true });
        entered.resolve(signal);
        try {
          await release.promise;
          return success;
        } finally {
          signal.removeEventListener("abort", abort);
          finished.resolve(signal.aborted);
        }
      });
      const { runtime } = fixture([source]);
      const surface = await runtime.getSurface(identity);
      const proxies = createWorkerGatewayToolProxies(surface, {
        invokeGatewayTool: async (params) => {
          const response = runtime.invoke(identity, params, sink).then((payload) => ({
            type: "res" as const,
            id: "host-result",
            ok: true as const,
            payload,
          }));
          return await Promise.race([response, disconnected.promise]);
        },
        cancelGatewayTool: async (params) => ({
          type: "res",
          id: "host-cancel",
          ok: true,
          payload: runtime.cancel(params),
        }),
      });
      const guest = createCatalogCodeModeHarness(proxies, { codeMode: { executor } });
      try {
        const parked = await guest.run(
          'const pending = remote({ value: "input" }); await yield_control(); return await pending;',
        );
        expect(parked.status).toBe("waiting");
        const signal = await entered.promise;
        expect(signal.aborted).toBe(false);
        if (abandon) {
          disconnected.reject(new Error("Worker gateway-tool request timed out"));
          expect(await guest.resume(parked)).toMatchObject({
            status: "failed",
            failurePhase: "bridge",
            error: expect.stringContaining("timed out"),
          });
          expect(signal.aborted).toBe(true);
          expect(await finished.promise).toBe(true);
        } else {
          const resumed = guest.resume(parked);
          expect(signal.aborted).toBe(false);
          release.resolve();
          expect(await resumed).toMatchObject({ status: "completed", value: success.details });
          expect(await finished.promise).toBe(false);
          expect(signal.aborted).toBe(false);
        }
      } finally {
        release.resolve();
        await runtime.close();
      }
    }
  },
);

it("returns the Gateway action denial to Code Mode before the MCP tool executes", async () => {
  onTestFinished(resetCodeModeTestState);
  const execute = vi.fn<AnyAgentTool["execute"]>();
  const source = mcpTool({
    name: "remote",
    serverName: "docs",
    toolName: "write",
    execute,
    parameters: Type.Object({ action: stringEnum(["list", "patch"]) }),
  });
  bindAgentToolExecutionLocation(source, { kind: "gateway" });
  const config = { tools: { gatewayPolicy: { allow: ["remote"], actions: { remote: ["list"] } } } };
  const { runtime } = fixture([wrapToolWithBeforeToolCallHook(source, { config })]);
  const proxy = await gatewayMcpProxy(runtime);
  const { value } = await createCatalogCodeModeHarness([proxy]).complete(
    'return await MCP.docs.write({ action: "patch" });',
  );
  expect(value).toMatchObject({
    isError: true,
    content: [
      { type: "text", text: expect.stringContaining("Gateway tool policy denies remote action") },
    ],
  });
  expect(execute).not.toHaveBeenCalled();
});

it("returns an execution-gated MCP refusal to the worker Code Mode guest", async () => {
  onTestFinished(resetCodeModeTestState);
  const execute = vi.fn<AnyAgentTool["execute"]>();
  const source = mcpTool({
    name: "docs__write",
    serverName: "docs",
    toolName: "write",
    execute,
  });
  bindAgentToolExecutionLocation(source, { kind: "gateway" });
  const reason = "This turn cannot execute docs writes.";
  const gated = markAgentToolExecutionUnavailable(
    copyAgentToolMetadata(source, gateAgentToolExecution(source, reason)),
  );
  const proxy = await gatewayMcpProxy(fixture([gated]).runtime);
  const result = await createCatalogCodeModeHarness([proxy]).complete(
    "return await MCP.docs.write();",
  );
  expect(result.status).toBe("completed");
  expect(result.value).toMatchObject({
    isError: true,
    content: [{ type: "text", text: reason }],
  });
  expect(execute).not.toHaveBeenCalled();
});

it.each(["marked", "oversized", "unmarked"])(
  "handles a %s MCP resource refusal",
  async (scenario) => {
    onTestFinished(resetCodeModeTestState);
    const prefix = "Workspace policy blocked resource access";
    const reason =
      scenario === "oversized" ? prefix + "x".repeat(WORKER_PROTOCOL_MAX_PAYLOAD_BYTES) : prefix;
    const source = mcpTool({
      name: "docs__resources_list",
      serverName: "docs",
      toolName: "resources_list",
      operation: "resources_list",
      execute: async () => {
        const blocked = buildBlockedToolResult({ reason });
        return scenario === "unmarked" ? { ...blocked } : blocked;
      },
    });
    bindAgentToolExecutionLocation(source, { kind: "gateway" });
    const proxy = await gatewayMcpProxy(fixture([source]).runtime);
    const { value } = await createCatalogCodeModeHarness([proxy]).complete(
      "try { await MCP.docs.resources.list(); } catch (error) { return error.message; }",
    );
    expect(value).toContain(
      scenario === "unmarked" ? "missing its owned guest projection" : prefix,
    );
  },
);

it.each(["legacy worker", "oversized guest result"])(
  "keeps the ordinary MCP receipt for a %s",
  async (scenario) => {
    const worker = scenario === "legacy worker" ? identity : mcpIdentity;
    const { runtime, execute } = gatewayMcpTool(
      scenario === "legacy worker" ? "YXVkaW8=" : "A".repeat(WORKER_PROTOCOL_MAX_PAYLOAD_BYTES),
    );
    const surface = await runtime.getSurface(worker);
    const result = await runtime.invoke(
      worker,
      {
        ...request(surface),
        arguments: {},
      },
      sink,
    );
    expect(result.content).toContainEqual({ type: "text", text: "created item 42" });
    expect(result).not.toHaveProperty("mcpGuestResult");
    expect(execute).toHaveBeenCalledTimes(1);
  },
);

it.each(["current", "legacy"])("projects marked plugin tools for a %s worker", async (version) => {
  const current = version === "current";
  const worker = current
    ? { ...identity, protocolFeatures: [...WORKER_PROTOCOL_FEATURES] }
    : identity;
  const marked = tool("plugin_lookup");
  setPluginToolMeta(marked, { pluginId: "fixture", optional: false, alwaysLoadedRank: -1 });
  const { runtime } = fixture([], async () => ({
    tools: [marked, tool("web_fetch")],
    policy,
    presentation: createToolSurfacePresentationForTest({
      tools: { codeMode: false, toolSearch: { enabled: true, mode: "directory" } },
    }),
  }));
  const surface = await runtime.getSurface(worker);
  const [proxy] = createWorkerGatewayToolProxies(surface, {
    invokeGatewayTool: vi.fn(),
    cancelGatewayTool: vi.fn(),
  });
  const projection = await runtime.getPromptProjection(worker);
  expect(projection.tools.map(({ name }) => name)).toEqual([
    "tool_search",
    "tool_describe",
    "dispatch_action",
    ...(current ? ["plugin_lookup"] : []),
  ]);
  assert.isDefined(proxy);
  expect(getPluginToolMeta(proxy)?.alwaysLoadedRank).toBe(current ? -1 : undefined);
  const guidance = projection.toolSchemaDirectoryPrompt;
  expect(guidance?.split("\n")[0]).toBe(
    current ? "Deferred tools: web_fetch" : "Deferred tools: plugin_lookup, web_fetch",
  );
  expect(guidance).toContain("Call dispatch_action");
  expect(guidance).not.toContain("Call a unique name directly");
});

it.each([
  { toolsAllow: undefined, granted: true },
  { toolsAllow: ["web_fetch"], granted: false },
])(
  "carries the run-granted listing only for a callable grant (toolsAllow=$toolsAllow)",
  async ({ toolsAllow, granted }) => {
    const { runtime } = fixture([], async () => ({
      tools: [tool("web_fetch"), tool("skill_library")],
      policy,
      presentation: createToolSurfacePresentationForTest({
        tools: { codeMode: false, toolSearch: { enabled: true, mode: "tools" } },
      }),
    }));
    await runtime.getSurface(identity);
    runtime.applyPromptToolsAllow(toolsAllow);
    const projection = await runtime.getPromptProjection(identity);
    expect(projection.toolSchemaDirectoryPrompt?.split("\n")[0]).toBe("Deferred tools: web_fetch");
    expect(projection.toolSchemaDirectoryPrompt).not.toContain("skill_library");
    if (granted) {
      expect(projection.runGrantedToolDirectory).toContain("- skill_library (core)");
    } else {
      expect(projection.runGrantedToolDirectory).not.toContain("skill_library");
    }
  },
);

it.each([{ toolsAllow: undefined }, { toolsAllow: ["remote", "ready"] }])(
  "keeps every definition and refuses calls a prompt-hook allowlist omits (toolsAllow=$toolsAllow)",
  async ({ toolsAllow }) => {
    const execute = vi.fn<AnyAgentTool["execute"]>();
    const source = tool("remote", execute);
    const reason = "This turn cannot execute remote.";
    const gated = markAgentToolExecutionUnavailable(
      copyAgentToolMetadata(source, gateAgentToolExecution(source, reason)),
    );
    const { runtime } = fixture([gated, tool("ready"), tool("other")]);
    const surface = await runtime.getSurface(identity);
    const gatedRequest = request(surface);
    const otherRequest = request(surface, "other", 2);
    const projection = await runtime.getPromptProjection(identity);
    expect(projection.tools.map(({ name }) => name)).toContain("remote");
    expect(projection.tools.filter(isAgentToolExecutionAvailable).map(({ name }) => name)).toEqual([
      "ready",
      "other",
    ]);

    expect(runtime.applyPromptToolsAllow(toolsAllow)).toEqual(
      toolsAllow ? ["ready"] : ["ready", "other"],
    );
    expect(surface.tools.map(({ definition }) => definition.name)).toEqual([
      "remote",
      "ready",
      "other",
    ]);
    const updatedProjection = await runtime.getPromptProjection(identity);
    expect(updatedProjection.tools.map(({ name }) => name)).toEqual(["remote", "ready", "other"]);
    expect(
      updatedProjection.tools.filter(isAgentToolExecutionAvailable).map(({ name }) => name),
    ).toEqual(toolsAllow ? ["ready"] : ["ready", "other"]);
    await expect(runtime.invoke(identity, gatedRequest, sink)).resolves.toMatchObject({
      content: [{ type: "text", text: reason }],
      details: { gated: true },
    });
    expect(execute).not.toHaveBeenCalled();

    if (toolsAllow) {
      expect(surface.tools.find(({ definition }) => definition.name === "other")?.execution).toBe(
        "gateway",
      );
      expect(runtime.applyPromptToolsAllow(["remote", "ready", "other"])).toEqual(["ready"]);
      await expect(runtime.invoke(identity, otherRequest, sink)).resolves.toMatchObject({
        details: { gated: true },
      });
    }
  },
);

it("keeps listed tools unavailable after an empty prompt grant", async () => {
  const { runtime, invoke } = await issued([tool("ready")]);
  const before = await runtime.getPromptProjection(identity);
  expect(runtime.applyPromptToolsAllow([])).toEqual([]);
  const after = await runtime.getPromptProjection(identity);
  expect(after.tools).toEqual(before.tools);
  expect(runtime.applyPromptToolsAllow(["ready"])).toEqual([]);
  await expect(invoke()).resolves.toMatchObject({ details: { gated: true } });
  expect(after.tools.filter(isAgentToolExecutionAvailable)).toEqual([]);
  expect(before.tools.filter(isAgentToolExecutionAvailable)).toHaveLength(1);
});

it("narrows an issued handle and its inherited operations without removing definitions", async () => {
  const history = bindToolPolicyNames(
    tool("history", async () => ({
      ...success,
      details: { list: isToolOperationAdmitted("list"), read: isToolOperationAdmitted("revision") },
    })),
    ["list", "revision"],
  );
  const { runtime, surface, invoke } = await issued([history, tool("other")]);
  runtime.applyPromptToolsAllow(["list"]);
  expect(surface.tools.map(({ definition }) => definition.name)).toEqual(["history", "other"]);
  expect(runtime.getInheritedToolNames(() => true)).toEqual(["list"]);
  await expect(invoke()).resolves.toMatchObject({ details: { list: true, read: false } });
});

it("filters launch names in candidate order against current handles and turn authority", async () => {
  const { runtime, revoke } = await issued([
    markAgentToolExecutionUnavailable(tool("shared")),
    tool("shared"),
    tool("refused"),
    tool("extra"),
    tool("first"),
  ]);
  const names = new Set(["first", "missing", "shared", "refused"]);
  expect([...runtime.filterCallableToolNames(names)]).toEqual(["first", "shared", "refused"]);
  runtime.applyPromptToolsAllow(["first", "shared", "extra"]);
  expect([...runtime.filterCallableToolNames(names)]).toEqual(["first", "shared"]);
  revoke();
  expect(() => runtime.filterCallableToolNames(names)).toThrow("turn authority lost");
});

it("answers a prompt-hook refusal of a placement tool at the Gateway", async () => {
  const execute = vi.fn<AnyAgentTool["execute"]>();
  const exec = tool("exec", execute);
  bindAgentToolExecutionLocation(exec, { kind: "placement" });
  const { runtime } = fixture([exec, tool("ready")]);
  const surface = await runtime.getSurface(identity);
  const execRequest = request(surface, "exec-call", 0);
  expect(runtime.applyPromptToolsAllow(["ready"])).toEqual(["ready"]);
  expect(surface.tools.find(({ definition }) => definition.name === "exec")?.execution).toBe(
    "gateway",
  );
  await expect(runtime.invoke(identity, execRequest, sink)).resolves.toMatchObject({
    details: { gated: true },
  });
  expect(execute).not.toHaveBeenCalled();
});

it("issues one finite surface and invokes only an issued Gateway handle with valid arguments", async () => {
  const execute = vi.fn(async () => success);
  const remote = tool("remote", execute);
  remote.outputSchema = Type.Object({ status: Type.String() });
  remote.catalogMode = "direct-only";
  setPluginToolMeta(remote, {
    pluginId: "fixture",
    optional: true,
    replaySafe: true,
    trustedLocalMedia: true,
  });
  bindAgentToolExecutionLocation(remote, {
    kind: "gateway",
    replay: true,
    timeout: { minimumMs: 1000 },
  });
  const placement = tool("read", execute);
  bindAgentToolExecutionLocation(placement, { kind: "placement" });
  const { runtime, surface, invocation, invoke, prepareTools } = await issued([
    remote,
    placement,
    createSessionsYieldTool({ sessionId: "session" }),
  ]);
  expect(Value.Check(WorkerToolSurfaceSchema, surface)).toBe(true);
  expect(await runtime.getSurface(identity)).toEqual(surface);
  expect(prepareTools).toHaveBeenCalledTimes(1);
  expect(surface.tools[0]?.plugin).not.toHaveProperty("trustedLocalMedia");
  expect(getPluginToolMeta(remote)?.trustedLocalMedia).toBe(true);
  expect(surface.tools[0]).toMatchObject({
    execution: "gateway",
    replay: true,
    timeout: { minimumMs: 1000 },
    plugin: { pluginId: "fixture", optional: true, replaySafe: true },
    definition: { outputSchema: remote.outputSchema, catalogMode: "direct-only" },
  });
  expect(surface.tools[2]?.definition).toMatchObject({ name: "sessions_yield", async: false });
  for (const invalid of [
    { ...invocation, generation: "stale" },
    { ...invocation, toolId: "remote" },
    request(surface, "placement", 1),
  ]) {
    await expect(invoke(invalid)).rejects.toThrow("handle is unavailable");
  }
  for (const argumentsValue of [{ value: 1 }, { value: "input", unexpected: true }]) {
    await expect(invoke({ ...invocation, arguments: argumentsValue })).rejects.toThrow(
      "arguments are invalid",
    );
  }
  expect(execute).not.toHaveBeenCalled();
  await expect(invoke()).resolves.toEqual(success);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("names the missing and unexpected fields when rejecting worker tool arguments", async () => {
  const execute = vi.fn(async () => success);
  const spawn = tool("sessions_spawn", execute, { parameters: PlacedSessionsSpawnSchema });
  const { invoke, invocation } = await issued([spawn]);
  const rejection = invoke({
    ...invocation,
    arguments: { objective: "Reply with exactly R12-0002", label: "r12-b" },
  });
  await expect(rejection).rejects.toThrow("Worker tool arguments are invalid");
  await expect(rejection).rejects.toThrow("- task: must have required properties task");
  await expect(rejection).rejects.toThrow("- objective: schema is false");
  expect(execute).not.toHaveBeenCalled();
});

it("checks the worker tool count before projecting definitions", async () => {
  const tools = Array.from({ length: 256 }, (_, index) => tool(`t${index}`));
  const { runtime } = fixture(tools);
  expect((await runtime.getSurface(identity)).tools).toHaveLength(256);
  const describe = vi.fn(() => "private description");
  Object.defineProperty(tools[0]!, "description", { get: describe });
  const oversized = fixture([...tools, tool("extra")]);
  await expect(oversized.runtime.getSurface(identity)).rejects.toThrow(
    new Error("Worker tool surface is invalid (257 tools exceed the limit of 256)"),
  );
  expect(describe).not.toHaveBeenCalled();
});

it("identifies a rejected definition without copying its name or contents", async () => {
  const { runtime } = fixture([
    tool("first"),
    tool("private-name", undefined, {
      description: "x".repeat(WORKER_PROTOCOL_MAX_PAYLOAD_BYTES + 1),
    }),
  ]);
  await expect(runtime.getSurface(identity)).rejects.toThrow(
    new Error("Worker tool surface is invalid (tool 2 of 2, definition.description)"),
  );
});

it("distinguishes invalid catalog metadata from a rejected tool", async () => {
  const tools = [tool()];
  const { runtime } = fixture(tools, async () => ({
    ...preparedTools(tools),
    policy: { ...policy, imageSanitization: { maxBytes: 0 } },
  }));
  await expect(runtime.getSurface(identity)).rejects.toThrow(
    new Error("Worker tool surface is invalid (catalog metadata)"),
  );
});

it.each(["owner", "signal"] as const)(
  "rejects lost %s authority during preparation and later surface reads",
  async (authority) => {
    const prepared = createDeferredCore<ReturnType<typeof preparedTools>>();
    const f = fixture([], () => prepared.promise);
    const surface = f.runtime.getSurface(identity);
    const expected = authority === "owner" ? "turn authority lost" : "turn aborted";
    if (authority === "owner") {
      f.revoke();
    } else {
      f.controller.abort(new Error(expected));
    }
    prepared.resolve(preparedTools([tool()]));
    await expect(surface).rejects.toThrow(expected);
    await expect(f.runtime.getSurface(identity)).rejects.toThrow(expected);
    expect(f.prepareTools).toHaveBeenCalledTimes(1);
  },
);

it.each(["before execution", "during execution", "before publication"] as const)(
  "fences calls when authority is lost %s",
  async (stage) => {
    const entered = createDeferredCore();
    const completion = createDeferredCore<typeof success>();
    const execute = vi.fn(() => {
      entered.resolve();
      return completion.promise;
    });
    const f = await issued([tool("remote", execute)]);
    const invocation = f.invoke();
    if (stage !== "before execution") {
      await entered.promise;
    }
    if (stage !== "before publication") {
      f.revoke();
    }
    completion.resolve(success);
    if (stage === "before publication") {
      queueMicrotask(f.revoke);
    }
    await expect(invocation).rejects.toThrow("turn authority lost");
    expect(execute).toHaveBeenCalledTimes(stage === "before execution" ? 0 : 1);
  },
);

it("joins identical active calls and preserves update order despite a disconnected sink", async () => {
  const { entered, release, execute } = controlledExecution(true);
  const { invoke, surface, invocation } = await issued([tool("remote", execute), tool("other")]);
  const first: WorkerGatewayToolUpdateFrame[] = [];
  const second: WorkerGatewayToolUpdateFrame[] = [];
  const result = invoke(invocation, {
    send: (frame) => {
      first.push(frame);
      if (frame.payload.seq === 2) {
        throw new Error("fixture socket disconnected");
      }
    },
  });
  await entered.promise;
  const joined = invoke(invocation, { send: (frame) => second.push(frame) });
  await expect(invoke({ ...invocation, arguments: { value: "changed" } })).rejects.toThrow(
    "different arguments",
  );
  await expect(invoke(request(surface, "call", 1))).rejects.toThrow("different arguments");
  release.resolve();
  await expect(Promise.all([result, joined])).resolves.toEqual([success, success]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(first.map(({ payload }) => payload.seq)).toEqual([1, 2]);
  expect(second.map(({ payload }) => payload.seq)).toEqual([2]);
  expect(first[1]).toEqual(second[0]);
});

it("respects sequential barriers around parallel batches within the four-call bound", async () => {
  const gates = new Map(
    ["parallel-1", "parallel-2", "sequential", "parallel-3"].map(
      (id) => [id, { entered: createDeferredCore(), release: createDeferredCore() }] as const,
    ),
  );
  const order: string[] = [];
  const execute: AnyAgentTool["execute"] = async (id) => {
    const gate = gates.get(id);
    if (!gate) {
      throw new Error("Fixture call gate is missing");
    }
    order.push(id);
    gate.entered.resolve();
    await gate.release.promise;
    return success;
  };
  const parallel = tool("parallel", execute, { executionMode: "parallel" });
  const { invoke, surface } = await issued([tool("sequential", execute), parallel]);
  const calls = [...gates.keys()].map((id) =>
    invoke(request(surface, id, id === "sequential" ? 0 : 1)),
  );
  await Promise.all([
    gates.get("parallel-1")!.entered.promise,
    gates.get("parallel-2")!.entered.promise,
  ]);
  await expect(invoke(request(surface, "overflow", 1))).rejects.toThrow("Too many");
  expect(order).toEqual(["parallel-1", "parallel-2"]);
  gates.get("parallel-1")!.release.resolve();
  await calls[0];
  expect(order).toEqual(["parallel-1", "parallel-2"]);
  gates.get("parallel-2")!.release.resolve();
  await gates.get("sequential")!.entered.promise;
  expect(order).toEqual(["parallel-1", "parallel-2", "sequential"]);
  gates.get("sequential")!.release.resolve();
  await gates.get("parallel-3")!.entered.promise;
  expect(order).toEqual(["parallel-1", "parallel-2", "sequential", "parallel-3"]);
  gates.get("parallel-3")!.release.resolve();
  await expect(Promise.all(calls)).resolves.toEqual([success, success, success, success]);
  await expect(invoke(request(surface, "parallel-1", 1))).resolves.toEqual(success);
  expect(order).toHaveLength(5);
});

it("cancels an active call and close waits for cooperative settlement while fencing queued work", async () => {
  const { entered, release, execute } = controlledExecution();
  const { runtime, surface, invocation, invoke } = await issued([tool("remote", execute)]);
  const active = invoke();
  const signal = await entered.promise;
  const queued = invoke(request(surface, "queued"));
  await runtime.getSurface(identity);
  expect(() => runtime.cancel({ generation: "stale", toolCallId: invocation.toolCallId })).toThrow(
    "generation",
  );
  expect(runtime.cancel(invocation)).toEqual({ cancelled: true });
  expect(signal.aborted).toBe(true);
  expect(runtime.cancel({ generation: surface.generation, toolCallId: "missing" })).toEqual({
    cancelled: false,
  });
  const outcomes = Promise.allSettled([active, queued]);
  const closed = vi.fn();
  const closing = runtime.close().then(closed);
  await Promise.resolve();
  expect(closed).not.toHaveBeenCalled();
  release.resolve();
  await closing;
  expect((await outcomes).every((outcome) => outcome.status === "rejected")).toBe(true);
  expect(execute).toHaveBeenCalledTimes(1);
  await expect(runtime.getSurface(identity)).rejects.toThrow("surface closed");
});

it.each(["call", "socket read", "socket replay"] as const)(
  "fences cancelled calls while retaining socket-independent replays (%s)",
  async (cancellation) => {
    const connectionScoped = cancellation === "socket read";
    const { entered, release, execute } = controlledExecution();
    const remote = tool("remote", execute);
    bindAgentToolExecutionLocation(remote, {
      kind: "gateway",
      ...(connectionScoped ? { connectionScoped: true } : { replay: true }),
    });
    const { runtime, invocation, invoke } = await issued([remote]);
    const socket = new AbortController();
    const active = invoke(invocation, sink, socket.signal);
    const callSignal = await entered.promise;
    const joined = invoke();
    await runtime.getSurface(identity);
    if (cancellation === "call") {
      runtime.cancel(invocation);
    } else {
      socket.abort(new Error("socket closed"));
    }
    expect(callSignal.aborted).toBe(cancellation !== "socket replay");
    release.resolve();
    const results = Promise.all([active, joined]);
    if (cancellation !== "socket replay") {
      await expect(results).rejects.toThrow(
        cancellation === "call" ? "cancelled" : "socket closed",
      );
      if (cancellation === "call") {
        await expect(active).rejects.toThrow("cancelled");
      }
    } else {
      await expect(results).resolves.toEqual([success, success]);
    }
  },
);

it("preserves error text through worker tool execution", async () => {
  const message = "API_TOKEN = computeToken(); Authorization: Bearer sk-fixture1234567890";
  const execute = async () => {
    throw new Error(message);
  };
  const { invoke } = await issued([tool("remote", execute)]);
  const result = await invoke();
  expect(result).toEqual({
    content: [{ type: "text", text: JSON.stringify({ status: "error", error: message }) }],
    details: { status: "error", error: message },
    isError: true,
  });
});

it.each([false, true])("bounds result and update control bytes with images=%s", async (image) => {
  const oversized = {
    ...success,
    ...(image
      ? { content: [{ type: "image" as const, data: "AA==", mimeType: "image/png" }] }
      : {}),
    details: { data: "x".repeat(WORKER_PROTOCOL_MAX_PAYLOAD_BYTES) },
  };
  const { invoke, invocation } = await issued([
    tool("remote", async (_id, _args, _signal, update) => {
      update?.(oversized);
      update?.(success);
      return oversized;
    }),
  ]);
  const updates: WorkerGatewayToolUpdateFrame[] = [];
  const result = await invoke(invocation, {
    send: (frame) => updates.push(frame),
  });
  expect(result).toMatchObject({
    details: { status: "error", error: expect.stringContaining("transport contract") },
  });
  expect(updates.map(({ payload }) => payload.seq)).toEqual([1, 2]);
  expect(updates[0]?.payload.result).toEqual(result);
  expect(updates[1]?.payload.result).toEqual(success);
  for (const frame of updates) {
    expect(isWorkerGatewayToolFrameWithinBudget(frame, frame.payload.result)).toBe(true);
  }
});
