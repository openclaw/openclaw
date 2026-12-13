import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../../infra/agent-events.js";
import {
  emitInternalDiagnosticEvent,
  emitTrustedDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
  onTrustedInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
  type DiagnosticEventPrivateData,
} from "../../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContextFromActiveScope,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import {
  readSessionTurnHealth,
  startSessionTurnHealth,
  stopSessionTurnHealth,
} from "../../logging/session-turn-health.js";
import { runClaudeCliAgentTurnWithDiagnostics } from "./run-diagnostics.js";
import { runWithCliTurn } from "./turn-admission.js";

const parentTrace: DiagnosticTraceContext = {
  traceId: "11111111111111111111111111111111",
  spanId: "2222222222222222",
  traceFlags: "01",
};
const modelEventTypes = [
  "harness.run.started",
  "run.started",
  "model.call.started",
  "model.call.completed",
  "run.completed",
  "harness.run.completed",
];
const success = (text = "ok", durationMs = 0) => ({
  payloads: [{ text }],
  meta: { durationMs, finalAssistantVisibleText: text },
});
function captureContent(enabled = true) {
  setRuntimeConfigSnapshot({ diagnostics: { otel: { enabled: true, captureContent: enabled } } });
}

function captureLifecycle(runId: string) {
  type Captured<T extends DiagnosticEventPayload = DiagnosticEventPayload> = {
    event: T;
    privateData: DiagnosticEventPrivateData;
  };
  const events: Captured[] = [];
  // afterEach clears listeners; keep this one subscribed through post-turn probes.
  onTrustedInternalDiagnosticEvent((event, _metadata, privateData) => {
    if ("runId" in event && event.runId === runId) {
      events.push({ event, privateData });
    }
  });
  const record = <T extends DiagnosticEventPayload["type"]>(type: T) =>
    events.find(
      (entry): entry is Captured<Extract<DiagnosticEventPayload, { type: T }>> =>
        entry.event.type === type,
    );
  return {
    events,
    record,
    types: () => events.map(({ event }) => event.type),
    eventOf: <T extends DiagnosticEventPayload["type"]>(type: T) =>
      expectDefined(record(type), type).event,
    async run(
      callback: Parameters<typeof runClaudeCliAgentTurnWithDiagnostics>[1],
      overrides: Partial<Parameters<typeof runClaudeCliAgentTurnWithDiagnostics>[0]> = {},
    ) {
      try {
        return await runClaudeCliAgentTurnWithDiagnostics(
          {
            runId,
            sessionId: "session-test",
            modelProvider: "anthropic",
            model: "claude-opus-4-7",
            ...overrides,
          },
          callback,
        );
      } finally {
        await waitForDiagnosticEventsDrained();
      }
    },
  };
}

function emitModelCall(runId: string, sessionId: string, agentId?: string) {
  const base = {
    runId,
    sessionId,
    callId: `${runId}-call`,
    ...(agentId ? { agentId } : {}),
    provider: "anthropic",
    model: "claude-opus-4-7",
    api: "claude-code",
    transport: "stdio-live",
    observationUnit: "turn" as const,
    trace: freezeDiagnosticTraceContext(createDiagnosticTraceContextFromActiveScope()),
  };
  emitTrustedDiagnosticEventWithPrivateData({ type: "model.call.started", ...base }, undefined);
  emitTrustedDiagnosticEventWithPrivateData(
    { type: "model.call.completed", ...base, durationMs: 5 },
    undefined,
  );
}

describe("Claude CLI run diagnostics", () => {
  afterEach(() => {
    resetAgentEventsForTest();
    resetDiagnosticEventsForTest();
    clearRuntimeConfigSnapshot();
  });

  it("attributes isolated run and harness events to their utility purpose", async () => {
    const diagnostics = captureLifecycle("utility-run");
    await diagnostics.run(async () => ({ payloads: [{ text: "done" }], meta: { durationMs: 1 } }), {
      sessionId: "utility-session",
      isolatedCompletionPurpose: "session-activity-summary",
      modelProvider: undefined,
      model: undefined,
    });
    expect(diagnostics.types()).toEqual([
      "harness.run.started",
      "run.started",
      "run.completed",
      "harness.run.completed",
    ]);
    for (const { event } of diagnostics.events) {
      expect(event).toMatchObject({ trigger: "session-activity-summary" });
    }
  });

  describe.each(["gemini-cli", "claude-cli"])("%s turn health", (provider) => {
    beforeEach(startSessionTurnHealth);
    afterEach(stopSessionTurnHealth);
    const run = (
      runId: string,
      execute: Parameters<typeof runWithCliTurn>[1],
      abortSignal?: AbortSignal,
      source?: Partial<Parameters<typeof runWithCliTurn>[0]>,
    ) =>
      runWithCliTurn(
        {
          sessionId: "",
          sessionFile: "/synthetic/cli-health.jsonl",
          workspaceDir: "/synthetic",
          prompt: "test",
          timeoutMs: 1_000,
          provider,
          runId,
          abortSignal,
          trigger: "user",
          messageChannel: "webchat",
          ...source,
        },
        execute,
      );
    const processed = (runId: string, durationMs: number) =>
      emitInternalDiagnosticEvent({
        type: "message.processed",
        answerDelivered: true,
        channel: "webchat",
        runId,
        outcome: "completed",
        durationMs,
      });
    it("counts an untagged manual CLI reply, but not untagged utility or background work", async () => {
      const untagged = {
        trigger: undefined,
        inputProvenance: undefined,
        messageChannel: undefined,
      };
      for (const [id, source] of [
        ["utility", { executionMode: "side-question" }],
        ["compact", { controlOperation: "compact" }],
        ["background", { lane: "background" }],
        ["peer", { inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" } }],
      ] as const) {
        await run(id, async () => success("not a manual reply", 120_000), undefined, {
          ...untagged,
          ...source,
        });
      }
      await run(
        "manual",
        async (params) => {
          expect(params.trigger).toBeUndefined();
          return success("operator reply", 42);
        },
        undefined,
        untagged,
      );
      await waitForDiagnosticEventsDrained();
      expect(readSessionTurnHealth().replyLatency).toEqual({ p95Ms: 42, sampleCount: 1 });
    });

    it("excludes sessions_send on a chat session but counts a channel-less operator command", async () => {
      await run("peer", async () => success("agent answer", 180_000), undefined, {
        sessionKey: "agent:main:telegram:direct:42",
        trigger: "user",
        messageChannel: "telegram",
        currentInboundEventKind: "user_request",
        inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
      });
      processed("peer", 180_001);
      await run("operator", async () => success("manual answer", 42), undefined, {
        trigger: "user",
        messageChannel: undefined,
      });
      await waitForDiagnosticEventsDrained();
      expect(readSessionTurnHealth().replyLatency).toEqual({ p95Ms: 42, sampleCount: 1 });
    });

    it("keeps background summaries out of chat latency without hiding failures", async () => {
      const background = { trigger: "cron", jobId: "weekly", messageChannel: "telegram" } as const;
      await run("weekly", async () => success("weekly report", 180_000), undefined, background);
      processed("weekly", 180_001);
      await run(
        "failure",
        async () => ({ meta: { durationMs: 5, stopReason: "timeout" } }),
        undefined,
        background,
      );
      await run("chat", async () => success("reply", 35));
      await waitForDiagnosticEventsDrained();
      expect(readSessionTurnHealth()).toEqual({
        turnErrors: 1,
        replyLatency: { p95Ms: 35, sampleCount: 1 },
      });
    });
    it("keeps a visible reply separate from a yield and a user cancellation", async () => {
      await run("visible", async () => success("done", 42));
      expect(readSessionTurnHealth().replyLatency).toEqual({ p95Ms: 42, sampleCount: 1 });
      processed("visible", 75);
      const lifecycle = captureLifecycle("yielded");
      await run("yielded", async () => ({
        meta: {
          durationMs: 120_000,
          yielded: true,
          livenessState: "paused",
          stopReason: "end_turn",
        },
      }));
      await waitForDiagnosticEventsDrained();
      if (provider === "claude-cli") {
        expect(lifecycle.eventOf("run.completed").outcome).toBe("completed");
      }
      processed("yielded", 120_000);
      await run("cancelled", async () => ({
        meta: { durationMs: 10, aborted: true, stopReason: "aborted" },
      }));
      processed("cancelled", 1000);
      expect(readSessionTurnHealth()).toEqual({
        turnErrors: 0,
        replyLatency: { p95Ms: 75, sampleCount: 1 },
      });
    });
    it.each(["provider phase", "stop reason", "signal"] as const)(
      "counts a returned timeout indicated by %s",
      async (kind) => {
        const controller = new AbortController();
        const runId = "timeout-" + kind;
        await run(
          runId,
          async () => {
            if (kind === "signal") {
              controller.abort(new DOMException("deadline", "TimeoutError"));
            }
            return {
              meta: {
                durationMs: 20,
                aborted: true,
                ...(kind === "provider phase" ? { timeoutPhase: "provider" as const } : {}),
                stopReason: kind === "stop reason" ? "timeout" : "aborted",
              },
            };
          },
          controller.signal,
        );
        processed(runId, 90);
        expect(readSessionTurnHealth()).toEqual({
          turnErrors: 1,
          replyLatency: { p95Ms: null, sampleCount: 0 },
        });
      },
    );
    it("counts a thrown failure but discards provisional latency on a thrown abort", async () => {
      const failure = new Error("backend failed");
      await expect(
        run("thrown-error", async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      const controller = new AbortController();
      const abort = new DOMException("stopped", "AbortError");
      await expect(
        run(
          "thrown-abort",
          async () => {
            emitTrustedDiagnosticEvent({
              type: "run.completed",
              runId: "thrown-abort",
              outcome: "completed",
              durationMs: 42,
            });
            controller.abort(abort);
            throw abort;
          },
          controller.signal,
        ),
      ).rejects.toBe(abort);
      processed("thrown-abort", 90);
      expect(readSessionTurnHealth()).toEqual({
        turnErrors: 1,
        replyLatency: { p95Ms: null, sampleCount: 0 },
      });
    });
    it.each(["aborted", "blocked"] as const)(
      "retains a same-run harness error through a %s retry until a successful reply",
      async (kind) => {
        const runId = "retry-" + kind;
        emitTrustedDiagnosticEvent({
          type: "harness.run.error",
          runId,
          harnessId: provider,
          phase: "send",
          errorCategory: "other",
          durationMs: 2,
        });
        if (kind === "aborted") {
          await waitForDiagnosticEventsDrained();
          expect(readSessionTurnHealth().turnErrors).toBe(1);
        }
        await run(runId, async () => ({
          meta: {
            durationMs: 10,
            ...(kind === "blocked" ? { livenessState: "blocked" as const } : { aborted: true }),
          },
        }));
        await waitForDiagnosticEventsDrained();
        processed(runId, 99);
        expect(readSessionTurnHealth()).toEqual({
          turnErrors: 1,
          replyLatency: { p95Ms: null, sampleCount: 0 },
        });
        await run(runId, async () => success("recovered", 35));
        expect(readSessionTurnHealth()).toEqual({
          turnErrors: 0,
          replyLatency: { p95Ms: 35, sampleCount: 1 },
        });
      },
    );
  });

  it("nests model calls beneath synthetic run and harness spans", async () => {
    const runId = "run-claude-hierarchy";
    const diagnostics = captureLifecycle(runId);
    let callbackTrace: DiagnosticTraceContext | undefined;
    const result = await runWithDiagnosticTraceContext(parentTrace, () =>
      diagnostics.run(
        async () => {
          callbackTrace = getActiveDiagnosticTraceContext();
          emitModelCall(runId, "session-1");
          return success("ok", 5);
        },
        {
          agentId: "test-claude-agent",
          sessionId: "session-1",
          sessionKey: "agent:test-claude-agent:main",
          trigger: "user",
          messageChannel: "webchat",
        },
      ),
    );

    expect(diagnostics.types().toSorted()).toEqual(modelEventTypes.toSorted());
    const harnessStarted = diagnostics.eventOf("harness.run.started");
    const runStarted = diagnostics.eventOf("run.started");
    expect(harnessStarted).toMatchObject({
      harnessId: "claude-cli",
      agentId: "test-claude-agent",
      provider: "anthropic",
      trace: { traceId: parentTrace.traceId, parentSpanId: parentTrace.spanId },
    });
    expect(runStarted).toMatchObject({
      agentId: "test-claude-agent",
      trace: { parentSpanId: harnessStarted.trace?.spanId },
    });
    expect(diagnostics.eventOf("model.call.started")).toMatchObject({
      observationUnit: "turn",
      trace: { parentSpanId: runStarted.trace?.spanId },
    });
    expect(callbackTrace).toEqual(runStarted.trace);
    expect(result.diagnosticTrace).toEqual(harnessStarted.trace);
    expect(diagnostics.eventOf("run.completed").outcome).toBe("completed");
    expect(diagnostics.eventOf("harness.run.completed").outcome).toBe("completed");
  });

  it("attributes post-preparation run and harness events to the resolved execution owner", async () => {
    const runId = "run-claude-execution-owner";
    const diagnostics = captureLifecycle(runId);
    await diagnostics.run(
      async (lifecycle) => {
        lifecycle.setExecutionContext({
          agentId: "main",
          config: { diagnostics: { otel: { enabled: true, captureContent: true } } },
        });
        runWithDiagnosticTraceContext(undefined, () =>
          emitAgentEvent({
            runId,
            stream: "item",
            data: {
              kind: "preamble",
              itemId: "cli-1",
              phase: "end",
              progressText: "Checking files.",
            },
          }),
        );
        emitModelCall(runId, "session-owner", "main");
        return success("ok", 5);
      },
      {
        agentId: "worker",
        sessionId: "session-owner",
        sessionKey: "agent:main:main",
        trigger: "user",
        messageChannel: "webchat",
      },
    );
    expect(diagnostics.types()).toEqual(expect.arrayContaining(modelEventTypes));
    const { eventOf } = diagnostics;
    // Start events retain the requester; preparation owns subsequent attribution.
    expect([
      eventOf("harness.run.started").agentId,
      eventOf("run.started").agentId,
      eventOf("run.completed").agentId,
      eventOf("harness.run.completed").agentId,
      eventOf("model.call.started").agentId,
    ]).toEqual(["worker", "worker", "main", "main", "main"]);
    const commentary = diagnostics.record("agent.commentary");
    expect(commentary?.event).toMatchObject({
      agentId: "main",
      harnessId: "claude-cli",
      trace: eventOf("harness.run.started").trace,
      contentCaptured: true,
    });
    expect(commentary?.privateData.modelContent?.outputMessages).toEqual([
      { role: "assistant", content: [{ type: "text", text: "Checking files." }] },
    ]);
  });

  it("emits one terminal run and harness event when the Claude turn fails", async () => {
    captureContent();
    const runId = "run-claude-hierarchy-error";
    const diagnostics = captureLifecycle(runId);
    const commentary = (progressText: string) =>
      emitAgentEvent({
        runId,
        stream: "item",
        data: { kind: "preamble", phase: "end", progressText },
      });
    await expect(
      diagnostics.run(
        async (lifecycle) => {
          lifecycle.setExecutionContext({ agentId: "main", config: {} });
          lifecycle.publishCapturedContent({ userPrompt: "prepare the release" });
          commentary("Before error.");
          lifecycle.setPhase("cleanup");
          throw new Error("managed session cleanup failed");
        },
        { sessionId: "session-2" },
      ),
    ).rejects.toThrow("managed session cleanup failed");
    commentary("After error.");
    await waitForDiagnosticEventsDrained();
    expect(diagnostics.types().toSorted()).toEqual([
      "agent.commentary",
      "harness.run.error",
      "harness.run.started",
      "run.completed",
      "run.started",
    ]);
    expect(diagnostics.eventOf("run.completed").outcome).toBe("error");
    expect(diagnostics.eventOf("harness.run.error").phase).toBe("cleanup");
    expect(
      diagnostics.events
        .filter(({ event }) => event.type === "run.completed" || event.type === "harness.run.error")
        .every(({ privateData }) => privateData.errorMessage === "managed session cleanup failed"),
    ).toBe(true);
    expect(diagnostics.record("run.completed")?.privateData.messageContent).toMatchObject({
      userPrompt: "prepare the release",
    });
    expect(diagnostics.record("harness.run.error")?.privateData.harnessContent).toMatchObject({
      userPrompt: "prepare the release",
    });
  });

  it.each([
    {
      label: "abort",
      error: Object.assign(new Error("operation was aborted"), { code: "ABORT_ERR" }),
      harnessOutcome: "aborted",
    },
    {
      label: "timeout",
      error: new Error("CLI exceeded timeout (30s) and was terminated"),
      harnessOutcome: "timed_out",
    },
  ])("completes the harness once for a thrown $label", async ({ error, harnessOutcome }) => {
    const diagnostics = captureLifecycle(`run-claude-hierarchy-${harnessOutcome}`);
    await expect(
      diagnostics.run(
        async (lifecycle) => {
          lifecycle.setPhase("send");
          throw error;
        },
        { sessionId: "session-termination" },
      ),
    ).rejects.toThrow(error.message);
    expect(diagnostics.types().toSorted()).toEqual([
      "harness.run.completed",
      "harness.run.started",
      "run.completed",
      "run.started",
    ]);
    expect(diagnostics.eventOf("run.completed").outcome).toBe("aborted");
    expect(diagnostics.eventOf("harness.run.completed").outcome).toBe(harnessOutcome);
  });

  it.each([
    {
      label: "raw output before transformed payload text",
      result: {
        payloads: [{ text: "goodbye from cli" }],
        meta: { durationMs: 0, finalAssistantRawText: "hello from cli" },
      },
      expected: { finalResponse: "hello from cli" },
    },
    {
      label: "no CLI error payloads",
      result: {
        payloads: [{ text: "host failure", isError: true }],
        meta: {
          durationMs: 0,
          error: { kind: "incomplete_turn" as const, message: "host failure" },
        },
      },
      expected: undefined,
    },
  ])("captures $label", async ({ result, expected }) => {
    captureContent();
    const diagnostics = captureLifecycle("run-claude-result-content");
    await diagnostics.run(async (lifecycle) => {
      lifecycle.publishResultContent(result);
      return { payloads: [], meta: { durationMs: 0 } };
    });
    expect(diagnostics.record("run.completed")?.privateData.messageContent).toEqual(expected);
  });

  it.each([true, false])("merges turn content only with captureContent=%s", async (enabled) => {
    captureContent(enabled);
    const diagnostics = captureLifecycle(`run-claude-content-${enabled}`);
    const content = { userPrompt: "prepare the release", finalResponse: "release prepared" };
    await diagnostics.run(
      async (lifecycle) => {
        lifecycle.publishCapturedContent({ userPrompt: content.userPrompt });
        lifecycle.publishCapturedContent({ finalResponse: content.finalResponse });
        return { payloads: [{ text: content.finalResponse }], meta: { durationMs: 0 } };
      },
      { trigger: "user", messageChannel: "webchat" },
    );
    const expected = enabled ? expect.objectContaining(content) : undefined;
    expect(diagnostics.record("run.completed")?.privateData.messageContent).toEqual(expected);
    expect(diagnostics.record("harness.run.completed")?.privateData.harnessContent).toEqual(
      expected,
    );
  });
});
