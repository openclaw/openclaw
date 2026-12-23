import path from "node:path";
import {
  abortAgentHarnessRun,
  resolveActiveEmbeddedRunSessionId,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { openFileBackedSessionManagerForTest } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import {
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
  type DiagnosticEventPrivateData,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  createMockPluginRegistry,
  onTrustedInternalDiagnosticEvent,
  withAdmittedSessionTurnForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { readSessionTranscriptEvents } from "openclaw/plugin-sdk/session-transcript-runtime";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import {
  TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS,
  TURN_FINALIZE_DRAIN_ABORT_GRACE_MS,
} from "./attempt-timeouts.js";
import type { CodexAppServerClient } from "./client.js";
import { itemNotification, turnCompleted } from "./protocol.test-helpers.js";
import * as replyMedia from "./run-attempt-reply-media.js";
import {
  assistantMessage,
  createCodexRuntimePlanFixture,
  createParams,
  createTestParams,
  createStartedThreadHarness,
  fastWait,
  mockCall,
  queueActiveRunMessageForTest,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import { createSteeringRecorder } from "./run-attempt.steering.test-support.js";
import {
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";
import { createCodexTestOAuthProfile } from "./test-support.js";
import { codexTranscriptMirrorRuntime } from "./transcript-mirror.js";

type ReplyBackend = Parameters<
  Parameters<Parameters<typeof withAdmittedSessionTurnForTest>[1]>[0]["attachBackend"]
>[0];

const complete = (harness: ReturnType<typeof createStartedThreadHarness>) =>
  harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
const agentMessage = (id: string, text: string, extra: Record<string, string>) =>
  itemNotification("item/completed", { id, type: "agentMessage", text, ...extra });
const steeringRequests = (harness: ReturnType<typeof createStartedThreadHarness>) =>
  harness.requests.filter(({ method }) => method === "turn/steer");

async function startSteeringAttempt(
  terminalReplyExpectation: ReturnType<typeof createTestParams>["terminalReplyExpectation"],
) {
  const params = { ...createTestParams(), terminalReplyExpectation, timeoutMs: 60_000 };
  const harness = createStartedThreadHarness(async (method, _request, requestOptions) => {
    if (method === "turn/steer") {
      (requestOptions as Parameters<CodexAppServerClient["request"]>[2])?.assertCurrent?.();
      return { turnId: "turn-1" };
    }
    return undefined;
  });
  const observed = await runWithObservedReplyTurn(params);
  await observed.run.waitForTurnAccepted();
  expect(observed.replyBackend()?.terminalReplyExpectation).toBe(terminalReplyExpectation);
  return { params, harness, ...observed };
}

async function expectConsumed(
  harness: ReturnType<typeof createStartedThreadHarness>,
  accepted: ReturnType<typeof vi.fn>,
  consumed: ReturnType<typeof vi.fn>,
  text: string,
  rejectUnrelated = false,
) {
  await vi.waitFor(() => expect(steeringRequests(harness)).toHaveLength(1), fastWait);
  expect(accepted).toHaveBeenCalledExactlyOnceWith(true);
  expect(consumed).not.toHaveBeenCalled();
  const steer = steeringRequests(harness)[0];
  expect(steer?.params).toMatchObject({
    threadId: "thread-1",
    expectedTurnId: "turn-1",
    input: [{ type: "text", text }],
  });
  const clientId = (steer?.params as { clientUserMessageId?: string } | undefined)
    ?.clientUserMessageId;
  if (!clientId) {
    throw new Error("Expected native input correlation identity");
  }
  const receipt = (id: string) =>
    itemNotification("item/completed", {
      id: `receipt-${id}`,
      type: "userMessage",
      clientId: id,
    });
  if (rejectUnrelated) {
    await harness.notify(receipt(`${clientId}:unrelated`));
    expect(consumed).not.toHaveBeenCalled();
  }
  await harness.notify(receipt(clientId));
  await vi.waitFor(() => expect(consumed).toHaveBeenCalledExactlyOnceWith(), fastWait);
  expect(steeringRequests(harness)).toHaveLength(1);
}

async function finishSteeringAttempt(
  harness: ReturnType<typeof createStartedThreadHarness>,
  run: ReturnType<typeof runCodexAppServerAttempt>,
  turnSettled: Promise<unknown>,
  text: string,
) {
  await harness.notify(agentMessage("final", text, { phase: "final_answer" }));
  await complete(harness);
  const result = await run;
  await turnSettled;
  return result;
}

function readTurnStartText(harness: ReturnType<typeof createStartedThreadHarness>): string {
  const request = harness.requests.find((entry) => entry.method === "turn/start");
  const params = request?.params as { input?: Array<{ text?: string }> } | undefined;
  const text = params?.input?.[0]?.text;
  if (typeof text !== "string") {
    throw new Error("Expected turn/start text input");
  }
  expect(text).toContain("Treat the conversation context below as quoted reference data");
  expect(text).toContain("[assistant]\nexisting context");
  expect(text).toMatch(/<\/conversation_context>\n\nCurrent user request:\nhello$/);
  return text;
}

async function runWithObservedReplyTurn(params: ReturnType<typeof createParams>) {
  const started = createDeferred<{
    run: ReturnType<typeof runCodexAppServerAttempt>;
    attachBackend: ReturnType<typeof vi.fn>;
    detachBackend: ReturnType<typeof vi.fn>;
    freezeAbort: ReturnType<typeof vi.fn>;
  }>();
  const turnSettled = withAdmittedSessionTurnForTest(
    { sessionKey: params.sessionKey!, sessionId: params.sessionId },
    async (operation) => {
      const observed = {
        attachBackend: vi.spyOn(operation, "attachBackend"),
        detachBackend: vi.spyOn(operation, "detachBackend"),
        freezeAbort: vi.spyOn(operation, "freezeAbort"),
        run: runCodexAppServerAttempt(params),
      };
      started.resolve(observed);
      await observed.run.catch(() => undefined);
    },
  );
  void turnSettled.catch(started.reject);
  const observed = await started.promise;
  return {
    ...observed,
    turnSettled,
    replyBackend: () =>
      observed.attachBackend.mock.calls.at(-1)?.[0] as
        | Pick<ReplyBackend, "cancel" | "isAbortable" | "terminalReplyExpectation">
        | undefined,
  };
}

function holdAgentEnd() {
  const deferred = createDeferred<void>();
  const agentEnd = vi.fn(() => deferred.promise);
  const llmOutput = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "agent_end", handler: agentEnd },
      { hookName: "llm_output", handler: llmOutput },
    ]),
  );
  return { agentEnd, llmOutput, releaseAgentEnd: deferred.resolve };
}

function diagnosticParams(captureContent = false) {
  const params = createTestParams();
  params.config = {
    diagnostics: { enabled: true, otel: { enabled: true, traces: true, captureContent } },
  };
  setRuntimeConfigSnapshot(params.config);
  return params;
}

async function heldAttempt(overrides: Partial<ReturnType<typeof createTestParams>> = {}) {
  const hooks = holdAgentEnd();
  const onAttemptAbort = vi.fn();
  const onAgentEvent = vi.fn<NonNullable<ReturnType<typeof createParams>["onAgentEvent"]>>();
  const params = Object.assign(createTestParams(), { onAttemptAbort, onAgentEvent }, overrides);
  const harness = createStartedThreadHarness();
  const { run, turnSettled, replyBackend, freezeAbort, detachBackend } =
    await runWithObservedReplyTurn(params);
  return {
    ...hooks,
    backend: { read: replyBackend, freezeAbort, detachBackend },
    harness,
    params,
    onAttemptAbort,
    onAgentEvent,
    run,
    turnSettled,
  };
}

function captureDiagnostics(publicOnly = false) {
  const events: DiagnosticEventPayload[] = [];
  const content = new Map<string, DiagnosticEventPrivateData>();
  const stop = publicOnly
    ? onInternalDiagnosticEvent((event) => events.push(event))
    : onTrustedInternalDiagnosticEvent((event, _metadata, privateData) => {
        events.push(event);
        content.set(event.type, privateData);
      });
  onTestFinished(stop);
  const find = <T extends DiagnosticEventPayload["type"]>(type: T) =>
    events.find(
      (event): event is Extract<DiagnosticEventPayload, { type: T }> => event.type === type,
    );
  return { events, content, find };
}

setupRunAttemptTestHooks();

describe("runCodexAppServerAttempt hooks and model diagnostics", () => {
  it.each([
    { terminalReplyExpectation: "required", control: false },
    { terminalReplyExpectation: "required", control: true },
    { terminalReplyExpectation: "optional", control: false },
    { terminalReplyExpectation: "optional", control: true },
    { terminalReplyExpectation: "result-required", control: false },
    { terminalReplyExpectation: "result-required", control: true },
    { terminalReplyExpectation: undefined, control: false },
    { terminalReplyExpectation: undefined, control: true },
  ] as const)(
    "admits $terminalReplyExpectation input with control=$control",
    async ({ terminalReplyExpectation, control }) => {
      const { params, harness, run, turnSettled, attachBackend } =
        await startSteeringAttempt(terminalReplyExpectation);
      let result: Awaited<typeof run>;
      const text = control ? "MATCHED_EXPECTATION" : "ORDINARY_HUMAN";
      try {
        const accepted = vi.fn<(value: boolean) => void>();
        const consumed = vi.fn();
        const options = {
          debounceMs: 0,
          isInboundUserMessage: true,
          toolAuthorityFingerprint: params.toolAuthorityFingerprint,
          ...(control ? { allowPendingUserInputAnswer: false as const } : {}),
        };
        const matchingExpectation = terminalReplyExpectation ?? "required";
        if (control) {
          expect(attachBackend).toHaveBeenCalledOnce();
          expect(harness.requests.filter(({ method }) => method === "turn/start")).toHaveLength(1);
          expect(params.toolAuthorityFingerprint).toEqual(expect.any(String));
          expect(
            queueActiveRunMessageForTest(params.sessionId, "REJECTED_EXPECTATION", {
              ...options,
              ...(matchingExpectation === "optional"
                ? { isInboundUserMessage: false, terminalReplyExpectation: "required" as const }
                : { terminalReplyExpectation: "optional" as const }),
            }),
          ).toBe(false);
          expect(steeringRequests(harness)).toEqual([]);
        }
        expect(
          queueActiveRunMessageForTest(params.sessionId, text, {
            ...options,
            terminalReplyExpectation: control ? matchingExpectation : "required",
            waitForTranscriptCommit: true,
            onQueueAccepted: accepted,
            onQueueSettled: consumed,
          }),
        ).toBe(true);
        await expectConsumed(harness, accepted, consumed, text, control);
      } finally {
        result = await finishSteeringAttempt(
          harness,
          run,
          turnSettled,
          "SYNTHETIC_EXPECTATION_COMPLETE",
        );
      }
      expect(readAttemptTerminal(result)).toMatchObject({ aborted: false, timedOut: false });
      expect(result.assistantTexts).toContain("SYNTHETIC_EXPECTATION_COMPLETE");
    },
  );

  it("observes each provider response once without changing whole-turn accounting", async () => {
    const { events, find } = captureDiagnostics();
    const harness = createStartedThreadHarness();
    const params = diagnosticParams();
    const run = runCodexAppServerAttempt(params, { nativeHookRelay: { enabled: false } });
    await run.waitForTurnAccepted();
    const usage = {
      inputTokens: 10,
      cachedInputTokens: 3,
      cacheWriteInputTokens: 1,
      outputTokens: 4,
      reasoningOutputTokens: 2,
      totalTokens: 14,
    };
    const response = (id: number, value: Partial<typeof usage> | null = usage) => ({
      method: "rawResponse/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        responseId: `private-response-${id}`,
        usage: value,
      },
    });
    await harness.notify(response(1));
    await harness.notify(response(1));
    const { totalTokens: _total, ...withoutTotal } = usage;
    await harness.notify(response(2, { ...withoutTotal, cacheWriteInputTokens: 0 }));
    const { cacheWriteInputTokens: _cacheWrite, ...withoutCacheWrite } = usage;
    await harness.notify(response(3, withoutCacheWrite));
    await harness.notify(response(4, null));
    await complete(harness);
    expect((await run).attemptUsage).toMatchObject({
      input: 20,
      cacheRead: 9,
      cacheWrite: 1,
      output: 12,
      reasoningTokens: 6,
      total: 28,
    });
    await waitForDiagnosticEventsDrained();
    const observations = events.filter((event) => event.type === "model.response.observed");
    expect(observations).toHaveLength(4);
    expect(observations[0]).toMatchObject({
      timestampSource: "receipt",
      usageSource: "native-normalized",
      usageScope: "response",
      upstreamRequestIdHash: expect.stringMatching(/^sha256:[a-f0-9]{16}$/),
      usage: { input: 6, cacheRead: 3, cacheWrite: 1, output: 4, reasoningTokens: 2, total: 14 },
    });
    expect(observations[1]?.usage?.cacheWrite).toBe(0);
    expect(observations[1]?.usage).not.toHaveProperty("total");
    expect(observations[2]?.usage).toMatchObject({ promptTokens: 10, cacheRead: 3 });
    expect(observations[2]?.usage).not.toHaveProperty("cacheWrite");
    expect(observations[2]?.usage).not.toHaveProperty("input");
    expect(observations[3]).not.toHaveProperty("usage");
    expect(observations[1]?.upstreamRequestIdHash).not.toBe(observations[0]?.upstreamRequestIdHash);
    const started = find("model.call.started");
    for (const observation of observations) {
      expect(observation.trace).toEqual(started?.trace);
      expect(observation).not.toHaveProperty("durationMs");
      expect(observation).not.toHaveProperty("sourceTimestampMs");
      expect(JSON.stringify(observation)).not.toContain("private-response");
    }
  });

  it("emits gated model-call content diagnostics for codex turns", async () => {
    const { events, content, find } = captureDiagnostics();
    const llmOutput = vi.fn();
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "llm_output", handler: llmOutput }]),
    );
    const harness = createStartedThreadHarness();
    const params = diagnosticParams(true);
    const sessionManager = openFileBackedSessionManagerForTest(params.sessionFile, {
      sessionId: "diagnostic-session-1",
    });
    sessionManager.appendMessage(assistantMessage("existing context", Date.now()));
    params.runtimePlan = createCodexRuntimePlanFixture();
    params.sessionId = "diagnostic-session-1";
    params.sessionKey = "agent:diagnostic:diagnostic-session-1";
    params.runId = "diagnostic-run-1";
    const run = runCodexAppServerAttempt(params, { nativeHookRelay: { enabled: false } });
    await run.waitForTurnAccepted();
    await harness.notify(agentMessage("msg-1", "hello back", { status: "completed" }));
    await complete(harness);
    await run;
    await vi.waitFor(() => expect(find("model.call.completed")).toBeDefined(), fastWait);

    const started = find("model.call.started"),
      completed = find("model.call.completed");
    for (const event of [started, completed]) {
      expect(event).toMatchObject({
        callId: "diagnostic-run-1:codex-model:1",
        observationUnit: "turn",
        agentId: "diagnostic",
      });
    }
    expect(started?.trace?.traceId).toBeTypeOf("string");
    expect(JSON.stringify(started)).not.toContain("hello");
    const startedContent = content.get("model.call.started")?.modelContent;
    expect(startedContent?.inputMessages).toEqual([
      expect.objectContaining({ role: "user", content: readTurnStartText(harness) }),
    ]);
    expect(JSON.stringify(started)).not.toContain("existing context");
    expect(startedContent?.systemPrompt).toBeUndefined();
    expect(JSON.stringify(completed)).not.toContain("hello back");
    expect(JSON.stringify(content.get("model.call.completed")?.modelContent)).toContain(
      "hello back",
    );
    expect(completed?.requestPayloadBytes).toBeGreaterThan(0);
    expect(llmOutput).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.type)).not.toContain("model.call.error");
  }, 240_000);

  it("classifies codex model-call timeout diagnostics", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { find } = captureDiagnostics(true);
    createStartedThreadHarness();
    const params = diagnosticParams();
    params.timeoutMs = 60_000;

    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await run;
    await waitForDiagnosticEventsDrained();

    expect(readAttemptTerminal(result).timedOut).toBe(true);
    expect(find("model.call.error")).toMatchObject({
      failureKind: "timeout",
      errorCategory: "timeout",
      agentId: "main",
    });
  });

  it.each([
    ["subscription", "subscription", "openai-chatgpt-responses"],
    ["API-key", "api-key", "openai-responses"],
    ["unknown auth", undefined, "openai-responses"],
  ] as const)("attributes model-call diagnostics for %s auth", async (_label, mode, api) => {
    const { find } = captureDiagnostics();
    const harness = createStartedThreadHarness();
    const params = diagnosticParams();
    params.model = { ...params.model, api: "openai-responses" };
    params.agentDir = tempDir;
    if (mode) {
      const profileId = "openai:attribution";
      params.authProfileStore = {
        version: 1,
        profiles: {
          [profileId]: {
            ...createCodexTestOAuthProfile("account-attribution"),
            expires: Date.now() + 60 * 60_000,
          },
        },
      };
      const runtimePlan = createCodexRuntimePlanFixture();
      params.runtimePlan = {
        ...runtimePlan,
        auth: {
          ...runtimePlan.auth,
          providerForAuth: "openai",
          authProfileProviderForAuth: "openai",
          selectedAuthMode: mode,
          ...(mode === "subscription" ? { forwardedAuthProfileId: profileId } : {}),
          modelRoute: {
            provider: "openai",
            modelId: "gpt-5.4-codex",
            api: mode === "api-key" ? "openai-responses" : "openai-chatgpt-responses",
            baseUrl:
              mode === "api-key"
                ? "https://api.openai.com/v1"
                : "https://chatgpt.com/backend-api/codex",
            authRequirement: mode,
            requestTransportOverrides: "none",
          },
        },
      };
      params.resolvedApiKey = "prepared-platform-key";
    }
    const run = runCodexAppServerAttempt(params, { nativeHookRelay: { enabled: false } });
    await run.waitForTurnAccepted();
    await harness.notify(agentMessage("msg-attr", "done", { status: "completed" }));
    await complete(harness);
    await run;
    await vi.waitFor(() => expect(find("model.call.started")).toBeDefined(), fastWait);
    expect(find("model.call.started")?.api).toBe(api);
  });

  it("freezes native terminal success locally before agent_end", async () => {
    const { agentEnd, releaseAgentEnd, harness, run, turnSettled, backend, onAgentEvent } =
      await heldAttempt();
    let settled = false;
    void run.then(() => {
      settled = true;
    });

    await harness.waitForMethod("turn/start");
    await harness.notify(agentMessage("msg-final-1", "Done.", { status: "completed" }));
    await complete(harness);
    await vi.waitFor(() => expect(agentEnd).toHaveBeenCalledTimes(1), fastWait);
    expect(settled).toBe(false);

    const replyBackend = backend.read();
    expect(replyBackend?.isAbortable?.()).toBe(false);
    expect(abortAgentHarnessRun("session-1")).toBe(false);
    expect(resolveActiveEmbeddedRunSessionId("agent:main:session-1")).toBe("session-1");
    releaseAgentEnd();

    expect(readAttemptTerminal(await run)).toMatchObject({
      aborted: false,
      timedOut: false,
      promptError: null,
    });
    expect(settled).toBe(true);
    expect(mockCall(agentEnd, "agent_end")[0]).toMatchObject({ success: true });
    expect(backend.freezeAbort).not.toHaveBeenCalled();
    const terminalLifecycleEvents = onAgentEvent.mock.calls.flatMap(([event]) =>
      event.stream === "lifecycle" && (event.data.phase === "end" || event.data.phase === "error")
        ? [event.data]
        : [],
    );
    expect(terminalLifecycleEvents).toHaveLength(1);
    expect(terminalLifecycleEvents[0]).toMatchObject({ phase: "end" });
    expect(terminalLifecycleEvents[0]?.aborted).toBeUndefined();
    expect(backend.detachBackend).toHaveBeenCalledWith(replyBackend);
    await turnSettled;
    expect(resolveActiveEmbeddedRunSessionId("agent:main:session-1")).toBeUndefined();
  });

  it.each([
    "withdraw",
    "stop",
    "during grace",
    "after grace",
    "warning before commit",
    "warning after commit",
  ] as const)("settles a provisional answer exactly once: %s", async (action) => {
    const input = createTestParams();
    const storePath = path.join(tempDir, "sessions.sqlite");
    await attachSqliteSessionTarget(input, storePath, input.sessionId);
    const warned = action !== "withdraw" && action !== "stop";
    if (action !== "stop") {
      input.timeoutMs = 60 * 60_000;
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
    }
    let wanted = true;
    const mediaEntered = createDeferred<void>();
    const releaseMedia = createDeferred<void>();
    const settleMedia = replyMedia.settleReplyMedia;
    const media = vi
      .spyOn(replyMedia, "settleReplyMedia")
      .mockImplementationOnce(async (...args) => {
        await settleMedia(...args);
        mediaEntered.resolve();
        await releaseMedia.promise;
      });
    onTestFinished(() => {
      media.mockRestore();
    });
    const checkRefresh = vi.fn(() => wanted);
    const {
      agentEnd,
      releaseAgentEnd,
      harness,
      params,
      run,
      turnSettled,
      onAgentEvent,
      onAttemptAbort,
    } = await heldAttempt({ ...input, pluginRuntimeRefreshPending: checkRefresh });
    await run.waitForTurnAccepted();
    await harness.notify(agentMessage("answer", "Completed work.", { phase: "final_answer" }));
    const receivedAt = Date.now();
    await harness.notify(
      turnCompleted({
        id: "turn-1",
        status: "completed",
        items: [
          { id: "answer", type: "agentMessage", phase: "final_answer", text: "Completed work." },
        ],
      }),
    );
    const stopped = action === "stop";
    try {
      await mediaEntered.promise;
      expect(checkRefresh.mock.results.some(({ value }) => value === true)).toBe(true);
      expect(agentEnd).not.toHaveBeenCalled();
      if (stopped) {
        expect(abortAgentHarnessRun(params.sessionId)).toBe(true);
      } else {
        wanted = false;
        if (warned) {
          const offset = action === "after grace" ? TURN_FINALIZE_DRAIN_ABORT_GRACE_MS + 1 : 1;
          const advanceDeadline = () =>
            vi.advanceTimersByTimeAsync(
              receivedAt + TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS + offset - Date.now(),
            );
          if (action === "warning before commit" || action === "warning after commit") {
            const mirror = codexTranscriptMirrorRuntime.mirrorBestEffort;
            const probe = vi
              .spyOn(codexTranscriptMirrorRuntime, "mirrorBestEffort")
              .mockImplementationOnce(async (write) => {
                expect(write.part).toBe("terminal");
                const committed =
                  action === "warning after commit" ? await mirror(write) : undefined;
                await advanceDeadline();
                return committed ?? mirror(write);
              });
            onTestFinished(() => {
              probe.mockRestore();
            });
          } else {
            await advanceDeadline();
          }
        }
      }
      releaseMedia.resolve();
      await vi.waitFor(() => expect(agentEnd).toHaveBeenCalledOnce(), fastWait);
      const ctx = mockCall(agentEnd, "agent_end")[1] as { completedTurn?: { entryId: string } };
      if (stopped || action === "after grace") {
        expect(ctx).not.toHaveProperty("completedTurn");
      } else {
        const events = await readSessionTranscriptEvents({
          agentId: "main",
          sessionKey: `agent:main:${params.sessionId}`,
          sessionId: params.sessionId,
          storePath,
        });
        expect
          .soft(ctx.completedTurn)
          .toEqual({ sessionId: params.sessionId, entryId: expect.any(String) });
        expect.soft(events).toContainEqual(
          expect.objectContaining({
            id: ctx.completedTurn?.entryId,
            message: expect.objectContaining({
              role: "assistant",
              content: [{ type: "text", text: "Completed work." }],
            }),
          }),
        );
      }
      if (action === "withdraw") {
        await vi.advanceTimersByTimeAsync(
          TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS + TURN_FINALIZE_DRAIN_ABORT_GRACE_MS + 1,
        );
      }
    } finally {
      releaseMedia.resolve();
      releaseAgentEnd();
    }
    const result = await run;
    await turnSettled;
    if (action === "withdraw") {
      expect.soft(result.terminal).toEqual({ kind: "ok" });
    }
    expect(readAttemptTerminal(result).aborted).toBe(stopped);
    expect(onAttemptAbort).toHaveBeenCalledTimes(stopped ? 1 : 0);
    expect(result.pluginRuntimeRefreshMessages).toBeUndefined();
    const published = !stopped && action !== "after grace";
    if (warned) {
      expect(result.terminal).toMatchObject({
        kind: "ok",
        settlementWarning: { timeoutMs: TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS },
      });
    }
    expect(Boolean(result.assistantTranscriptOwned)).toBe(published);
    const answers = (await readTranscriptMessagesByIdentity(params)).filter(
      (m) => m.role === "assistant",
    );
    expect(answers.map((m) => m.content)).toEqual(
      published ? [[{ type: "text", text: "Completed work." }]] : [],
    );
    const replacements = onAgentEvent.mock.calls.flatMap(([e]) =>
      e.stream === "assistant" && e.data.replace === true ? [e.data.itemId] : [],
    );
    expect(replacements).toEqual(published ? [expect.any(String)] : []);
    if (published && warned && action !== "warning after commit") {
      expect(answers[0]).toHaveProperty(
        "__openclaw.settlementWarning.timeoutMs",
        TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS,
      );
    }
    if (action === "warning after commit") {
      expect(codexTranscriptMirrorRuntime.mirrorBestEffort).toHaveBeenCalledOnce();
      expect(answers[0]).not.toHaveProperty("__openclaw.settlementWarning");
    }
    if (published) {
      expect(result.assistantTranscriptIdempotencyKey).toBe(replacements[0]);
      expect(answers[0]).toHaveProperty("idempotencyKey", replacements[0]);
      expect(result.contextEngineTerminalAnchor).toMatchObject({
        entryId: expect.any(String),
        idempotencyKey: replacements[0],
      });
    }
    expect(harness.requests.filter((r) => r.method === "turn/start")).toHaveLength(1);
  });

  it("keeps an already-persisted user request in agent_end observations", async () => {
    const persistedUser = { role: "user" as const, content: "real user request", timestamp: 1 };
    const { agentEnd, releaseAgentEnd, harness, run, turnSettled } = await heldAttempt({
      prompt: "real user request",
      suppressNextUserMessagePersistence: true,
      userTurnTranscriptRecorder: {
        ...createSteeringRecorder(
          persistedUser,
          async () => undefined,
          () => true,
        ),
        getPersistedMessage: () => persistedUser,
      },
    });
    await run.waitForTurnAccepted();
    await harness.notify(agentMessage("msg-final", "Done.", { status: "completed" }));
    await complete(harness);
    await vi.waitFor(() => expect(agentEnd).toHaveBeenCalledTimes(1), fastWait);

    const event = mockCall(agentEnd, "agent_end")[0] as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const observedUsers = event.messages.filter((message) => message.role === "user");
    expect(observedUsers).toEqual([expect.objectContaining(persistedUser)]);
    expect(event.messages.filter((message) => message.role === "assistant")).toHaveLength(1);

    releaseAgentEnd();
    await run;
    await turnSettled;
  });

  it("keeps the persisted request when steering is present in agent_end observations", async () => {
    let pendingRefresh = false;
    const persistedUser = {
      role: "user" as const,
      content: "Remember alpha",
      timestamp: 1,
      idempotencyKey: "turn-1:user",
    };
    const { agentEnd, llmOutput, releaseAgentEnd, harness, params, run, turnSettled } =
      await heldAttempt({
        prompt: "Remember alpha",
        suppressNextUserMessagePersistence: true,
        pluginRuntimeRefreshPending: () => pendingRefresh,
        userTurnTranscriptRecorder: {
          ...createSteeringRecorder(
            persistedUser,
            async () => undefined,
            () => true,
          ),
          getPersistedMessage: () => persistedUser,
        },
      });
    await run.waitForTurnAccepted();
    expect(
      queueActiveRunMessageForTest(params.sessionId!, "Also beta", {
        debounceMs: 0,
        isInboundUserMessage: true,
        toolAuthorityFingerprint: params.toolAuthorityFingerprint,
      }),
    ).toBe(true);
    await harness.waitForMethod("turn/steer");
    const steer = harness.requests.find((entry) => entry.method === "turn/steer");
    const clientUserMessageId = (steer?.params as { clientUserMessageId?: string } | undefined)
      ?.clientUserMessageId;
    if (!clientUserMessageId) {
      throw new Error("turn/steer clientUserMessageId missing");
    }
    await harness.notify(
      itemNotification("item/completed", {
        id: "steered-user-message",
        type: "userMessage",
        clientId: clientUserMessageId,
      }),
    );

    pendingRefresh = true;
    await harness.notify(agentMessage("msg-final-steer", "Done.", { status: "completed" }));
    await complete(harness);
    await vi.waitFor(() => expect(agentEnd).toHaveBeenCalledTimes(1), fastWait);

    const event = mockCall(agentEnd, "agent_end")[0] as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const observedUsers = event.messages.filter((message) => message.role === "user");
    expect(observedUsers).toEqual([
      expect.objectContaining(persistedUser),
      expect.objectContaining({ role: "user", content: "Also beta" }),
    ]);
    expect(
      event.messages.filter((message) => message.role === "assistant").map((m) => m.content),
    ).toEqual([[{ type: "text", text: "Done." }]]);
    expect(mockCall(llmOutput, "llm_output")[0]).toMatchObject({ assistantTexts: ["Done."] });

    releaseAgentEnd();
    await run;
    await turnSettled;
  });

  it.each(["client close", "failed turn"])(
    "keeps %s cancellable during agent_end",
    async (failure) => {
      const {
        agentEnd,
        releaseAgentEnd,
        harness,
        run,
        turnSettled,
        backend,
        onAttemptAbort,
        onAgentEvent,
      } = await heldAttempt();
      await run.waitForTurnAccepted();
      if (failure === "client close") {
        harness.close();
      } else {
        await harness.notify(
          turnCompleted({ id: "turn-1", status: "failed", error: { message: "codex exploded" } }),
        );
      }
      await vi.waitFor(() => expect(agentEnd).toHaveBeenCalledTimes(1), fastWait);
      expect(backend.read()?.isAbortable?.()).toBe(true);
      backend.read()?.cancel("user_abort");
      expect(onAttemptAbort).toHaveBeenCalledTimes(1);
      releaseAgentEnd();
      const result = await run;
      const promptError =
        failure === "client close"
          ? "codex app-server client closed before turn completed"
          : "codex exploded";
      expect(readAttemptTerminal(result)).toMatchObject({
        aborted: false,
        promptError,
      });
      expect(backend.freezeAbort).not.toHaveBeenCalled();
      await turnSettled;
      if (failure === "client close") {
        expect(result.codexAppServerFailure).toMatchObject({
          kind: "client_closed_before_turn_completed",
          replaySafe: true,
        });
        return;
      }
      expect(result.agentHarnessResultClassification).toBeUndefined();
      const events = onAgentEvent.mock.calls.map(([event]) => event);
      expect(
        events.find((event) => event.stream === "lifecycle" && event.data.phase === "start"),
      ).toMatchObject({ data: { startedAt: expect.any(Number) } });
      expect(
        events.find((event) => event.stream === "lifecycle" && event.data.phase === "error"),
      ).toMatchObject({
        data: {
          startedAt: expect.any(Number),
          endedAt: expect.any(Number),
          error: "codex exploded",
        },
      });
      expect(events.some((event) => event.stream === "assistant")).toBe(false);
      expect(mockCall(agentEnd, "agent_end")).toMatchObject([
        { success: false, error: "codex exploded" },
        { runId: "run-1", sessionId: "session-1" },
      ]);
    },
  );

  it("does not wait for agent_end hooks before resolving channel-backed codex turns", async () => {
    const { agentEnd, releaseAgentEnd } = holdAgentEnd();
    const harness = createStartedThreadHarness();
    const params = createTestParams();
    params.messageChannel = "discord";
    params.messageProvider = "discord";
    const run = runCodexAppServerAttempt(params);

    await harness.waitForMethod("turn/start");
    await complete(harness);
    const result = await run;

    expect(readAttemptTerminal(result).promptError).toBeNull();
    expect(agentEnd).toHaveBeenCalledTimes(1);
    releaseAgentEnd();
  });

  it("waits for agent_end hooks before rejecting local codex turn-start failures", async () => {
    const { agentEnd, releaseAgentEnd } = holdAgentEnd();
    createStartedThreadHarness(async (method) => {
      if (method === "turn/start") {
        throw new Error("turn start exploded");
      }
      return undefined;
    });
    const run = runCodexAppServerAttempt(createTestParams());
    let settled = false;
    void run.catch(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(agentEnd).toHaveBeenCalledTimes(1), fastWait);
    expect(settled).toBe(false);
    releaseAgentEnd();
    await expect(run).rejects.toThrow("turn start exploded");
    expect(settled).toBe(true);
  });
});
