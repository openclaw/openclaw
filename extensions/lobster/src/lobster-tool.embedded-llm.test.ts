import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { describe, expect, it, vi } from "vitest";
import plugin from "../index.js";
import * as lobsterGatewayScope from "./lobster-gateway-scope.js";
import * as lobsterRunner from "./lobster-runner.js";
import { createLobsterTool } from "./lobster-tool.js";

// A real request always carries the gateway request scope, which the host binds.
// Stub the scope-bound guards here so these tool tests stay about the tool's
// envelopes and the adapter, and cover the real guards in
// lobster-gateway-scope.test.ts: with no scope bound in a unit test, a resume's
// re-authorization would preempt the tool's own error (Lobster's not-found for a
// consumed token) with a scope error.
const gatewayScopeSpy = vi
  .spyOn(lobsterGatewayScope, "assertEmbeddedRouteRunsInGateway")
  .mockImplementation(() => {});
vi.spyOn(lobsterGatewayScope, "authorizeCheckpointForCaller").mockResolvedValue();
vi.spyOn(lobsterGatewayScope, "authorizeSavedAnswerForCaller").mockResolvedValue();

function fakeApi(overrides: Partial<OpenClawPluginApi> = {}): OpenClawPluginApi {
  return createTestPluginApi({
    id: "lobster",
    name: "lobster",
    source: "test",
    runtime: { version: "test" } as OpenClawPluginApi["runtime"],
    resolvePath: (p) => p,
    ...overrides,
  });
}

function fakeCtx(overrides: Partial<OpenClawPluginToolContext> = {}): OpenClawPluginToolContext {
  return { agentId: "main", sessionKey: "main", sandboxed: false, ...overrides };
}

describe("lobster plugin tool embedded LLM route", () => {
  it("routes native Lobster LLM stages through host-owned isolated completion", async () => {
    const complete = vi.fn().mockResolvedValue({
      text: "```json\n{}\n```",
      provider: "openai",
      model: "openai/default-model",
      usage: { inputTokens: 12, outputTokens: 2, totalTokens: 14 },
    });
    const runtime = {
      version: "test",
      subagent: { complete },
    } as unknown as OpenClawPluginApi["runtime"];
    const runner = { run: vi.fn() };
    const runnerFactory = vi
      .spyOn(lobsterRunner, "createEmbeddedLobsterRunner")
      .mockReturnValue(runner);
    try {
      createLobsterTool(fakeApi({ runtime }), { callerAgentId: "caller-agent" });
      const adapters = runnerFactory.mock.calls[0]?.[0]?.llmAdapters;
      expect(adapters?.openclaw).toBeUndefined();
      const adapter = adapters?.embedded;
      if (!adapter) {
        throw new Error("expected an OpenClaw LLM adapter");
      }
      const outputSchema = {
        type: "object",
        properties: { category: { type: "string" } },
        required: ["category"],
        additionalProperties: false,
      };
      const signal = new AbortController().signal;
      const result = await adapter.invoke({
        args: { provider: "embedded" },
        payload: {
          prompt: "Classify this synthetic item",
          artifacts: [{ kind: "text", text: "Picture day Thursday" }],
          outputSchema,
          metadata: { lane: "triage" },
          schemaVersion: "v2",
          retryContext: { attempt: 2, validationErrors: ["category is required"] },
          temperature: 0.1,
          maxOutputTokens: 128,
        },
        signal,
      });

      // Runs as the calling agent, through the host's background inference, which
      // applies that agent's model, fallback chain and operator authority.
      expect(complete).toHaveBeenCalledExactlyOnceWith({
        agentId: "caller-agent",
        message: JSON.stringify({
          prompt: "Classify this synthetic item",
          artifacts: [{ kind: "text", text: "Picture day Thursday" }],
          outputSchema,
          metadata: { lane: "triage" },
          schemaVersion: "v2",
          retryContext: { attempt: 2, validationErrors: ["category is required"] },
        }),
        extraSystemPrompt: expect.stringContaining("do not call tools"),
        timeoutMs: 30_000,
        signal,
      });
      // No model named: the agent's configured default and failover chain apply.
      expect(vi.mocked(complete).mock.calls[0]?.[0].model).toBeUndefined();
      expect(result).toMatchObject({
        ok: true,
        result: { output: { text: "{}", data: {}, format: "json" } },
      });
    } finally {
      runnerFactory.mockRestore();
    }
  });

  it.each(["not-json", "null"])(
    "distinguishes malformed output from JSON null: %s",
    async (text) => {
      const complete = vi.fn().mockResolvedValue({ text, model: "test-model" });
      const runtime = { subagent: { complete } } as unknown as OpenClawPluginApi["runtime"];
      const runnerFactory = vi
        .spyOn(lobsterRunner, "createEmbeddedLobsterRunner")
        .mockReturnValue({ run: vi.fn() });
      try {
        createLobsterTool(fakeApi({ runtime }), { callerAgentId: "caller-agent" });
        const adapter = runnerFactory.mock.calls[0]?.[0]?.llmAdapters?.embedded;
        if (!adapter) {
          throw new Error("expected an OpenClaw LLM adapter");
        }
        const result = adapter.invoke({
          args: { provider: "embedded" },
          payload: { prompt: "Return JSON", outputSchema: { type: ["object", "null"] } },
        });
        if (text === "null") {
          await expect(result).resolves.toMatchObject({
            ok: true,
            result: { output: { text: "null", data: null, format: "json" } },
          });
        } else {
          await expect(result).rejects.toThrow("returned invalid JSON");
        }
        expect(complete).toHaveBeenCalledTimes(1);
      } finally {
        runnerFactory.mockRestore();
      }
    },
  );

  it("refuses the embedded route without a calling agent rather than running as the plugin owner", async () => {
    const complete = vi.fn();
    const runtime = {
      version: "test",
      subagent: { complete },
    } as unknown as OpenClawPluginApi["runtime"];
    const runnerFactory = vi
      .spyOn(lobsterRunner, "createEmbeddedLobsterRunner")
      .mockReturnValue({ run: vi.fn() });
    try {
      createLobsterTool(fakeApi({ runtime }));
      const adapter = runnerFactory.mock.calls[0]?.[0]?.llmAdapters?.embedded;
      if (!adapter) {
        throw new Error("expected an OpenClaw LLM adapter");
      }
      await expect(
        adapter.invoke({ args: { provider: "embedded" }, payload: { prompt: "Classify" } }),
      ).rejects.toThrow("requires the calling agent");
      expect(complete).not.toHaveBeenCalled();
    } finally {
      runnerFactory.mockRestore();
    }
  });

  it("binds the tool to the agent of the calling session", () => {
    const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
    const runnerFactory = vi
      .spyOn(lobsterRunner, "createEmbeddedLobsterRunner")
      .mockReturnValue({ run: vi.fn() });
    try {
      plugin.register(fakeApi({ registerTool }));
      const factory = registerTool.mock.calls[0]?.[0];
      if (typeof factory !== "function") {
        throw new Error("expected a registered Lobster tool factory");
      }
      factory(fakeCtx({ agentId: "work" }));
      const options = runnerFactory.mock.calls[0]?.[0];
      expect(options?.authorizeReplay).toBeTypeOf("function");
      expect(options?.authorizeCheckpoint).toBeTypeOf("function");
      expect(options?.describeCaller?.()).toMatchObject({ agentId: "work" });
      expect(options?.llmAdapters?.embedded).toBeDefined();
    } finally {
      runnerFactory.mockRestore();
    }
  });

  it("propagates host model authorization rejection for an explicit workflow override", async () => {
    const denied = new Error("Plugin LLM completion model is not allowlisted");
    const complete = vi.fn().mockRejectedValue(denied);
    const runtime = {
      version: "test",
      subagent: { complete },
    } as unknown as OpenClawPluginApi["runtime"];
    const runnerFactory = vi
      .spyOn(lobsterRunner, "createEmbeddedLobsterRunner")
      .mockReturnValue({ run: vi.fn() });
    try {
      createLobsterTool(fakeApi({ runtime }), { callerAgentId: "caller-agent" });
      const adapter = runnerFactory.mock.calls[0]?.[0]?.llmAdapters?.embedded;
      if (!adapter) {
        throw new Error("expected an OpenClaw LLM adapter");
      }
      await expect(
        adapter.invoke({
          args: { provider: "embedded" },
          payload: { prompt: "Classify this synthetic item", model: "openai/blocked-model" },
        }),
      ).rejects.toBe(denied);
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({ model: "openai/blocked-model" }),
      );
    } finally {
      runnerFactory.mockRestore();
    }
  });

  it("requires an explicit embedded route and refuses a provider-omitted step", async () => {
    const complete = vi.fn().mockResolvedValue({ text: '{"category":"synthetic"}' });
    const runtime = {
      version: "test",
      subagent: { complete },
    } as unknown as OpenClawPluginApi["runtime"];
    const runnerFactory = vi
      .spyOn(lobsterRunner, "createEmbeddedLobsterRunner")
      .mockReturnValue({ run: vi.fn() });
    try {
      createLobsterTool(fakeApi({ runtime }), { callerAgentId: "caller-agent" });
      const adapter = runnerFactory.mock.calls[0]?.[0]?.llmAdapters?.embedded;
      if (!adapter) {
        throw new Error("expected an OpenClaw LLM adapter");
      }

      // A step that omits --provider reaches this adapter through Lobster's
      // sole-adapter fallback, which is not an explicit opt-in, so it must be
      // refused rather than served by the ambient owner's credentials.
      await expect(
        adapter.invoke({
          args: { prompt: "Classify this synthetic item" },
          payload: { prompt: "Classify this synthetic item" },
        }),
      ).rejects.toThrow("opt-in");
      expect(complete).not.toHaveBeenCalled();

      // Naming the route in the workflow environment stays a valid opt-in.
      await expect(
        adapter.invoke({
          env: { LOBSTER_LLM_PROVIDER: "embedded" },
          payload: { prompt: "Classify this synthetic item" },
        }),
      ).resolves.toBeDefined();
      expect(complete).toHaveBeenCalledTimes(1);
      // The gateway scope validation runs before host inference is spent.
      expect(gatewayScopeSpy).toHaveBeenCalled();
    } finally {
      runnerFactory.mockRestore();
    }
  });
});
