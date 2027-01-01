import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { clearRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentsApiClient } from "./agentsapi-client.js";
import { createCompletedSessionFactory } from "./agentsapi-harness.persistence.test-helpers.js";
import { withPersistenceFixture } from "./agentsapi-persistence-fixture.test-support.js";
import { createHostedSession, createTurn } from "./agentsapi.test-support.js";

const { createSession } = vi.hoisted(() => ({
  createSession: vi.fn<typeof import("./agentsapi-session.js").createAgentsApiSession>(),
}));
vi.mock("./agentsapi-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agentsapi-session.js")>()),
  createAgentsApiSession: createSession,
}));
vi.mock("./agentsapi-prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agentsapi-prompt.js")>()),
  buildAgentsApiInstructions: async () => "Fixture instructions",
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
  vi.spyOn(AgentsApiClient.prototype, "turn").mockImplementation(async (sessionId, id) =>
    createTurn({ session_id: sessionId, id }),
  );
  vi.spyOn(AgentsApiClient.prototype, "artifacts").mockResolvedValue([]);
  createSession.mockImplementation(createCompletedSessionFactory());
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  createSession.mockReset();
  resetPluginStateStoreForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it.each([
  { phase: "reasoning update", configured: 17_000, expected: 17_000, execution: 600_000 },
  { phase: "stream connection", configured: 150_000, expected: 150_000, execution: 600_000 },
  { phase: "first event", configured: undefined, expected: 120_000, execution: 600_000 },
  { phase: "active native work", configured: -1, expected: 120_000, execution: 600_000 },
  ...[MAX_TIMER_TIMEOUT_MS - 1, MAX_TIMER_TIMEOUT_MS].map((configured) => ({
    phase: "first event",
    configured,
    expected: configured,
    execution: MAX_TIMER_TIMEOUT_MS,
  })),
])(
  "bounds resumed session startup at $phase ($expected ms) without discarding its binding",
  async ({ phase, configured, expected, execution }) => {
    await withPersistenceFixture("session-fixture", async (fixture) => {
      await fixture.run();
      const saved = await fixture.openStore().lookup(fixture.params.sessionId);
      await fixture.restart();
      const actual =
        await vi.importActual<typeof import("./agentsapi-session.js")>("./agentsapi-session.js");
      const healthySession = createSession.getMockImplementation()!;
      createSession.mockImplementation(actual.createAgentsApiSession);
      const blocked = createDeferred<AbortSignal>();
      const wait = (signal: AbortSignal) => {
        blocked.resolve(signal);
        return new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("Native request aborted")), {
            once: true,
          });
        });
      };
      if (phase === "reasoning update") {
        fixture.update.mockImplementation((_id, _effort, signal) => wait(signal));
      }
      const turns = vi.spyOn(AgentsApiClient.prototype, "turns").mockResolvedValue([]);
      vi.spyOn(AgentsApiClient.prototype, "subscribe").mockImplementation(async (_id, signal) => {
        if (phase === "stream connection") {
          await wait(signal);
        }
        return (async function* () {
          if (phase === "active native work") {
            yield { type: "agent.session.in_progress" };
          }
          await wait(signal);
        })();
      });
      const cancel = vi.spyOn(AgentsApiClient.prototype, "cancel").mockImplementation(async () => {
        turns.mockResolvedValue([
          createTurn({
            status: "cancelled",
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              total_tokens: 0,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          }),
        ]);
      });
      const controller = new AbortController();
      const onAttemptAbort = vi.fn();
      const onAttemptDeadlineChanged = vi.fn();
      const result = fixture.harness.runAttempt({
        ...fixture.params,
        config: {
          ...fixture.params.config,
          ...(configured === undefined
            ? {}
            : { timeouts: { "plugin.agentsapi.startup": configured } }),
        },
        runId: "resumed-stalled-turn",
        timeoutMs: execution,
        onAttemptDeadlineChanged,
        abortSignal: controller.signal,
        onAttemptAbort,
      });
      try {
        const signal = await blocked.promise;
        expect(onAttemptDeadlineChanged).toHaveBeenCalledExactlyOnceWith(
          execution === MAX_TIMER_TIMEOUT_MS
            ? { kind: "unlimited" }
            : { kind: "bounded", deadlineAtMs: expect.any(Number) },
        );
        await vi.advanceTimersByTimeAsync(expected - 1);
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal.aborted).toBe(phase !== "active native work");
        if (phase === "active native work") {
          controller.abort();
        }
        expect(await result).toMatchObject({
          terminal:
            phase === "active native work"
              ? { kind: "aborted", source: "external" }
              : {
                  kind: "failed",
                  error: {
                    message: expect.stringContaining("Inspect the native session or use /reset"),
                  },
                },
          replayMetadata: {
            hadPotentialSideEffects: phase === "first event" || phase === "active native work",
          },
        });
        expect(cancel).toHaveBeenCalledTimes(
          phase === "first event" || phase === "active native work" ? 1 : 0,
        );
        expect(onAttemptAbort).toHaveBeenCalledTimes(phase === "active native work" ? 1 : 0);
        expect(await fixture.openStore().lookup(fixture.params.sessionId)).toEqual(saved);
        createSession.mockImplementation(healthySession);
        fixture.update.mockResolvedValue();
        await fixture.restart();
        await fixture.run({ runId: "recovered-native-turn" });
        expect(await fixture.openStore().lookup(fixture.params.sessionId)).toEqual(saved);
        expect(fixture.create).toHaveBeenCalledTimes(1);
      } finally {
        controller.abort();
        await result;
      }
    });
  },
);

it.each(
  [
    { progress: "session", event: "in_progress", successor: true },
    { progress: "current turn", event: "turn", successor: true },
    { progress: "prior turn only", event: "none", successor: true },
    { progress: "stale idle", event: "idle", successor: false },
    { progress: "stale session", event: "in_progress", successor: false },
    { progress: "stale action", event: "requires_action", successor: false },
    { progress: "idle then successor", event: "idle-then-turn", successor: true },
  ].flatMap(({ progress, event, successor }) =>
    [false, true].map((delayed) => ({ progress, event, successor, delayed })),
  ),
)(
  "counts only admitted progress while earlier history is pending: $progress (delayed receipt: $delayed)",
  async ({ event, successor, delayed }) => {
    await withPersistenceFixture("session-fixture", async (fixture) => {
      await fixture.run();
      const binding = await fixture.openStore().lookup(fixture.params.sessionId);
      await fixture.restart();
      fixture.message.mockClear();
      const actual =
        await vi.importActual<typeof import("./agentsapi-session.js")>("./agentsapi-session.js");
      createSession.mockImplementation(actual.createAgentsApiSession);
      const previous = createTurn({ id: "previous" });
      const stalled = !successor || event === "none";
      let visible = successor && event !== "idle-then-turn";
      const current = createTurn({
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      });
      const history = createDeferred<void>();
      const successorReady = createDeferred<void>();
      const sent = createDeferred<void>();
      const stream = createDeferred<AbortSignal>();
      const client = AgentsApiClient.prototype;
      const cancel = vi.spyOn(client, "cancel").mockResolvedValue();
      vi.spyOn(client, "turns").mockImplementation(async (_id, signal, after, latest) => {
        if (after) {
          if (!visible) {
            return cancel.mock.calls.length
              ? [createTurn({ status: "cancelled", usage: current.usage })]
              : [];
          }
          return [current];
        }
        if (!latest) {
          await history.promise;
          signal.throwIfAborted();
        }
        return [previous];
      });
      vi.spyOn(client, "items").mockResolvedValue(
        !successor
          ? []
          : [
              { id: "input", type: "message", role: "user", turn_id: current.id },
              {
                id: "answer",
                type: "message",
                role: "assistant",
                turn_id: current.id,
                status: "completed",
                phase: "final_answer",
                content: [{ type: "output_text", text: "Completed" }],
              },
            ],
      );
      const receipt = createDeferred<void>();
      fixture.message.mockImplementation(async () => {
        sent.resolve();
        if (delayed) {
          await receipt.promise;
        }
      });
      vi.spyOn(client, "subscribe").mockImplementation(async (_id, signal) =>
        (async function* () {
          await sent.promise;
          stream.resolve(signal);
          yield { type: "agent.session.turn.completed", turn_id: previous.id };
          if (event === "idle-then-turn") {
            yield { type: "agent.session.idle" };
            await successorReady.promise;
            visible = true;
          }
          if (event === "turn" || event === "idle-then-turn") {
            yield { type: "agent.session.turn.in_progress", turn_id: current.id };
          } else if (event !== "none") {
            yield { type: "agent.session." + event };
          }
          await history.promise;
          signal.throwIfAborted();
          yield { type: "agent.session.idle" };
        })(),
      );
      const onRunProgress = vi.fn();
      const controller = new AbortController();
      const result = fixture.harness.runAttempt({
        ...fixture.params,
        runId: "resumed-with-history",
        abortSignal: controller.signal,
        timeoutMs: 60_000,
        config: { timeouts: { "plugin.agentsapi.startup": 10_000 } },
        onRunProgress,
      });
      try {
        const signal = await stream.promise;
        await vi.advanceTimersByTimeAsync(500);
        successorReady.resolve();
        await vi.advanceTimersByTimeAsync(9_499);
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal.aborted).toBe(stalled);
        await vi.advanceTimersByTimeAsync(2_000);
        if (delayed) {
          expect(cancel).not.toHaveBeenCalled();
        }
        receipt.resolve();
        await vi.advanceTimersByTimeAsync(3_000);
        expect(onRunProgress).not.toHaveBeenCalled();
        history.resolve();
        const outcome = await result;
        if (stalled) {
          expect(outcome).toMatchObject({
            terminal: {
              kind: "failed",
              error: { message: expect.stringContaining("startup stalled for 10 seconds") },
            },
          });
          expect(outcome.assistantTexts).toEqual([]);
        } else {
          expect(outcome).toMatchObject({ terminal: { kind: "ok" } });
          expect(outcome.assistantTexts).toEqual(["Completed"]);
        }
        expect(outcome.replayMetadata).toEqual({
          hadPotentialSideEffects: true,
          replaySafe: false,
        });
        expect(cancel).toHaveBeenCalledTimes(stalled ? 1 : 0);
        expect(fixture.message).toHaveBeenCalledOnce();
        expect(fixture.create).toHaveBeenCalledOnce();
        expect(await fixture.openStore().lookup(fixture.params.sessionId)).toEqual(binding);
      } finally {
        controller.abort();
        successorReady.resolve();
        receipt.resolve();
        history.resolve();
        await result;
      }
    });
  },
);

it.each([false, true].flatMap((joined) => [false, true].map((progress) => ({ joined, progress }))))(
  "uses current work discovered by recovery polling after a stale idle (joined=$joined, progress=$progress)",
  async ({ joined, progress }) => {
    await withPersistenceFixture("session-fixture", async (fixture) => {
      await fixture.run();
      await fixture.restart();
      fixture.message.mockClear();
      const actual =
        await vi.importActual<typeof import("./agentsapi-session.js")>("./agentsapi-session.js");
      createSession.mockImplementation(actual.createAgentsApiSession);
      const client = AgentsApiClient.prototype;
      const previous = createTurn({ id: "previous" });
      const active = createTurn({ status: "in_progress", completed_at: null });
      const done = createTurn({
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      });
      const sent = createDeferred<void>();
      const idle = createDeferred<void>();
      const poll = createDeferred<void>();
      let polling = false;
      let visible = false;
      let finished = false;
      const cancel = vi.spyOn(client, "cancel").mockImplementation(async () => {
        finished = true;
      });
      fixture.message.mockImplementation(async () => {
        sent.resolve();
      });
      vi.spyOn(client, "turns").mockImplementation(async (_id, _signal, after, latest) => {
        if (latest) {
          return [joined ? active : previous];
        }
        if (!after) {
          return joined ? [previous, active] : [previous];
        }
        if (finished) {
          return [done];
        }
        if (polling) {
          poll.resolve();
        }
        return joined || visible ? [active] : [];
      });
      vi.spyOn(client, "items").mockImplementation(async () => {
        const items: Awaited<ReturnType<AgentsApiClient["items"]>> = [];
        if (joined) {
          items.push({ id: "old", type: "message", role: "user", turn_id: active.id });
        }
        if (visible) {
          items.push({ id: "new", type: "message", role: "user", turn_id: active.id });
        }
        if (visible && finished) {
          items.push({
            id: "answer",
            type: "message",
            role: "assistant",
            phase: "final_answer",
            status: "completed",
            turn_id: done.id,
            content: [{ type: "output_text", text: "Completed" }],
          });
        }
        return items;
      });
      fixture.session.mockImplementation(async () =>
        createHostedSession(finished ? "idle" : "in_progress"),
      );
      const stream = createDeferred<AbortSignal>();
      vi.spyOn(client, "subscribe").mockImplementation(async (_id, signal) =>
        (async function* () {
          await sent.promise;
          stream.resolve(signal);
          yield { type: "agent.session.idle" };
          if (!signal.aborted) {
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          }
        })(),
      );
      const stop = new AbortController();
      const result = fixture.harness.runAttempt({
        ...fixture.params,
        runId: "poll-after-idle",
        timeoutMs: 60_000,
        config: { timeouts: { "plugin.agentsapi.startup": 2_500 } },
        abortSignal: stop.signal,
        onRunProgress: ({ reason }) => {
          if (reason === "agent.session.idle") {
            idle.resolve();
          }
        },
      });
      try {
        const signal = await stream.promise;
        await idle.promise;
        await vi.advanceTimersByTimeAsync(500);
        polling = true;
        visible = progress;
        await vi.advanceTimersByTimeAsync(1_000);
        await poll.promise;
        await vi.advanceTimersByTimeAsync(999);
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal.aborted).toBe(!progress);
        finished = true;
        await vi.advanceTimersByTimeAsync(1_000);
        const outcome = await result;
        expect(outcome).toMatchObject({
          terminal: progress
            ? { kind: "ok" }
            : {
                kind: "failed",
                error: { message: expect.stringContaining("startup stalled for 2.5 seconds") },
              },
        });
        expect(outcome.assistantTexts).toEqual(progress ? ["Completed"] : []);
        expect(cancel).toHaveBeenCalledTimes(progress ? 0 : 1);
        expect(fixture.message).toHaveBeenCalledOnce();
        expect(fixture.create).toHaveBeenCalledOnce();
      } finally {
        finished = true;
        stop.abort();
        await result;
      }
    });
  },
);
