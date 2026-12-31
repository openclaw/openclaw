import { expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { collectAgentCleanupMetrics } from "../../../infra/agent-cleanup-metrics.js";
import { createAssistantMessageEventStream } from "../../../llm/utils/event-stream.js";
import { createDiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import { readGlobalSingleton } from "../../../shared/global-singleton.js";
import { expectCollected, expectLiveObjects } from "../../../test-utils/retention.js";
import { createAgentCleanupScope } from "../../run-cleanup-timeout.js";
import { createAgentRunRestartAbortError } from "../../run-termination.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import {
  clearEmbeddedSessionPromptStates,
  retainEmbeddedSessionPromptState,
} from "../session-prompt-state.js";
import {
  cleanupEmbeddedAttemptSessionPhase,
  createEmbeddedAttemptSessionResources,
  createEmbeddedAttemptSessionSettleTracker,
} from "./attempt-session-settle.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle.js";
import { createEmbeddedAttemptDeferredLifecycleOwner } from "./deferred-lifecycle-owner.js";

registerAgentSessionLoopTestLifecycle();

it.each([
  { outcome: "stop", releaseFails: false },
  { outcome: "error", releaseFails: false },
  { outcome: "aborted", releaseFails: false },
  { outcome: "stop", releaseFails: true },
  { outcome: "aborted", releaseFails: true },
] as const)(
  "releases transcript listeners after $outcome (actor release fails=$releaseFails)",
  async ({ outcome, releaseFails }) => {
    const listeners = readGlobalSingleton(
      Symbol.for("openclaw.internalSessionTranscriptListeners"),
    );
    expect(listeners).toBeInstanceOf(Set);
    if (!(listeners instanceof Set)) {
      throw new Error("Transcript listener registry is unavailable");
    }
    const baseline = listeners.size;
    const releaseError = new Error("transcript actor release failed");
    const lifecycle = createEmbeddedAttemptTranscriptLifecycle({
      onDrained: () => {
        if (releaseFails) {
          throw releaseError;
        }
      },
    });
    const { session, sessionManager } = await createTestSession({
      withSessionWriteSettlement: (operation) => lifecycle.withTranscriptWrite(operation),
    });
    expect(listeners.size).toBe(baseline + 1);
    const entered = deferred();
    streamMocks.streamSimple.mockImplementation((model, _context, options) => {
      const message = createAssistant(model, outcome === "stop" ? "Done" : "", outcome);
      if (outcome !== "aborted") {
        return createAssistantResultStream(message);
      }
      const stream = createAssistantMessageEventStream();
      options?.signal?.addEventListener(
        "abort",
        () => {
          stream.push({ type: "error", reason: "aborted", error: message });
          stream.end();
        },
        { once: true },
      );
      entered.resolve();
      return stream;
    });
    const prompt = session.prompt("Synthetic lifecycle probe");
    if (outcome === "aborted") {
      await entered.promise;
      await session.abort();
    }
    await prompt;
    expect(session.isStreaming).toBe(false);
    if (outcome !== "aborted") {
      expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: outcome });
    }
    const terminal =
      outcome === "aborted"
        ? ({ kind: "aborted", source: "external" } as const)
        : outcome === "error"
          ? ({ kind: "failed", source: "prompt", error: new Error("provider failed") } as const)
          : ({ kind: "ok" } as const);
    const cleanup = cleanupEmbeddedAttemptSessionPhase({
      attempt: { sessionId: sessionManager.getSessionId(), runId: "listener-lifecycle" },
      session,
      sessionManager,
      trajectoryRecorder: null,
      trajectoryEndRecorded: false,
      buildAbortSettlePromise: () => null,
      state: { terminal, beforeAgentRunBlockedBy: undefined },
      transcriptLifecycle: lifecycle,
    });
    if (releaseFails) {
      await expect(cleanup).rejects.toBe(releaseError);
    } else {
      await cleanup;
    }
    expect(listeners.size).toBe(baseline);
  },
);

it("releases prompt payloads while completed attempts' resource owners remain reachable", async () => {
  class PromptPayload extends Set<string> {}
  const payloads: WeakRef<PromptPayload>[] = [];
  let sequence = 0;
  const createRetainedReview = (release: boolean) => {
    const owner = createEmbeddedAttemptSessionResources(new AbortController().signal, {
      runId: "retained-review",
    });
    const lease = retainEmbeddedSessionPromptState(`retained-review-${sequence++}`);
    lease.state.toolResults.frozen = new PromptPayload(["tool-result"]);
    payloads.push(new WeakRef(lease.state.toolResults.frozen));
    owner.resources.promptStateLease = lease;
    if (release) {
      owner.takeForCleanup();
    }
    lease[Symbol.dispose]();
    return owner;
  };
  const callbacks = [createRetainedReview(false)];
  try {
    callbacks.push(...Array.from({ length: 32 }, () => createRetainedReview(true)));
    await expectLiveObjects(payloads, 1);
    callbacks.shift();
    await expectCollected(...payloads);
  } finally {
    callbacks.length = 0;
  }
});

it.each([false, true])(
  "unloads prompt state when session teardown settles (cleanup failure=%s)",
  async (fails) => {
    const sessionId = `session-prompt-cleanup-${fails}`;
    const lease = retainEmbeddedSessionPromptState(sessionId);
    const entered = deferred();
    const finish = deferred();
    const cleanup = cleanupEmbeddedAttemptSessionPhase({
      attempt: { sessionId, runId: "prompt-cleanup" },
      promptStateLease: lease,
      trajectoryRecorder: null,
      trajectoryEndRecorded: false,
      buildAbortSettlePromise: () => null,
      state: { terminal: { kind: "ok" }, beforeAgentRunBlockedBy: undefined },
      transcriptLifecycle: {
        beginCleanup: async () => {},
        dispose: async () => {
          entered.resolve();
          await finish.promise;
          if (fails) {
            throw new Error("cleanup failed");
          }
        },
      },
    });
    const outcome = cleanup.catch((error: unknown) => error);
    try {
      await entered.promise;
      {
        using duringCleanup = retainEmbeddedSessionPromptState(sessionId);
        expect(duringCleanup.state).toBe(lease.state);
      }
      finish.resolve();
      expect(await outcome).toEqual(fails ? new Error("cleanup failed") : undefined);
      using afterCleanup = retainEmbeddedSessionPromptState(sessionId);
      expect(afterCleanup.state).not.toBe(lease.state);
    } finally {
      finish.resolve();
      await outcome;
      clearEmbeddedSessionPromptStates([sessionId]);
    }
  },
);

it.each([
  { kind: "failed", source: "prompt", error: new Error("provider failed") } as const,
  { kind: "aborted", source: "external" } as const,
])("keeps the $kind attempt's diagnostic checkpoint before teardown", async (terminal) => {
  const sessionId = `trajectory-checkpoint-${terminal.kind}`;
  const recorder = {
    enabled: true as const,
    recordEvent: vi.fn(),
    describeFlushState: () => undefined,
    flush: vi.fn(async () => {}),
  };
  const owner = createEmbeddedAttemptDeferredLifecycleOwner({
    runId: sessionId,
    sessionId,
    diagnosticOwner: createDiagnosticEmbeddedRunOwner({ runId: sessionId, sessionId }),
    isCurrent: () => true,
    onRetryWaitCompleted: () => {},
    trajectoryRecorder: recorder,
    clearActiveRun: () => {},
  });
  await cleanupEmbeddedAttemptSessionPhase({
    attempt: { sessionId, runId: sessionId },
    trajectoryRecorder: recorder,
    trajectoryEndRecorded: false,
    deferredLifecycleOwner: owner,
    buildAbortSettlePromise: () => null,
    state: { terminal, beforeAgentRunBlockedBy: undefined },
    transcriptLifecycle: {
      beginCleanup: async () => {
        expect(recorder.flush).toHaveBeenCalledOnce();
      },
      dispose: async () => {},
    },
  });
  expect(recorder.recordEvent).not.toHaveBeenCalled();
  await owner.complete();
  expect(recorder.recordEvent).toHaveBeenCalledWith("session.ended", expect.any(Object));
});

it("preserves a teardown failure raised outside the caller async context", async () => {
  const tracker = createEmbeddedAttemptSessionSettleTracker({
    abort: () => Promise.reject(new Error("native abort failed")),
  });
  await expect(tracker.abortActiveSession()).rejects.toThrow("native abort failed");
  const cleanupScope = createAgentCleanupScope();
  await cleanupScope.run(async () => tracker.buildAbortSettlePromise());
  expect(cleanupScope.outcome).toBe("uncertain");
});
it.each([false, true])(
  "waits for prompt and abort settlement (rejected prompt=%s)",
  async (rejectPrompt) => {
    const prompt = deferred();
    const abort = deferred();
    const abortSession = vi.fn(() => abort.promise);
    const tracker = createEmbeddedAttemptSessionSettleTracker({ abort: abortSession });

    void tracker.trackPromptSettlePromise(prompt.promise);
    const abortReason = new Error("stop");
    void tracker.abortActiveSession(abortReason);
    const settled = tracker.buildAbortSettlePromise();
    expect(abortSession).toHaveBeenCalledWith(abortReason);

    const finished = vi.fn();
    void settled?.then(finished);
    if (rejectPrompt) {
      prompt.reject(new Error("prompt failed"));
    } else {
      prompt.resolve();
    }
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();

    abort.resolve();
    await settled;
    expect(finished).toHaveBeenCalledOnce();
    expect(tracker.buildAbortSettlePromise()).toBeNull();
  },
);

it.each([1, 16])(
  "bounds %s restart settlements once before closing transcript writers",
  async (count) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort(createAgentRunRestartAbortError());
    const settle = deferred();
    const disposed = vi.fn();
    const scope = createAgentCleanupScope();
    const cleanup = scope.run(() =>
      Promise.all(
        Array.from({ length: count }, () =>
          cleanupEmbeddedAttemptSessionPhase({
            attempt: {
              runId: "restart-bound",
              sessionId: "restart-bound",
              abortSignal: controller.signal,
            },
            trajectoryRecorder: null,
            trajectoryEndRecorded: false,
            buildAbortSettlePromise: () => settle.promise,
            state: {
              terminal: { kind: "aborted", source: "external" },
              beforeAgentRunBlockedBy: undefined,
            },
            transcriptLifecycle: {
              beginCleanup: async () => {},
              dispose: async () => {
                disposed();
              },
            },
          }),
        ),
      ),
    );
    try {
      await vi.advanceTimersByTimeAsync(249);
      expect(disposed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(disposed).toHaveBeenCalledTimes(count);
      expect(scope.outcome).toBe("uncertain");
    } finally {
      settle.resolve();
      await cleanup;
      vi.useRealTimers();
    }
  },
);

it.each([
  { label: "an owned manager once its writes drain", owned: true, drained: true },
  { label: "a caller-supplied manager", owned: false, drained: true },
])("releases the loaded transcript at turn end only for $label", async ({ owned, drained }) => {
  const { session, sessionManager } = await createTestSession();
  await sessionManager.appendMessageAsync({
    role: "user",
    content: "Synthetic history",
    timestamp: 1,
  });
  session.agent.state.messages = sessionManager.buildSessionContext().messages;
  const completedMessages: WeakRef<object>[] = [];
  const prompt = "Synthetic current-turn retention probe";
  const unsubscribe = session.agent.subscribe((event) => {
    if (event.type === "agent_end") {
      completedMessages.push(new WeakRef(event.messages));
      const currentMessage = event.messages.find(
        (message) =>
          message.role === "user" &&
          (typeof message.content === "string"
            ? message.content === prompt
            : message.content.some((block) => block.type === "text" && block.text === prompt)),
      );
      if (currentMessage) {
        completedMessages.push(new WeakRef(currentMessage));
      }
    }
  });
  streamMocks.streamSimple.mockImplementation((model) =>
    createAssistantResultStream(createAssistant(model, "Synthetic completed reply")),
  );
  try {
    await session.prompt(prompt);
  } finally {
    unsubscribe();
  }
  streamMocks.streamSimple.mockClear();
  expect(completedMessages).toHaveLength(2);
  const historyLength = sessionManager.getBranch().length;
  const history = sessionManager
    .getBranch()
    .filter((entry) => entry.type === "message")
    .map((entry) => new WeakRef(entry));
  await cleanupEmbeddedAttemptSessionPhase({
    attempt: { sessionId: sessionManager.getSessionId(), runId: "transcript-release" },
    session,
    sessionManager,
    ownsSessionManager: owned,
    trajectoryRecorder: null,
    trajectoryEndRecorded: false,
    buildAbortSettlePromise: () => null,
    state: { terminal: { kind: "ok" }, beforeAgentRunBlockedBy: undefined },
    transcriptLifecycle: drained
      ? createEmbeddedAttemptTranscriptLifecycle({})
      : { beginCleanup: async () => {}, dispose: async () => {} },
  });

  expect(session.messages).toHaveLength(drained ? 0 : 1);
  expect(sessionManager.getSessionId()).toBeTypeOf("string");
  if (!owned || !drained) {
    expect(sessionManager.getBranch()).toHaveLength(historyLength);
    return;
  }
  const released = "Session transcript view was released when its turn ended";
  expect(() => sessionManager.getBranch()).toThrow(released);
  expect(() => sessionManager.buildSessionContext()).toThrow(released);
  expect(() =>
    sessionManager.appendMessage({ role: "user", content: "Late write", timestamp: 2 }),
  ).toThrow(released);
  await expectCollected(...history, ...completedMessages);
  expect(session.agent.state.messages).toEqual([]);
});

it.each([false, true])(
  "releases after a late accepted write (idle rejection: %s)",
  async (idleRejection) => {
    const { session, sessionManager } = await createTestSession();
    session.agent.state.messages = [{ role: "user", content: "pending", timestamp: 1 }];
    const lifecycle = createEmbeddedAttemptTranscriptLifecycle({});
    const entered = deferred();
    const finish = deferred();
    const write = lifecycle.withTranscriptWrite(async () => {
      entered.resolve();
      await finish.promise;
      return await sessionManager.appendMessageAsync({
        role: "user",
        content: "Accepted before cleanup",
        timestamp: 1,
      });
    });
    await entered.promise;
    vi.useFakeTimers();
    const metrics = collectAgentCleanupMetrics();
    const cleanup = cleanupEmbeddedAttemptSessionPhase({
      attempt: { sessionId: sessionManager.getSessionId(), runId: "late-drain" },
      session,
      sessionManager,
      ownsSessionManager: true,
      trajectoryRecorder: null,
      trajectoryEndRecorded: false,
      buildAbortSettlePromise: () => null,
      state: { terminal: { kind: "ok" }, beforeAgentRunBlockedBy: undefined },
      transcriptLifecycle: lifecycle,
    });
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      await cleanup;
      expect(() => sessionManager.getBranch()).not.toThrow();
      expect(metrics.read()?.waits).toEqual([
        { reason: "transcript_drain", sessions: 1, messages: 1 },
        { reason: "streaming_idle", sessions: 0, messages: 0 },
      ]);
      const idle = Promise.withResolvers<void>();
      if (idleRejection) {
        vi.spyOn(session, "isStreaming", "get").mockReturnValue(true);
        vi.spyOn(session.agent, "waitForIdle").mockReturnValue(idle.promise);
        session.agent.state.messages.push({ role: "user", content: "second", timestamp: 2 });
      }
      finish.resolve();
      await expect(write).resolves.toBeTypeOf("string");
      await lifecycle.beginCleanup();
      await vi.advanceTimersByTimeAsync(0);
      if (idleRejection) {
        expect(metrics.read()?.waits).toEqual([
          { reason: "transcript_drain", sessions: 0, messages: 0 },
          { reason: "streaming_idle", sessions: 1, messages: 2 },
        ]);
        idle.reject(new Error("idle failed"));
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(metrics.read()?.waits).toEqual([
        { reason: "transcript_drain", sessions: 0, messages: 0 },
        { reason: "streaming_idle", sessions: 0, messages: 0 },
      ]);
      expect(() => sessionManager.getBranch()).toThrow("Session transcript view was released");
    } finally {
      finish.resolve();
      await write;
      await cleanup;
      metrics.stop();
      vi.useRealTimers();
    }
  },
);

it("keeps the transcript readable through terminal listeners when abort settlement exceeds its budget", async () => {
  const { session, sessionManager } = await createTestSession();
  const entered = deferred();
  let finishStream = () => {};
  streamMocks.streamSimple.mockImplementation((model) => {
    const stream = createAssistantMessageEventStream();
    finishStream = () => {
      stream.push({ type: "done", reason: "stop", message: createAssistant(model, "Done") });
      stream.end();
    };
    entered.resolve();
    return stream;
  });
  const terminalListener = vi.fn(() => sessionManager.getBranch());
  const unsubscribe = session.agent.subscribe((event) => {
    if (event.type === "agent_end") {
      terminalListener();
    }
  });
  const prompt = session.prompt("Synthetic unsettled terminal probe");
  await entered.promise;
  vi.useFakeTimers();
  const metrics = collectAgentCleanupMetrics();
  const cleanup = cleanupEmbeddedAttemptSessionPhase({
    attempt: { sessionId: sessionManager.getSessionId(), runId: "late-agent-idle" },
    session,
    sessionManager,
    ownsSessionManager: true,
    trajectoryRecorder: null,
    trajectoryEndRecorded: false,
    buildAbortSettlePromise: () => prompt,
    state: {
      terminal: { kind: "aborted", source: "external" },
      beforeAgentRunBlockedBy: undefined,
    },
    transcriptLifecycle: createEmbeddedAttemptTranscriptLifecycle({}),
  });
  try {
    await vi.advanceTimersByTimeAsync(250);
    await cleanup;
    expect(session.isStreaming).toBe(true);
    expect(() => sessionManager.getBranch()).not.toThrow();
    expect(session.messages.length).toBeGreaterThan(0);
    expect(metrics.read()?.waits).toEqual([
      { reason: "transcript_drain", sessions: 0, messages: 0 },
      { reason: "streaming_idle", sessions: 1, messages: session.messages.length },
    ]);
    finishStream();
    await prompt;
    await session.agent.waitForIdle();
    expect(terminalListener).toHaveBeenCalledOnce();
    expect(metrics.read()?.waits).toEqual([
      { reason: "transcript_drain", sessions: 0, messages: 0 },
      { reason: "streaming_idle", sessions: 0, messages: 0 },
    ]);
    expect(() => sessionManager.getBranch()).toThrow("Session transcript view was released");
    expect(session.agent.state.messages).toEqual([]);
  } finally {
    finishStream();
    await prompt;
    await cleanup;
    unsubscribe();
    metrics.stop();
    vi.useRealTimers();
  }
});
