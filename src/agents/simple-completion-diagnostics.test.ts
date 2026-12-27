import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { activityByRunId } from "../logging/diagnostic-run-activity-state.js";
import {
  resetDiagnosticRunActivityForTest,
  startDiagnosticRunActivityTracking,
} from "../logging/diagnostic-run-activity.js";
import {
  startDiagnosticStabilityRecorder,
  stopDiagnosticStabilityRecorder,
} from "../logging/diagnostic-stability.js";
import { runHostPreparedIsolatedCompletion } from "./host-prepared-isolated-completion.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { createUsageFixture } from "./test-helpers/usage-fixtures.js";

const completeSimple = vi.hoisted(() => vi.fn());
// mock-isolation: Supply deterministic provider outcomes without registering live transports.
vi.mock("../llm/stream.js", () => ({ completeSimple }));
// mock-isolation: Provider runtime bootstrap is outside this request-lifecycle boundary.
vi.mock("./ai-transport-runtime-host.js", () => ({ configureAiTransportRuntimeHost: () => {} }));
import { completeWithPreparedSimpleCompletionModel } from "./simple-completion-execution.js";

const model = makeProviderModelFixture({
  id: "test-model",
  provider: "test",
  api: "openai-completions",
  baseUrl: "https://example.invalid/v1",
});
const assistant = makeAssistantMessageFixture({
  api: model.api,
  provider: model.provider,
  stopReason: "stop",
  errorMessage: undefined,
  usage: createUsageFixture(8, 2, 10),
});
const messages = [{ role: "user" as const, content: "Generate a title", timestamp: 1 }];
const complete = () =>
  runWithAiTransportHost(createAiTransportHost(), () =>
    completeWithPreparedSimpleCompletionModel({
      model,
      auth: { apiKey: "synthetic", source: "test", mode: "api-key" },
      context: { messages },
    }),
  );
let stop: (() => void) | undefined;
beforeEach(() => {
  resetDiagnosticEventsForTest();
  setDiagnosticsEnabledForProcess(true);
  resetDiagnosticRunActivityForTest();
  startDiagnosticRunActivityTracking();
  completeSimple.mockReset();
});
afterEach(() => {
  stopDiagnosticStabilityRecorder();
  stop?.();
  stop = undefined;
  resetDiagnosticRunActivityForTest();
  resetDiagnosticEventsForTest();
});

it("does not serialize prompts for the default activity and stability listeners", async () => {
  startDiagnosticStabilityRecorder();
  completeSimple.mockResolvedValue(assistant);
  using stringify = vi.spyOn(JSON, "stringify");

  const unrelatedHost = createAiTransportHost({
    plugin: {
      ...createAiTransportHost().plugin,
      resolveProviderStream: () => {
        throw new Error("Unrelated test provider runtime must not be used");
      },
    },
  });
  await runWithAiTransportHost(unrelatedHost, complete);
  await waitForDiagnosticEventsDrained();
  expect(stringify.mock.calls.filter(([value]) => value === messages)).toHaveLength(0);
});

it.each(["success", "reasoning-only", "returned-error", "throw"] as const)(
  "records one %s request lifecycle without duplicate usage",
  async (outcome) => {
    const events: DiagnosticEventPayload[] = [];
    stop = onTrustedInternalDiagnosticEvent((event) => events.push(event));
    const error = new Error("provider unavailable");
    if (outcome === "throw") {
      completeSimple.mockRejectedValue(error);
    } else if (outcome === "reasoning-only") {
      completeSimple.mockResolvedValue({
        ...assistant,
        content: [{ type: "thinking", thinking: "analysis" }],
      });
    } else {
      completeSimple.mockResolvedValue(
        outcome === "success"
          ? assistant
          : { ...assistant, stopReason: "error", errorMessage: error.message },
      );
    }
    const pending = runWithAiTransportHost(createAiTransportHost(), () =>
      runHostPreparedIsolatedCompletion({
        agentId: "main",
        agentDir: ".",
        workspaceDir: ".",
        config: {},
        provider: model.provider,
        modelId: model.id,
        authorization: {
          owner: "host",
          model,
          auth: { apiKey: "synthetic", source: "test", mode: "api-key" },
        },
        purpose: "session-activity-summary",
        systemPrompt: "Summarize",
        prompt: "Synthetic conversation",
        timeoutMs: 20_000,
      }),
    );
    if (outcome === "throw") {
      await expect(pending).rejects.toBe(error);
    } else {
      await expect(pending).resolves.toMatchObject({ assistant: { role: "assistant" } });
    }
    await waitForDiagnosticEventsDrained();
    const calls = events.filter(
      (event) =>
        event.type === "model.call.started" ||
        event.type === "model.call.completed" ||
        event.type === "model.call.error",
    );
    if (outcome === "success" || outcome === "reasoning-only") {
      expect(calls[1]).toHaveProperty("timeToFirstTokenUpperBoundMs", expect.any(Number));
      expect(calls[1]).not.toHaveProperty("generationDurationMs");
      expect(calls[1]).not.toHaveProperty("timeToFirstTokenMs");
    }
    expect(calls.map((event) => event.type)).toEqual([
      "model.call.started",
      outcome === "success" || outcome === "reasoning-only"
        ? "model.call.completed"
        : "model.call.error",
    ]);
    expect(calls).toMatchObject([
      { provider: "test", model: "test-model", observationUnit: "request" },
      {
        callId: calls[0]?.callId,
        durationMs: expect.any(Number),
        purpose: "session-activity-summary",
      },
    ]);
    expect(events.filter((event) => event.type === "model.usage")).toEqual([]);
    expect(activityByRunId.size).toBe(0);
  },
);
