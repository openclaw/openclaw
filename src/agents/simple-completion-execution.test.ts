import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { reasoningTagTextPolicy } from "@openclaw/ai/internal/openai";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findSourceImportBackedges } from "../../test/helpers/source-import-closure.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { onAgentEvent } from "../infra/agent-events.js";
import { hasInternalDiagnosticEventListeners } from "../infra/diagnostic-event-listener-presence.js";
import {
  areDiagnosticsEnabledForProcess,
  onInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { flushDiagnosticsTimeline } from "../infra/diagnostics-timeline.js";
import { bindModelCompletionOwner, bindModelLlmRuntime } from "../llm/model-runtime-binding.js";
import {
  getModelTransportContext,
  withModelTransportContext,
} from "../llm/model-transport-context.js";
import type { Model, SimpleStreamOptions } from "../llm/types.js";
import {
  activityByRef,
  activityByRunId,
  clearDiagnosticSessionActivity,
} from "../logging/diagnostic-run-activity-state.js";
import {
  closeDiagnosticEmbeddedRunOwner,
  createDiagnosticEmbeddedRunOwner,
  getDiagnosticSessionActivitySnapshot,
  markDiagnosticEmbeddedRunStarted,
  resetDiagnosticRunActivityForTest,
  startDiagnosticRunActivityTracking,
} from "../logging/diagnostic-run-activity.js";
import {
  diagnosticSessionStates,
  readModelReasoningWarning,
  resetDiagnosticSessionStateForTest,
} from "../logging/diagnostic-session-state.js";
import { attachProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import { withEnvAsync } from "../test-utils/env.js";
import { log } from "./embedded-agent-runner/logger.js";
import { completionContext, completionModel } from "./simple-completion.test-support.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  prepareModel: vi.fn((params: { model: unknown }) => params.model),
}));

vi.mock("../llm/stream.js", () => ({ completeSimple: mocks.complete }));
// mock-isolation: Provider bootstrap is outside the synthetic execution boundary.
vi.mock("./ai-transport-runtime-host.js", () => ({ configureAiTransportRuntimeHost: () => {} }));
vi.mock("@openclaw/ai/transports", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/ai/transports")>()),
  prepareModelForSimpleCompletion: mocks.prepareModel,
}));

import {
  completeWithHostAttributedSimpleCompletionModel,
  completeWithPreparedSimpleCompletionModel,
} from "./simple-completion-execution.js";

type CompletionParams = Parameters<typeof completeWithPreparedSimpleCompletionModel>[0];
type Options = NonNullable<CompletionParams["options"]>;
type ReasoningCase = [Options["reasoning"], string | undefined, Partial<Model>?, string?];
const context = completionContext("pong");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const auth = { apiKey: "test-key", source: "test", mode: "api-key" } as const;
const baseModel = completionModel({
  provider: "openai",
  id: "gpt-5.4",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  reasoning: true,
});
const opencode = { provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" };
const custom = { provider: "custom", id: "synthetic-model" };
const sonnet: Partial<Model> = {
  provider: "anthropic",
  id: "production-sonnet",
  api: "anthropic-messages",
  params: { canonicalModelId: "claude-sonnet-5" },
};

function complete(
  params: Omit<CompletionParams, "context" | "auth"> & { auth?: CompletionParams["auth"] },
) {
  return completeWithPreparedSimpleCompletionModel({ context, auth, ...params });
}

const completionOptions = () => mocks.complete.mock.calls.map((call) => call[2]);
function expectCompletion(model: Model, options: unknown) {
  expect(mocks.complete.mock.calls.map((call) => call.slice(0, 3))).toEqual([
    [model, context, options],
  ]);
}

beforeEach(() => {
  mocks.complete.mockReset().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  mocks.prepareModel.mockReset().mockImplementation((params) => params.model);
});

it.each(["success", "returned-error", "thrown"])(
  "records a timeline-only %s completion without diagnostic listeners",
  async (outcome) => {
    const file = path.join(tempDirs.make("simple-completion-timeline-"), "timeline.jsonl");
    expect(hasInternalDiagnosticEventListeners()).toBe(false);
    const message = makeAssistantMessageFixture({
      stopReason: outcome === "success" ? "stop" : "error",
      errorMessage: outcome === "success" ? undefined : "fixture error",
    });
    message.usage.usageReport = { state: "available" };
    const outerWait = vi.fn();
    const outerContext = {
      sessionKey: "foreground-session",
      runId: "foreground-run",
      requestId: "foreground-call",
      priority: "background" as const,
      onRateLimitWait: outerWait,
    };
    const runStatusEvents: Array<{
      runId: string;
      sessionKey: string | undefined;
      data: Record<string, unknown>;
    }> = [];
    const stopAgentEvents = onAgentEvent((event) => {
      if (event.stream === "run_status") {
        runStatusEvents.push({
          runId: event.runId,
          sessionKey: event.sessionKey,
          data: event.data,
        });
      }
    });
    let observed: ReturnType<typeof getModelTransportContext>;
    mocks.complete.mockImplementationOnce(async () => {
      observed = getModelTransportContext();
      expect(observed).toMatchObject({
        runId: expect.any(String),
        requestId: expect.any(String),
        priority: "background",
      });
      expect(observed?.runId).not.toBe(outerContext.runId);
      expect(observed?.requestId).not.toBe(outerContext.requestId);
      expect(observed?.sessionKey).toBeUndefined();
      expect(observed?.onRateLimitWait).toEqual(expect.any(Function));
      expect(observed?.onRateLimitWait).not.toBe(outerWait);
      await Promise.resolve();
      expect(getModelTransportContext()).toBe(observed);
      observed?.onRateLimitWait?.(Date.now() + 5_000)?.();
      if (outcome === "thrown") {
        throw new Error("before usage");
      }
      return message;
    });
    try {
      await withEnvAsync(
        {
          OPENCLAW_DIAGNOSTICS: "timeline",
          OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: file,
        },
        async () => {
          await withModelTransportContext(outerContext, async () => {
            const result = complete({ model: baseModel });
            if (outcome === "thrown") {
              await expect(result).rejects.toThrow("before usage");
            } else {
              await expect(result).resolves.toBe(message);
            }
            expect(getModelTransportContext()).toBe(outerContext);
          });
          expect(outerWait).not.toHaveBeenCalled();
          flushDiagnosticsTimeline();
        },
      );
      expect(runStatusEvents).toEqual([
        {
          runId: observed?.runId,
          sessionKey: undefined,
          data: expect.objectContaining({ phase: "retrying", reason: "rate_limit" }),
        },
        {
          runId: observed?.runId,
          sessionKey: undefined,
          data: { phase: "starting_model" },
        },
      ]);
      expect(outerWait).not.toHaveBeenCalled();
    } finally {
      stopAgentEvents();
    }
    const events = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => event.name === "provider.request.started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "provider.request")).toEqual([
      expect.objectContaining({
        runId: observed?.runId,
        spanId: observed?.requestId,
        ok: outcome === "success",
        attributes: expect.objectContaining({
          observationUnit: "logical-call",
          usageState: outcome === "thrown" ? "unreported" : "available",
          ...(outcome === "thrown" ? {} : { input: 0, output: 0 }),
        }),
      }),
    ]);
  },
);

it.each(["interactive", "background"] as const)(
  "isolates concurrent completions while preserving %s admission priority",
  async (priority) => {
    const file = path.join(tempDirs.make("simple-completion-context-"), "timeline.jsonl");
    const contexts: ReturnType<typeof getModelTransportContext>[] = [];
    mocks.complete.mockImplementation(async () => {
      const current = getModelTransportContext();
      contexts.push(current);
      await Promise.resolve();
      expect(getModelTransportContext()).toBe(current);
      return makeAssistantMessageFixture();
    });
    await withEnvAsync(
      { OPENCLAW_DIAGNOSTICS: "timeline", OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: file },
      () =>
        withModelTransportContext({ requestId: "outer", priority }, async () => {
          await Promise.all([complete({ model: baseModel }), complete({ model: baseModel })]);
          expect(getModelTransportContext()).toEqual({ requestId: "outer", priority });
          flushDiagnosticsTimeline();
        }),
    );
    expect(contexts).toHaveLength(2);
    expect(new Set(contexts.map((current) => current?.requestId)).size).toBe(2);
    for (const current of contexts) {
      expect(current).toMatchObject({
        requestId: expect.any(String),
        runId: current?.requestId,
        priority,
      });
      expect(current?.requestId).not.toBe("outer");
    }
  },
);

it("preserves the caller's transport context when diagnostics are disabled", async () => {
  const outerContext = {
    requestId: "outer",
    priority: "interactive" as const,
    onRateLimitWait: vi.fn(),
  };
  mocks.complete.mockImplementationOnce(async () => {
    await Promise.resolve();
    expect(getModelTransportContext()).toBe(outerContext);
    return makeAssistantMessageFixture();
  });
  await withEnvAsync(
    { OPENCLAW_DIAGNOSTICS: undefined, OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: undefined },
    () => withModelTransportContext(outerContext, () => complete({ model: baseModel })),
  );
  expect(completionOptions()[0]).not.toHaveProperty("requestId");
});

it.each([false, true])(
  "keeps SDK completion attribution host-owned with timeline enabled=%s",
  async (timeline) => {
    const sdk = await import("../plugin-sdk/simple-completion-runtime.js");
    expect(Object.keys(sdk).toSorted()).toEqual([
      "completeWithPreparedSimpleCompletionModel",
      "extractAssistantText",
      "prepareSimpleCompletionModelForAgent",
      "runHostPreparedIsolatedCompletion",
    ]);
    const file = path.join(tempDirs.make("simple-completion-sdk-context-"), "timeline.jsonl");
    const outer = Object.freeze({
      requestId: "outer-call",
      priority: "interactive" as const,
      maxRetryDelayMs: 1_000,
      timeoutMs: 2_500,
      headersTimeoutMs: 2_000,
    });
    const transportContext = {
      sessionKey: "sdk-session",
      runId: "sdk-run",
      requestId: "sdk-call",
      priority: "background" as const,
    };
    const params = { model: baseModel, context, auth, transportContext };
    const started = vi.fn();
    const stop = timeline
      ? onInternalDiagnosticEvent(started, { include: ["model.call.started"] })
      : undefined;
    let observed: ReturnType<typeof getModelTransportContext>;
    mocks.complete.mockImplementationOnce(async () => {
      observed = getModelTransportContext();
      if (timeline) {
        expect(observed).toMatchObject({
          runId: expect.any(String),
          requestId: observed?.runId,
          priority: outer.priority,
        });
        expect(observed?.headersTimeoutMs).toBeUndefined();
        expect(observed?.timeoutMs).toBeUndefined();
        expect(observed?.maxRetryDelayMs).toBeUndefined();
        expect(observed?.sessionKey).toBeUndefined();
        expect(observed?.runId).not.toBe(transportContext.runId);
        expect(observed?.requestId).not.toBe(transportContext.requestId);
      } else {
        expect(observed).toBe(outer);
      }
      return makeAssistantMessageFixture();
    });
    try {
      await withEnvAsync(
        {
          OPENCLAW_DIAGNOSTICS: timeline ? "timeline" : undefined,
          OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: timeline ? file : undefined,
        },
        () =>
          withModelTransportContext(outer, async () => {
            await sdk.completeWithPreparedSimpleCompletionModel(params);
            expect(getModelTransportContext()).toBe(outer);
          }),
      );
      await waitForDiagnosticEventsDrained();
    } finally {
      stop?.();
      flushDiagnosticsTimeline();
    }
    if (timeline) {
      expect(started).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "model.call.started",
          runId: observed?.runId,
          callId: observed?.requestId,
        }),
        expect.anything(),
      );
      expect(started.mock.calls[0]?.[0]?.sessionKey).toBeUndefined();
      const contents = readFileSync(file, "utf8");
      const events = contents
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events.filter((event) => event.type === "provider.request")).toEqual([
        expect.objectContaining({ runId: observed?.runId, spanId: observed?.requestId }),
      ]);
      for (const identity of [
        transportContext.sessionKey,
        transportContext.runId,
        transportContext.requestId,
      ]) {
        expect(contents).not.toContain(identity);
      }
    } else {
      expect(existsSync(file)).toBe(false);
    }
  },
);

it.each([false, true])(
  "isolates concurrent explicit transport identities with timeline enabled=%s",
  async (timeline) => {
    const file = path.join(tempDirs.make("simple-completion-explicit-context-"), "timeline.jsonl");
    const outerWait = vi.fn();
    const outer = Object.freeze({
      sessionKey: "foreground-session",
      runId: "foreground-run",
      requestId: "foreground-call",
      priority: "interactive" as const,
      maxRetryDelayMs: 1_000,
      timeoutMs: 2_500,
      headersTimeoutMs: 2_000,
      onRateLimitWait: outerWait,
    });
    const identities = [
      { sessionKey: "completion-a", runId: "run-a", requestId: "call-a", priority: "background" },
      { sessionKey: "completion-b", runId: "run-b", requestId: "call-b", priority: "background" },
    ] as const;
    const started = vi.fn();
    const stop = timeline
      ? onInternalDiagnosticEvent(started, { include: ["model.call.started"] })
      : undefined;
    const runStatus = vi.fn();
    const stopAgentEvents = onAgentEvent((event) => {
      if (event.stream === "run_status") {
        runStatus(event);
      }
    });
    for (const identity of identities) {
      mocks.complete.mockImplementationOnce(
        async (_model, _context, options?: SimpleStreamOptions) => {
          const transport = getModelTransportContext();
          expect(transport).toMatchObject(identity);
          if (timeline) {
            expect(transport?.maxRetryDelayMs).toBeUndefined();
            expect(transport?.timeoutMs).toBeUndefined();
            expect(transport?.headersTimeoutMs).toBeUndefined();
          } else {
            expect(transport).toMatchObject({
              maxRetryDelayMs: 1_000,
              timeoutMs: 2_500,
              headersTimeoutMs: 2_000,
            });
          }
          await Promise.resolve();
          expect(getModelTransportContext()).toBe(transport);
          transport?.onRateLimitWait?.(Date.now())?.();
          options?.onProviderWait?.("response");
          options?.onProviderWait?.(null);
          expect(transport?.onRateLimitWait).toBeUndefined();
          expect(options?.onProviderWait).toBeUndefined();
          return makeAssistantMessageFixture({ stopReason: "stop" });
        },
      );
    }
    try {
      await withEnvAsync(
        {
          OPENCLAW_DIAGNOSTICS: timeline ? "timeline" : undefined,
          OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: timeline ? file : undefined,
        },
        () =>
          withModelTransportContext(outer, async () => {
            await Promise.all(
              identities.map((transportContext) =>
                completeWithHostAttributedSimpleCompletionModel(
                  { model: baseModel, context, auth },
                  transportContext,
                ),
              ),
            );
            expect(getModelTransportContext()).toBe(outer);
          }),
      );
      await waitForDiagnosticEventsDrained();
    } finally {
      stop?.();
      stopAgentEvents();
      flushDiagnosticsTimeline();
    }
    expect(outerWait).not.toHaveBeenCalled();
    expect(runStatus).not.toHaveBeenCalled();
    if (timeline) {
      const events = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const requests = events.filter((event) => event.type === "provider.request");
      expect(requests).toHaveLength(2);
      for (const { sessionKey, runId, requestId } of identities) {
        expect(requests).toContainEqual(expect.objectContaining({ runId, spanId: requestId }));
        expect(started).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "model.call.started",
            sessionKey,
            runId,
            callId: requestId,
          }),
          expect.anything(),
        );
      }
    }
  },
);

it.each([false, true])(
  "preserves auxiliary telemetry without changing session activity (foreground owner: %s)",
  async (owned) => {
    const sessionKey = "agent:main:completion";
    const foreground = { sessionKey, sessionId: "foreground-session", runId: "foreground-run" };
    const owner = owned ? createDiagnosticEmbeddedRunOwner(foreground) : undefined;
    const events: DiagnosticEventPayload[] = [];
    const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
    resetDiagnosticRunActivityForTest();
    setDiagnosticsEnabledForProcess(true);
    startDiagnosticRunActivityTracking();
    const stop = onInternalDiagnosticEvent((event) => events.push(event), {
      include: [
        "model.call.started",
        "model.call.completed",
        "model.call.error",
        "run.progress",
        "run.completed",
      ],
    });
    const assistant = makeAssistantMessageFixture({ stopReason: "stop" });
    const error = new Error("auxiliary completion failed");
    function expectUnchangedActivity() {
      const snapshot = getDiagnosticSessionActivitySnapshot({ sessionKey });
      if (owner) {
        expect([...activityByRunId.keys()]).toEqual([foreground.runId]);
        expect(snapshot).toMatchObject({
          activeWorkKind: "embedded_run",
          lastProgressReason: "embedded_run:started",
        });
      } else {
        expect(activityByRef.size).toBe(0);
        expect(activityByRunId.size).toBe(0);
        expect(snapshot).toEqual({});
      }
    }
    try {
      if (owner) {
        markDiagnosticEmbeddedRunStarted({ ...foreground, owner });
      }
      for (const fails of [false, true]) {
        const runId = fails ? "auxiliary-error" : "auxiliary-success";
        const requestId = `call-${runId}`;
        const identity = { sessionKey, runId, callId: requestId };
        mocks.complete.mockImplementationOnce(async () => {
          await waitForDiagnosticEventsDrained();
          expect(events).toMatchObject([{ type: "model.call.started", ...identity }]);
          expectUnchangedActivity();
          if (fails) {
            throw error;
          }
          return assistant;
        });
        events.length = 0;
        const pending = completeWithHostAttributedSimpleCompletionModel(
          { model: baseModel, context, auth },
          { sessionKey, runId, requestId, priority: "background" },
        );
        if (fails) {
          await expect(pending).rejects.toBe(error);
        } else {
          await expect(pending).resolves.toBe(assistant);
        }
        await waitForDiagnosticEventsDrained();
        expect(events).toMatchObject([
          { type: "model.call.started", ...identity },
          { type: fails ? "model.call.error" : "model.call.completed", ...identity },
        ]);
        expectUnchangedActivity();
      }
      if (owner) {
        closeDiagnosticEmbeddedRunOwner(owner);
      }
      clearDiagnosticSessionActivity(owner?.sessionId ?? "fresh-session-id");
      await waitForDiagnosticEventsDrained();
      expect(activityByRef.size).toBe(0);
      expect(activityByRunId.size).toBe(0);
      expect(getDiagnosticSessionActivitySnapshot({ sessionKey })).toEqual({});
    } finally {
      stop();
      resetDiagnosticRunActivityForTest();
      setDiagnosticsEnabledForProcess(diagnosticsEnabled);
    }
  },
);

it("warns about auxiliary suppressed reasoning without recording a session warning", async () => {
  const sessionKey = "agent:main:completion-reasoning";
  const model = { ...baseModel, reasoning: false };
  const message = makeAssistantMessageFixture({
    stopReason: "stop",
    diagnostics: [{ type: "reasoning_suppressed", timestamp: 1 }],
  });
  const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
  resetDiagnosticSessionStateForTest();
  setDiagnosticsEnabledForProcess(true);
  const stop = onInternalDiagnosticEvent(() => {}, { include: ["model.call.completed"] });
  const warning = vi.spyOn(log, "warn").mockImplementation(() => {});
  mocks.complete.mockResolvedValueOnce(message);
  try {
    await expect(
      completeWithHostAttributedSimpleCompletionModel({ model, context, auth }, { sessionKey }),
    ).resolves.toBe(message);
    await waitForDiagnosticEventsDrained();
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        '"openai/gpt-5.4" emitted reasoning while configured reasoning: false',
      ),
    );
    expect(diagnosticSessionStates.size).toBe(0);
    expect(readModelReasoningWarning()).toBeUndefined();
  } finally {
    warning.mockRestore();
    stop();
    resetDiagnosticSessionStateForTest();
    setDiagnosticsEnabledForProcess(diagnosticsEnabled);
  }
});

it("warns about and records suppressed reasoning for public SDK completions without sessionKey", async () => {
  const model = { ...baseModel, reasoning: false };
  const message = makeAssistantMessageFixture({
    stopReason: "stop",
    diagnostics: [{ type: "reasoning_suppressed", timestamp: 1 }],
  });
  const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
  resetDiagnosticSessionStateForTest();
  setDiagnosticsEnabledForProcess(true);
  const stop = onInternalDiagnosticEvent(() => {}, { include: ["model.call.completed"] });
  const warning = vi.spyOn(log, "warn").mockImplementation(() => {});
  mocks.complete.mockResolvedValueOnce(message);
  try {
    await expect(complete({ model })).resolves.toBe(message);
    await waitForDiagnosticEventsDrained();
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        '"openai/gpt-5.4" emitted reasoning while configured reasoning: false',
      ),
    );
    expect(diagnosticSessionStates.size).toBe(1);
    expect(readModelReasoningWarning()).toBe(warning.mock.calls[0]?.[0]);
  } finally {
    warning.mockRestore();
    stop();
    resetDiagnosticSessionStateForTest();
    setDiagnosticsEnabledForProcess(diagnosticsEnabled);
  }
});

it.each([
  "src/agents/host-prepared-isolated-completion.ts",
  "src/plugin-sdk/simple-completion-runtime.ts",
])("%s keeps model preparation and diagnostic observers out of its static imports", (entry) => {
  expect(
    findSourceImportBackedges(entry, [
      "src/agents/simple-completion-runtime.ts",
      "src/agents/embedded-agent-runner/run/attempt.model-diagnostic-lifecycle.ts",
      "src/agents/embedded-agent-runner/run/attempt.model-diagnostic-observation.ts",
    ]),
  ).toEqual([]);
});

it.each<ReasoningCase>([
  ["ultra", "high", custom],
  ["ultra", "off", { ...custom, reasoning: false }],
  ["ultra", undefined, { compat: { supportsReasoningEffort: false } }],
  ["max", "max"],
  ["off", "off"],
  ["ultra", "xhigh"],
  ["adaptive", "medium"],
  [undefined, undefined],
  ["off", "off", sonnet, "openclaw-provider-simple:anthropic:production-sonnet"],
])(
  "preserves transport reasoning %s as %s for %j",
  async (reasoning, expected, patch, preparedApi) => {
    const model: Model = { ...baseModel, ...patch };
    const preparedModel = preparedApi ? { ...model, api: preparedApi } : model;
    mocks.prepareModel.mockReturnValueOnce(preparedModel);
    await complete({ model, options: { reasoning } });
    if (expected === undefined) {
      expect(completionOptions()[0]).not.toHaveProperty("reasoning");
    }
    expectCompletion(preparedModel, {
      ...(expected ? { reasoning: expected } : {}),
      ...(reasoning === "off" ? { onPayload: expect.any(Function) } : {}),
      apiKey: auth.apiKey,
    });
  },
);

it("passes non-secret auth facts to preparation and executes its returned transport", async () => {
  const selectedAuth: CompletionParams["auth"] = {
    apiKey: "test-access-token",
    source: "profile:test",
    profileId: "test:profile",
    mode: "oauth",
    authFlow: "test-subscription",
  };
  const cfg = { plugins: { enabled: false } };
  const preparedModel = { ...baseModel, api: "openclaw-provider-simple:test" };
  mocks.prepareModel.mockReturnValueOnce(preparedModel);
  await complete({ model: baseModel, auth: selectedAuth, cfg });
  expect(mocks.prepareModel.mock.calls[0]?.[0]).toStrictEqual({
    apiRegistry: expect.anything(),
    model: baseModel,
    cfg,
    auth: { mode: selectedAuth.mode, authFlow: selectedAuth.authFlow },
  });
  expectCompletion(preparedModel, { apiKey: selectedAuth.apiKey });
});

it("stops before transport preparation when its owner retires during host initialization", async () => {
  const retired = new Error("Completion owner retired.");
  let current = true;
  const model = bindModelCompletionOwner(baseModel, {
    run: (run) => run(),
    assertCurrent: () => {
      if (!current) {
        throw retired;
      }
    },
  });
  const completion = complete({ model });
  current = false;
  await expect(completion).rejects.toBe(retired);
  expect(mocks.prepareModel).not.toHaveBeenCalled();
  expect(mocks.complete).not.toHaveBeenCalled();
});

it.each(["owner", "auth", "signal"] as const)(
  "retains the dispatch and timeline outcome when %s retires during diagnostic loading",
  async (boundary) => {
    const { completeSimple } =
      await vi.importActual<typeof import("../llm/stream.js")>("../llm/stream.js");
    mocks.complete.mockImplementationOnce(completeSimple);
    const dispatch = vi.fn();
    const observedModel = bindModelLlmRuntime(baseModel, {
      ...defaultLlmRuntime,
      completeSimple: dispatch,
    });
    const reason = new Error("Completion retired.");
    const controller = new AbortController();
    let current = true;
    const assertActive = () => {
      if (!current) {
        throw reason;
      }
    };
    mocks.prepareModel.mockImplementationOnce(({ model }) => {
      queueMicrotask(() => {
        current = false;
        if (boundary === "signal") {
          controller.abort(reason);
        }
      });
      return model;
    });
    const file = path.join(tempDirs.make("simple-completion-retired-"), "timeline.jsonl");
    await withEnvAsync(
      { OPENCLAW_DIAGNOSTICS: "timeline", OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: file },
      async () => {
        await expect(
          complete({
            model: observedModel,
            assertCurrent: boundary === "owner" ? assertActive : undefined,
            auth: attachProviderAuthAuthority(auth, boundary === "auth" ? assertActive : undefined),
            options: { signal: controller.signal },
          }),
        ).rejects.toBe(reason);
        flushDiagnosticsTimeline();
      },
    );
    expect(dispatch).not.toHaveBeenCalled();
    if (boundary === "signal") {
      expect(existsSync(file)).toBe(false);
    } else {
      const events = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events.filter((event) => event.name === "provider.request.started")).toHaveLength(1);
      expect(events.filter((event) => event.type === "provider.request")).toEqual([
        expect.objectContaining({ ok: false }),
      ]);
    }
  },
);

it("gives standalone OpenCode completions distinct routing identities", async () => {
  for (let index = 0; index < 2; index++) {
    await complete({ model: { ...baseModel, ...opencode } });
  }
  const [first, second] = completionOptions();
  const firstId = first?.headers?.["x-opencode-session"];
  const secondId = second?.headers?.["x-opencode-session"];
  expect(firstId).toEqual(expect.stringMatching(/[\s\S]+/));
  expect(secondId).toEqual(expect.any(String));
  expect(secondId).not.toBe(firstId);
  expect(first?.sessionId).toBeUndefined();
});

it.each<{
  name: string;
  options?: CompletionParams["options"];
  expectedHeaders?: Record<string, string>;
}>([
  {
    name: "caller header",
    options: { headers: { "X-OpenCode-Session": "caller-owned", "X-Custom": "keep" } },
    expectedHeaders: { "X-OpenCode-Session": "caller-owned", "X-Custom": "keep" },
  },
  {
    name: "caller session",
    options: { sessionId: "conversation-a", headers: { "X-Custom": "keep" } },
    expectedHeaders: { "x-opencode-session": "conversation-a", "X-Custom": "keep" },
  },
])("preserves routing options for $name", async ({ options, expectedHeaders }) => {
  const original = structuredClone(options);
  await complete({ model: { ...baseModel, ...opencode }, options });
  expect(completionOptions()[0]).toEqual({
    ...options,
    apiKey: auth.apiKey,
    ...(expectedHeaders ? { headers: expectedHeaders } : {}),
  });
  expect(options).toEqual(original);
});

it("carries strict visibility internally without adding a wire option", async () => {
  await complete({ model: baseModel, options: { strictReasoningTags: true } });
  const options = mocks.complete.mock.calls[0]?.[2] as object | undefined;
  expect(reasoningTagTextPolicy.isStrict(options)).toBe(true);
  expect(Object.keys(options ?? {})).toEqual(["apiKey"]);
});
