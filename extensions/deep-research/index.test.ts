import assert from "node:assert/strict";
import {
  applyGatewayToolPolicy,
  createGatewayToolPolicyAssertion,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { Check } from "typebox/value";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";
import { researchToolDefinition } from "./src/contract.js";

it("exposes only permitted research actions when the Gateway assembles tools for chat", () => {
  const allow = ["deep_research"];
  const actions = { deep_research: ["start", "status", "unknown"] };
  const config = { tools: { gatewayPolicy: { allow, actions } } };
  const [tool] = applyGatewayToolPolicy([researchToolDefinition], config);
  assert.ok(tool);
  const status = { action: "status", jobId: "job" };
  const cancel = { ...status, action: "cancel" };
  expect(Check(tool.parameters, status)).toBe(true);
  expect(Check(tool.parameters, cancel)).toBe(false);
  expect(Check(tool.parameters, { action: "unknown" })).toBe(false);
  const authorize = createGatewayToolPolicyAssertion(tool, config);
  expect(() => authorize(status)).not.toThrow();
  expect(() => authorize(cancel)).toThrow('denies deep_research action "cancel"');
  expect(() =>
    applyGatewayToolPolicy([researchToolDefinition], { tools: { gatewayPolicy: { allow } } }),
  ).toThrow("requires tools.gatewayPolicy.actions.deep_research");
});

function createReadOnlyRuntime() {
  const runtime = createPluginRuntimeMock();
  const open = vi.mocked(runtime.state.openKeyedStoreV2);
  const unexpected = async (): Promise<never> => {
    throw new Error("Startup attempted a state mutation");
  };
  open.mockImplementation(() => ({
    entries: async () => [],
    count: async () => 0,
    lookup: async () => undefined,
    lookupMany: async () => [],
    register: unexpected,
    registerIfAbsent: unexpected,
    consume: unexpected,
    delete: unexpected,
    clear: unexpected,
    observe: unexpected,
    compareAndApply: unexpected,
    deleteIfEqual: unexpected,
    entriesInKeyRange: async () => [],
    moveEntriesFrom: unexpected,
  }));
  return { runtime, open, unexpected };
}

it("reports an incompatible Gateway before opening state and preserves invocation checks", async () => {
  const { runtime } = createReadOnlyRuntime();
  const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
  const registerService = vi.fn<OpenClawPluginApi["registerService"]>();
  const api = createTestPluginApi({ id: "deep-research", runtime, registerTool, registerService });
  const scheduler = createTestPluginServiceScheduler();
  try {
    plugin.register(api);
    const service = registerService.mock.calls[0]?.[0];
    const factory = registerTool.mock.calls[0]?.[0];
    assert.ok(service && factory);
    if (service.apiVersion !== 3 || typeof factory !== "object" || !("create" in factory)) {
      throw new Error("Expected versioned registrations");
    }
    const incompatible =
      "Deep research requires Gateway session-work support. Update OpenClaw and restart the Gateway.";
    const unsupported = async (): Promise<never> => {
      throw new Error("Unexpected session work");
    };
    const context = {
      sessionWork: {
        version: 1 as const,
        withCurrent: unsupported,
        admit: unsupported,
        run: unsupported,
      },
      scheduler,
      config: {},
      stateDir: "/unused-research-state",
      logger: api.logger,
    };
    Reflect.deleteProperty(context, "sessionWork");
    await expect(service.start(context)).rejects.toThrow(incompatible);
    expect(runtime.state.openKeyedStoreV2).not.toHaveBeenCalled();
    const current = vi.fn();
    const tool = factory.create({
      agentId: "main",
      sessionKey: "agent:main:research-fixture",
      sessionId: "generation-1",
      assertInvocationCurrent: current,
    });
    assert.ok(tool && !Array.isArray(tool));
    await expect(tool.execute("incompatible", { action: "capabilities" })).rejects.toThrow(
      incompatible,
    );
    current.mockImplementation(() => {
      throw new Error("Invocation revoked");
    });
    await expect(tool.execute("revoked", { action: "capabilities" })).rejects.toThrow(
      "Invocation revoked",
    );
    expect(runtime.llm.complete).not.toHaveBeenCalled();
    expect(runtime.gateway.request).not.toHaveBeenCalled();
  } finally {
    await scheduler.stop();
  }
});

it("registers lazily and scans bounded recovery state without network, invokes with unavailable providers, and retires the service", async () => {
  const { runtime, open, unexpected } = createReadOnlyRuntime();
  const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
  const registerService = vi.fn<OpenClawPluginApi["registerService"]>();
  const api = createTestPluginApi({ id: "deep-research", runtime, registerTool, registerService });
  const scheduler = createTestPluginServiceScheduler();
  try {
    plugin.register(api);
    const serviceRegistration = registerService.mock.calls.at(0);
    const toolRegistration = registerTool.mock.calls.at(0);
    assert.ok(serviceRegistration && toolRegistration);
    const service = serviceRegistration[0];
    const factory = toolRegistration[0];
    if (service.apiVersion !== 3 || typeof factory !== "object" || !("create" in factory)) {
      throw new Error("Expected versioned registrations");
    }
    const serviceContext = {
      sessionWork: {
        version: 1 as const,
        withCurrent: unexpected,
        admit: unexpected,
        run: unexpected,
      },
      scheduler,
      config: {},
      stateDir: "/unused-research-state",
      logger: api.logger,
    };
    await service.start(serviceContext);
    expect(open).toHaveBeenCalledTimes(1);
    expect(runtime.llm.complete).not.toHaveBeenCalled();
    expect(runtime.gateway.request).not.toHaveBeenCalled();
    expect(toolRegistration[1]?.optional).not.toBe(true);
    const current = vi.fn();
    const tool = factory.create({
      agentId: "main",
      sessionKey: "agent:main:research-fixture",
      sessionId: "generation-1",
      assertInvocationCurrent: current,
    });
    if (!tool || Array.isArray(tool)) {
      throw new Error("Expected one tool");
    }
    vi.mocked(runtime.gateway.request).mockRejectedValue(new Error("method unavailable"));
    for (const args of [
      { action: "start" },
      { action: "status" },
      { action: "capabilities", jobId: "job" },
    ]) {
      await expect(tool.execute("invalid", args)).rejects.toThrow("Invalid research data");
    }
    api.config.timeouts = { "plugin.deep-research.capabilities": 10_000 };
    const caller = new AbortController();
    const deadline = new AbortController();
    using timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const response = await tool.execute("capabilities", { action: "capabilities" }, caller.signal);
    expect(timer).toHaveBeenCalledWith(10_000);
    const signal = vi.mocked(runtime.gateway.request).mock.lastCall?.[2]?.signal;
    expect(signal?.aborted).toBe(false);
    deadline.abort();
    expect(signal?.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(response.details).toMatchObject({
      portable: { runtime: "isolated-agent-runtime", nativeFunctionCallingRequired: false },
      managed: {
        available: false,
        reason: "Google research is not activated for this conversation.",
      },
    });
    expect(runtime.llm.complete).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
    await service.stop?.(serviceContext);
    await scheduler.stop();
    await expect(tool.execute("retired", { action: "capabilities" })).rejects.toThrow(
      "running Gateway",
    );
    expect(runtime.gateway.request).toHaveBeenCalledTimes(1);
  } finally {
    await scheduler.stop();
  }
});
