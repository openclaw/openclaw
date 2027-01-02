import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { assignTransportErrorDetails } from "@openclaw/ai/transports";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as modelsConfigState from "../../agents/models-config-state.js";
import {
  publishModelsJsonCostSource,
  MODELS_JSON_STATE,
} from "../../agents/models-config-state.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import { createRuntimeLlmUsageFixture } from "../../agents/test-helpers/usage-fixtures.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../../infra/diagnostic-otel-listener-provenance.js";
import { flushDiagnosticsTimeline } from "../../infra/diagnostics-timeline.js";
import { bindModelLlmRuntime } from "../../llm/model-runtime-binding.js";
import {
  getModelTransportContext,
  withModelTransportContext,
} from "../../llm/model-transport-context.js";
import { flushLogger, setLoggerOverride } from "../../logging/logger.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { createRuntimeLlm } from "./runtime-llm.runtime.js";

const hoisted = vi.hoisted(() => ({
  acquireSimpleCompletionModelForAgent:
    vi.fn<
      typeof import("../../agents/simple-completion-runtime.js").acquireSimpleCompletionModelForAgent
    >(),
  completeWithHostAttributedSimpleCompletionModel: vi.fn(),
  resolveSimpleCompletionSelectionForAgent: vi.fn(),
}));

// mock-isolation: Control model acquisition and provider completion without initializing the real runtime.
vi.mock("../../agents/simple-completion-runtime.js", () => ({
  acquireSimpleCompletionModelForAgent: hoisted.acquireSimpleCompletionModelForAgent,
  completeWithHostAttributedSimpleCompletionModel:
    hoisted.completeWithHostAttributedSimpleCompletionModel,
  resolveSimpleCompletionSelectionForAgent: hoisted.resolveSimpleCompletionSelectionForAgent,
}));

const cfg = {
  agents: {
    defaults: {
      model: "openai/gpt-5.5",
    },
  },
} satisfies OpenClawConfig;

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const preparedModel = {
  async [Symbol.asyncDispose]() {},
  selection: {
    provider: "openai",
    modelId: "gpt-5.5",
    agentDir: "/tmp/openclaw-agent",
  },
  model: makeProviderModelFixture<"openai-completions">({
    provider: "openai",
    id: "gpt-5.5",
    api: "openai-completions",
    baseUrl: "https://fixture.invalid/v1",
    contextWindow: 128_000,
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
  }),
  auth: {
    apiKey: "test-api-key",
    source: "test",
    mode: "api-key",
  },
} satisfies Extract<
  Awaited<ReturnType<typeof hoisted.acquireSimpleCompletionModelForAgent>>,
  { model: unknown }
>;

function captureUsageEvents() {
  const events: Array<{
    event: Extract<DiagnosticEventPayload, { type: "model.usage" }>;
    hostPluginId?: string;
    internal?: boolean;
    trusted: boolean;
  }> = [];
  const stop = onTrustedInternalDiagnosticEvent(
    markTrustedOtelDiagnosticListener((event, metadata, privateData) => {
      if (event.type === "model.usage") {
        events.push({
          event,
          hostPluginId: (privateData as { hostPluginId?: string }).hostPluginId,
          internal: metadata.internal,
          trusted: metadata.trusted,
        });
      }
    }),
  );
  return { events, stop };
}

describe("runtime.llm.complete diagnostics", () => {
  beforeEach(() => {
    resetDiagnosticEventsForTest();
    hoisted.acquireSimpleCompletionModelForAgent.mockReset();
    hoisted.completeWithHostAttributedSimpleCompletionModel.mockReset();
    hoisted.resolveSimpleCompletionSelectionForAgent.mockReset();
    hoisted.acquireSimpleCompletionModelForAgent.mockResolvedValue(preparedModel);
    hoisted.resolveSimpleCompletionSelectionForAgent.mockReturnValue(preparedModel.selection);
    hoisted.completeWithHostAttributedSimpleCompletionModel.mockResolvedValue({
      content: [{ type: "text", text: "done" }],
      usage: createRuntimeLlmUsageFixture(),
      stopReason: "stop",
    });
  });

  it("emits one trusted usage event using only host-owned plugin identity", async () => {
    const usageEvents = captureUsageEvents();
    const llm = createRuntimeLlm({
      getConfig: () => cfg,
      authority: {
        caller: { kind: "host", id: "runtime-test" },
        pluginIdForPolicy: "trusted-plugin",
        allowComplete: true,
      },
    });

    const result = await llm.complete({
      messages: [{ role: "user", content: "Ping" }],
      purpose: "test-purpose",
      caller: { kind: "plugin", id: "spoofed-plugin" },
      pluginId: "spoofed-plugin",
      telemetry: { pluginId: "nested-spoofed-plugin" },
    } as Parameters<typeof llm.complete>[0] & {
      caller: unknown;
      pluginId: string;
      telemetry: { pluginId: string };
    });
    usageEvents.stop();

    expect(result.execution).toEqual({
      mode: "direct-provider",
      owner: { kind: "provider", id: "openai" },
    });
    expect(result.audit).toEqual({
      caller: { kind: "host", id: "runtime-test" },
      purpose: "test-purpose",
    });
    expect(usageEvents.events).toEqual([
      {
        trusted: true,
        hostPluginId: "trusted-plugin",
        internal: true,
        event: expect.objectContaining({
          type: "model.usage",
          agentId: "main",
          provider: "openai",
          model: "gpt-5.5",
          usage: {
            input: 11,
            output: 7,
            cacheRead: 5,
            cacheWrite: 2,
            promptTokens: 18,
            total: 25,
          },
          costUsd: 0.0042,
        }),
      },
    ]);
  });

  it("uses prices published by model preparation before finalizing usage", async () => {
    const agentDir = path.join(tmpdir(), `openclaw-plugin-completion-pricing-${process.pid}`);
    const scopedConfig: OpenClawConfig = {
      ...cfg,
      agents: { ...cfg.agents, entries: { main: { agentDir } } },
    };
    const publish = (input: number) =>
      publishModelsJsonCostSource(
        agentDir,
        JSON.stringify({
          providers: {
            openai: {
              models: [{ id: "gpt-5.5", cost: { input, output: 0, cacheRead: 0, cacheWrite: 0 } }],
            },
          },
        }),
      );
    publish(1);
    hoisted.acquireSimpleCompletionModelForAgent.mockImplementationOnce(async () => {
      publish(7);
      return preparedModel;
    });
    hoisted.completeWithHostAttributedSimpleCompletionModel.mockResolvedValue({
      content: [{ type: "text", text: "done" }],
      usage: { input: 1_000, output: 0 },
      stopReason: "stop",
    });
    try {
      const llm = createRuntimeLlm({
        getConfig: () => scopedConfig,
        authority: { caller: { kind: "host", id: "runtime-test" }, allowComplete: true },
      });
      const result = await llm.complete({ messages: [{ role: "user", content: "Ping" }] });
      expect(result.usage.costUsd).toBe(0.007);
    } finally {
      MODELS_JSON_STATE.costCache.delete(agentDir);
    }
  });

  it.each([
    { name: "unpriced adapter zero", cost: { total: 0 }, expected: undefined },
    { name: "authored free price", cost: { total: 0 }, free: true, expected: 0 },
    {
      name: "provider-billed zero",
      cost: { total: 0, totalOrigin: "provider-billed" },
      expected: 0,
    },
    { name: "zero with recorded components", cost: { total: 0, input: 0.25 }, expected: 0 },
    { name: "legacy numeric zero", cost: 0, expected: 0 },
    { name: "legacy USD zero", cost: { totalUsd: 0, total: 1 }, expected: 0 },
  ])(
    "preserves cost evidence without inventing prices: $name",
    async ({ cost, free, expected }) => {
      const prepared = {
        ...preparedModel,
        selection: { ...preparedModel.selection, provider: "pricing-fixture", modelId: "unpriced" },
        model: { ...preparedModel.model, provider: "pricing-fixture", id: "unpriced" },
      };
      hoisted.acquireSimpleCompletionModelForAgent.mockResolvedValue(prepared);
      hoisted.resolveSimpleCompletionSelectionForAgent.mockReturnValue(prepared.selection);
      hoisted.completeWithHostAttributedSimpleCompletionModel.mockResolvedValue({
        content: [{ type: "text", text: "done" }],
        stopReason: "stop",
        usage: { input: 1_000, output: 500, cost },
      });
      const config: OpenClawConfig = {
        ...cfg,
        ...(free
          ? {
              models: {
                providers: {
                  "pricing-fixture": {
                    baseUrl: "https://pricing.invalid",
                    models: [
                      {
                        ...prepared.model,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      },
                    ],
                  },
                },
              },
            }
          : {}),
      };
      const llm = createRuntimeLlm({
        getConfig: () => config,
        authority: { allowComplete: true, allowModelOverride: true },
      });
      const result = await llm.complete({
        model: "pricing-fixture/unpriced",
        messages: [{ role: "user", content: "Ping" }],
      });
      expect(result.usage?.costUsd).toBe(expected);
    },
  );

  it.each([
    ["absent", undefined, true, undefined, undefined],
    ["unavailable usage", { usageReport: { state: "unavailable" } }, true, undefined, undefined],
    [
      "all-zero",
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      true,
      undefined,
      undefined,
    ],
    ["reasoning-only", { reasoningTokens: 7 }, true, undefined, undefined],
    [
      "unavailable context usage",
      { contextUsage: { state: "unavailable" } },
      true,
      undefined,
      undefined,
    ],
    [
      "input-only",
      { input: 4 },
      true,
      { input: 4, output: 0, cacheRead: 0, cacheWrite: 0, promptTokens: 4, total: 4 },
      undefined,
    ],
    [
      "cache-only",
      { cacheRead: 9 },
      true,
      { input: 0, output: 0, cacheRead: 9, cacheWrite: 0, promptTokens: 9, total: 9 },
      undefined,
    ],
    [
      "positive explicit cost-only",
      { cost: { total: 0.0042 } },
      true,
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, promptTokens: 0, total: 0 },
      0.0042,
    ],
    ["zero explicit cost-only", { cost: { total: 0 } }, true, undefined, undefined],
    ["disabled", { input: 1 }, false, undefined, undefined],
  ] as const)(
    "emits usage only for positive enabled tokens or cost: %s",
    async (_name, rawUsage, enabled, expectedEventUsage, expectedCostUsd) => {
      using pricing = vi.spyOn(modelsConfigState, "captureModelsJsonCostSource");
      const needsNoPricing = _name === "absent" || _name === "unavailable usage";
      if (needsNoPricing) {
        pricing.mockRejectedValue(new Error("Unavailable usage must not prepare pricing"));
      }
      hoisted.completeWithHostAttributedSimpleCompletionModel.mockResolvedValueOnce({
        content: [{ type: "text", text: "done" }],
        usage: rawUsage,
        stopReason: "stop",
      });
      const usageEvents = captureUsageEvents();
      const llm = createRuntimeLlm({
        getConfig: () => (enabled ? cfg : { ...cfg, diagnostics: { enabled: false } }),
        authority: { allowComplete: true, pluginIdForPolicy: "trusted-plugin" },
      });

      await llm.complete({ messages: [{ role: "user", content: "Ping" }] });
      usageEvents.stop();
      if (needsNoPricing) {
        expect(pricing).not.toHaveBeenCalled();
      }

      if (expectedEventUsage) {
        expect(usageEvents.events).toEqual([
          {
            trusted: true,
            hostPluginId: "trusted-plugin",
            internal: true,
            event: expect.objectContaining({
              usage: expectedEventUsage,
              ...(expectedCostUsd !== undefined ? { costUsd: expectedCostUsd } : {}),
            }),
          },
        ]);
      } else {
        expect(usageEvents.events).toHaveLength(0);
      }
    },
  );

  it.each([
    ["resolved provider error", "error", [{ type: "text", text: "partial" }], "partial"],
    ["thinking-only completion", "stop", [{ type: "thinking", thinking: "hidden" }], ""],
  ] as const)("keeps %s usage silent", async (_name, stopReason, content, expectedText) => {
    hoisted.completeWithHostAttributedSimpleCompletionModel.mockResolvedValueOnce({
      content,
      stopReason,
      usage: { input: 11, output: 7, totalTokens: 18 },
    });
    const usageEvents = captureUsageEvents();
    const llm = createRuntimeLlm({
      getConfig: () => cfg,
      authority: { allowComplete: true, pluginIdForPolicy: "trusted-plugin" },
    });

    await expect(
      llm.complete({ messages: [{ role: "user", content: "Ping" }] }),
    ).resolves.toMatchObject({ text: expectedText, stopReason });
    usageEvents.stop();

    expect(usageEvents.events).toEqual([]);
  });

  it.each([false, true])(
    "correlates the real transport warning with completion logs with timeline enabled=%s",
    async (timeline) => {
      const { completeWithHostAttributedSimpleCompletionModel } =
        await import("../../agents/simple-completion-execution.js");
      hoisted.completeWithHostAttributedSimpleCompletionModel.mockImplementationOnce(
        completeWithHostAttributedSimpleCompletionModel,
      );
      const model = preparedModel.model;
      hoisted.acquireSimpleCompletionModelForAgent.mockResolvedValueOnce({
        ...preparedModel,
        model: bindModelLlmRuntime(
          model,
          {
            ...defaultLlmRuntime,
            completeSimple: async (current) => {
              const output = makeAssistantMessageFixture({
                api: current.api,
                provider: current.provider,
                model: current.id,
                content: [],
              });
              assignTransportErrorDetails(
                output,
                Object.assign(new Error("connection reset"), { code: "ECONNRESET" }),
              );
              return output;
            },
          },
          model,
        ),
      });

      const sessionKey = "agent:main:transport-session";
      const llm = createRuntimeLlm({
        getConfig: () => cfg,
        authority: {
          caller: { kind: "host", id: "runtime-test" },
          allowComplete: true,
          sessionKey,
        },
      });
      const dir = tempDirs.make("runtime-llm-transport-");
      const logFile = path.join(dir, "openclaw.log");
      setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile });
      try {
        await withEnvAsync(
          {
            OPENCLAW_DIAGNOSTICS: timeline ? "timeline" : undefined,
            OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: timeline
              ? path.join(dir, "timeline.jsonl")
              : undefined,
          },
          async () => {
            await expect(
              llm.complete({ messages: [{ role: "user", content: "Ping" }] }),
            ).resolves.toMatchObject({ stopReason: "error", audit: { sessionKey } });
          },
        );
      } finally {
        flushDiagnosticsTimeline();
        await flushLogger();
        setLoggerOverride(null);
      }
      const logs: Array<{ message?: string; "1"?: unknown }> = (await readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const terminal = logs
        .filter(({ message }) => message === "plugin llm completion")
        .map((record) => record["1"]);
      expect(terminal).toEqual([
        expect.objectContaining({ sessionKey, runId: expect.any(String), stopReason: "error" }),
      ]);
      const runId = expect.stringMatching(
        /^Model request failed sessionKey="agent:main:transport-session" runId="([^"]+)" requestId="\1:1" requestNumber=1$/u,
      );
      const warnings = logs.filter(({ message }) => message?.startsWith("Model request failed"));
      expect(warnings).toEqual([expect.objectContaining({ message: runId })]);
      const warningRunId = warnings[0]?.message?.match(/runId="([^"]+)"/u)?.[1];
      expect(terminal[0]).toMatchObject({ runId: warningRunId });
    },
  );

  it.each([false, true])(
    "inherits transport priority while isolating completion identity with timeline enabled=%s",
    async (timeline) => {
      const { completeWithHostAttributedSimpleCompletionModel } =
        await import("../../agents/simple-completion-execution.js");
      hoisted.completeWithHostAttributedSimpleCompletionModel.mockImplementation(
        completeWithHostAttributedSimpleCompletionModel,
      );
      const contexts: ReturnType<typeof getModelTransportContext>[] = [];
      const model = preparedModel.model;
      hoisted.acquireSimpleCompletionModelForAgent.mockResolvedValue({
        ...preparedModel,
        model: bindModelLlmRuntime(
          model,
          {
            ...defaultLlmRuntime,
            completeSimple: async (current) => {
              contexts.push(getModelTransportContext());
              return makeAssistantMessageFixture({
                api: current.api,
                provider: current.provider,
                model: current.id,
                content: [{ type: "text", text: "done" }],
                stopReason: "stop",
              });
            },
          },
          model,
        ),
      });
      const outerContext = {
        sessionKey: "foreground-session",
        runId: "foreground-run",
        requestId: "foreground-call",
        priority: "interactive" as const,
        maxRetryDelayMs: 1_000,
        timeoutMs: 2_500,
        onRateLimitWait: vi.fn(),
      };
      const sessionKey = "agent:main:transport-session";
      const llm = createRuntimeLlm({
        getConfig: () => cfg,
        authority: { allowComplete: true, sessionKey },
      });
      const file = path.join(tempDirs.make("runtime-llm-priority-"), "timeline.jsonl");
      const complete = () => llm.complete({ messages: [{ role: "user", content: "Ping" }] });
      try {
        await withEnvAsync(
          {
            OPENCLAW_DIAGNOSTICS: timeline ? "timeline" : undefined,
            OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: timeline ? file : undefined,
          },
          async () => {
            await withModelTransportContext(outerContext, async () => {
              await expect(complete()).resolves.toMatchObject({ text: "done", stopReason: "stop" });
              expect(getModelTransportContext()).toBe(outerContext);
            });
            expect(getModelTransportContext()).toBeUndefined();
            await expect(complete()).resolves.toMatchObject({ text: "done", stopReason: "stop" });
            expect(getModelTransportContext()).toBeUndefined();
          },
        );
      } finally {
        flushDiagnosticsTimeline();
      }

      expect(contexts).toHaveLength(2);
      for (const context of contexts) {
        expect(context).toMatchObject({
          sessionKey,
          runId: expect.any(String),
          requestId: `${context?.runId}:1`,
        });
        expect(context?.runId).not.toBe(outerContext.runId);
        expect(context?.requestId).not.toBe(outerContext.requestId);
        expect(context?.onRateLimitWait).toBeUndefined();
      }
      expect(contexts[0]?.priority).toBe("interactive");
      expect(contexts[1]?.priority).toBeUndefined();
      if (timeline) {
        expect(contexts[0]?.maxRetryDelayMs).toBeUndefined();
        expect(contexts[0]?.timeoutMs).toBeUndefined();
      } else {
        expect(contexts[0]).toMatchObject({ maxRetryDelayMs: 1_000, timeoutMs: 2_500 });
      }
      expect(contexts[1]?.maxRetryDelayMs).toBeUndefined();
      expect(contexts[1]?.timeoutMs).toBeUndefined();
      expect(outerContext.onRateLimitWait).not.toHaveBeenCalled();
    },
  );

  it("emits no usage when the provider fails", async () => {
    const usageEvents = captureUsageEvents();
    hoisted.completeWithHostAttributedSimpleCompletionModel.mockRejectedValueOnce(
      new Error("provider failed"),
    );
    const llm = createRuntimeLlm({
      getConfig: () => cfg,
      authority: { allowComplete: true },
    });

    await expect(llm.complete({ messages: [{ role: "user", content: "Ping" }] })).rejects.toThrow(
      "provider failed",
    );
    usageEvents.stop();

    expect(usageEvents.events).toHaveLength(0);
  });
});
