import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import timers from "node:timers/promises";
import {
  queueAgentHarnessMessage,
  type AgentHarnessAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { onInternalSessionTranscriptUpdate } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  createMockPluginRegistry,
  initializeGlobalHookRunner,
  loadUserTurnTranscriptRecorderFactoryForTest,
  resetGlobalHookRunner,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { createSessionTurnHistory } from "openclaw/plugin-sdk/session-transcript-runtime";
import { useSessionStoreTempDirs } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { awaitGateBeforeSettlement, withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { makeUserMessage } from "../test-support/message-fixtures.test-support.js";
import { runAgentsApiAttempt, type AgentsApiPromptHistories } from "./agentsapi-attempt.js";
import { createAttemptParams } from "./agentsapi-attempt.test-helpers.js";
import type { AgentsApiBinding } from "./agentsapi-bindings.js";
import { AgentsApiClient, type AgentsApiItem } from "./agentsapi-client.js";
import { AgentsApiMessageProjection } from "./agentsapi-messages.js";
import { recordAgentsApiNativeToolTranscript } from "./agentsapi-transcript.js";
import { createHostedSession, createTurn } from "./agentsapi.test-support.js";

const { createSession, registerRun } = vi.hoisted(() => ({
  createSession: vi.fn<typeof import("./agentsapi-session.js").createAgentsApiSession>(),
  registerRun:
    vi.fn<typeof import("openclaw/plugin-sdk/agent-harness-runtime").setActiveEmbeddedRun>(),
}));

vi.mock("./agentsapi-session.js", () => ({ createAgentsApiSession: createSession }));
vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>();
  return {
    ...actual,
    setActiveEmbeddedRun: (...args: Parameters<typeof actual.setActiveEmbeddedRun>) => {
      registerRun(...args);
      return actual.setActiveEmbeddedRun(...args);
    },
  };
});

const tempDirs = useSessionStoreTempDirs(afterAll, "agentsapi-completed-reply-");
const readItems = vi.fn<AgentsApiClient["items"]>();
const readTurn = vi.fn<AgentsApiClient["turn"]>();
const promptText = "Create an output file and summarize the result.";
const steeringText = "Use the updated result.";
const answerText = "The completed answer.";
const replyKey = "agentsapi:session-fixture:turn-fixture";
type SessionOptions = Parameters<typeof createSession>[0];
type AttemptFixture = Awaited<ReturnType<typeof createAttempt>>;
type History = Parameters<NonNullable<SessionOptions["onReconcileHistory"]>>[0];

function completedSession(
  options: SessionOptions,
  turn = completedTurn,
  item = completedItem,
  reconciliation?: {
    items?: AgentsApiItem[];
    history?: History;
  },
) {
  return {
    isAvailable: () => false,
    isSettled: () => true,
    wasSubmitted: () => true,
    queueMessage: async () => {},
    readUsageTurns: async () => [turn],
    run: async () => {
      options.onSettled?.();
      if (reconciliation?.history) {
        await options.onReconcileHistory?.(reconciliation.history);
      }
      await options.onReconcile?.(turn, reconciliation?.items ?? [item]);
      return { turn, cancelled: false, terminatedByTool: false };
    },
    close: async () => {},
    reconcileAfterClose: async () => {
      await options.onReconcile?.(turn, [item]);
      return turn;
    },
  };
}

beforeEach(() => {
  vi.spyOn(AgentsApiClient.prototype, "create").mockResolvedValue("session-fixture");
  readItems.mockReset().mockResolvedValue([completedItem]);
  readTurn.mockReset().mockResolvedValue(completedTurn);
  vi.spyOn(AgentsApiClient.prototype, "items").mockImplementation(readItems);
  vi.spyOn(AgentsApiClient.prototype, "turn").mockImplementation(readTurn);
  vi.spyOn(AgentsApiClient.prototype, "session").mockResolvedValue(hostedSession);
  createSession.mockImplementation(completedSession);
});

async function whileRunning(
  fixture: AttemptFixture,
  { failure, signal }: { failure?: Error; signal?: AbortSignal },
  run: (
    handle: Parameters<typeof registerRun>[1],
    attempt: ReturnType<AttemptFixture["run"]>,
  ) => Promise<void>,
) {
  const started = createDeferred<void>();
  const finish = createDeferred<void>();
  createSession.mockImplementationOnce((options) => ({
    ...completedSession(options),
    isAvailable: () => true,
    isSettled: () => false,
    queueMessage: async (_text, persistInput) => {
      await persistInput?.();
    },
    readUsageTurns: async () => (failure ? [] : [completedTurn]),
    reconcileAfterClose: async () => (failure ? undefined : completedTurn),
    run: async (_text, persistInput, onSubmitted) => {
      await persistInput();
      onSubmitted();
      started.resolve();
      await finish.promise;
      if (failure) {
        throw failure;
      }
      options.onSettled?.();
      return { turn: completedTurn, cancelled: false, terminatedByTool: false };
    },
  }));
  const attempt = fixture.run();
  try {
    const nativeStart = awaitGateBeforeSettlement(
      started.promise,
      attempt,
      "Attempt settled before native start",
    );
    await (signal ? withinTest(nativeStart, signal) : nativeStart);
    const handle = registerRun.mock.calls.at(-1)?.[1];
    assert(handle, "Expected the registered Agents API run");
    await run(handle, attempt);
  } finally {
    finish.resolve();
    await attempt;
  }
  return attempt;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  createSession.mockReset();
  registerRun.mockReset();
  resetGlobalHookRunner();
  clearRuntimeConfigSnapshot();
});

it("rejects unexpected remote functions before Gateway execution when forwarding is disabled", async () => {
  const fixture = await createAttempt({ forwarding: { gatewayTools: false, mcpServers: false } });
  fixture.params.disableTools = false;
  const construct = vi.spyOn(fixture.params.hostCapabilities, "createToolSurfaceAsync");
  const beforeTool = vi.spyOn(fixture.params.hostCapabilities, "runBeforeToolCall");
  const close = vi.fn(async () => {});
  createSession.mockImplementationOnce((options) => ({
    ...completedSession(options),
    close,
    run: async () => {
      await options.executeFunction!({
        type: "function_call",
        turn_id: completedTurn.id,
        call_id: "unexpected-call",
        name: "memory_search",
        arguments: { query: "must not execute" },
      });
      throw new Error("A disabled Gateway callback must not return normally");
    },
  }));
  const result = await fixture.run();
  expect(result.terminal).toMatchObject({
    kind: "failed",
    error: expect.objectContaining({
      message:
        "Agents API Gateway tool forwarding is disabled; refusing remote function call: memory_search",
    }),
  });
  expect(construct).not.toHaveBeenCalled();
  expect(beforeTool).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

const savedAnswer = expect.objectContaining({
  role: "assistant",
  content: [{ type: "text", text: answerText }],
  idempotencyKey: `${replyKey}:answer-fixture:answer`,
});

describe("Agents API completed reply settlement", () => {
  it.each([
    { usage: undefined, settlement: undefined, elapsed: 0, limit: 5_000, outcome: "pending" },
    { usage: 120_000, settlement: undefined, elapsed: 0, limit: 28_000, outcome: "pending" },
    { usage: 120_000, settlement: undefined, elapsed: 0, limit: 21_000, outcome: "slow-output" },
    { usage: 120_000, settlement: 8_000, elapsed: 5_000, limit: 1_500, outcome: "pending" },
    { usage: 120_000, settlement: 95_000, elapsed: 30_000, limit: 63_000, outcome: "pending" },
    { usage: 1_250, settlement: 60_000, elapsed: 3_000, limit: 1_250, outcome: "pending" },
    { usage: 120_000, settlement: 8_000, elapsed: 5_000, limit: 1_500, outcome: "cleanup" },
    { outcome: "first", cancelAt: 100, limit: 250 },
    { outcome: "partial", cancelAt: 600, limit: 750 },
    { outcome: "read-error", cancelAt: 600, limit: 750 },
    { outcome: "pending", usage: 120_000, cancelAt: 1_249, limit: 28_000 },
    { outcome: "pending", usage: 1_250, settlement: 60_000, cancelAt: 1_249, limit: 1_250 },
    {
      outcome: "pending",
      usage: 120_000,
      settlement: 8_000,
      elapsed: 5_000,
      cancelAt: 1_249,
      limit: 1_500,
    },
    { usage: 1_250, settlement: 60_000, elapsed: 0, limit: 1_250, outcome: "late" },
    { usage: 120_000, settlement: 8_000, elapsed: 0, limit: 0, outcome: "cancel-items" },
    { usage: 120_000, settlement: 8_000, elapsed: 0, limit: 0, outcome: "cancel-artifacts" },
    { usage: 120_000, settlement: undefined, elapsed: 0, limit: 500, outcome: "ready" },
  ])(
    "settles usage ($outcome, usage=$usage, settlement=$settlement, elapsed=$elapsed, cancelAt=$cancelAt)",
    async ({ usage, settlement, elapsed = 0, limit, outcome, cancelAt }) => {
      const fixture = await createAttempt();
      const reportOutputTokens = vi.fn();
      fixture.params.hostCapabilities = { ...fixture.params.hostCapabilities, reportOutputTokens };
      fixture.params.config = {
        timeouts: {
          ...(usage === undefined ? {} : { "plugin.agentsapi.usage-read": usage }),
          ...(settlement === undefined ? {} : { "plugin.agentsapi.settlement": settlement }),
        },
      };
      const cancelledDuringOutput = outcome === "cancel-items" || outcome === "cancel-artifacts";
      const actual =
        await vi.importActual<typeof import("./agentsapi-session.js")>("./agentsapi-session.js");
      vi.spyOn(timers, "setTimeout").mockImplementation(async (ms, value, options) => {
        await sleepWithAbort(ms ?? 1, options?.signal, { ref: options?.ref });
        return value;
      });
      syncBuiltinESMExports();
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
      vi.spyOn(AgentsApiClient.prototype, "artifacts").mockImplementation(
        async (_id, _turn, signal) => {
          if (outcome === "cancel-artifacts") {
            fixture.controller.abort();
          }
          if (outcome === "slow-output") {
            vi.advanceTimersByTime(7_000);
          }
          signal.throwIfAborted();
          return [];
        },
      );
      const late = createDeferred<void>();
      const submitted = createDeferred<void>();
      const submit = vi.fn(async () => submitted.resolve());
      const reading = createDeferred<AbortSignal>();
      let outputSignal: AbortSignal | undefined;
      const turn = outcome === "cleanup" ? createTurn({ status: "failed" }) : completedTurn;
      const counters = {
        input_tokens: 11,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 3,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 14,
      };
      const measured = createTurn({ id: "turn-earlier", usage: counters });
      let polls = 0;
      let usageSignal: AbortSignal | undefined;
      createSession.mockImplementationOnce((options) => {
        vi.spyOn(options.client, "message").mockImplementation(submit);
        vi.spyOn(options.client, "turns").mockImplementation(
          async (_id, _signal, _after, latest) =>
            latest ? [] : [createTurn({ id: measured.id }), turn],
        );
        readItems.mockImplementation(async (_id, turnId, signal) => {
          if (turnId === turn.id) {
            outputSignal = signal;
          }
          if (outcome === "cancel-items" && turnId === turn.id) {
            fixture.controller.abort();
            signal.throwIfAborted();
          }
          return [{ id: "input", type: "message", role: "user", turn_id: turn.id }, completedItem];
        });
        vi.spyOn(options.client, "subscribe").mockImplementation(async (_id, signal) =>
          (async function* () {
            await submitted.promise;
            yield { type: "agent.session.idle" };
            if (!signal.aborted) {
              await new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), { once: true });
              });
            }
          })(),
        );
        vi.spyOn(options.cleanupClient, "turns").mockImplementation(async (_id, signal) => {
          if (usageSignal && signal !== usageSignal) {
            return [turn];
          }
          usageSignal = signal;
          reading.resolve(signal);
          polls++;
          if (cancelledDuringOutput) {
            return [measured, { ...turn, usage: counters }];
          }
          if (
            outcome === "first" ||
            (polls === 2 && (outcome === "partial" || outcome === "read-error"))
          ) {
            await sleepWithAbort(250, signal);
            if (outcome === "read-error") {
              throw new Error("Accounting unavailable");
            }
            return outcome === "first"
              ? [measured, { ...turn, usage: counters }]
              : [{ ...turn, usage: counters }];
          }
          if (polls === 1) {
            return [measured, turn];
          }
          if (polls === 2) {
            return outcome === "ready"
              ? [{ ...turn, usage: counters }]
              : [createTurn({ id: measured.id }), turn];
          }
          if (outcome === "late") {
            await late.promise;
            return [{ ...turn, usage: counters }];
          }
          return new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("Usage read aborted")), {
              once: true,
            });
          });
        });
        return actual.createAgentsApiSession({
          ...options,
          onSettled: () => {
            options.onSettled?.();
            vi.advanceTimersByTime(elapsed);
          },
        });
      });
      const attempt = fixture.run();
      if (cancelledDuringOutput) {
        const result = await attempt;
        expect(result.terminal).toEqual({ kind: "aborted", source: "external" });
        expect(result.attemptUsage).toMatchObject({ input: 22, output: 6, total: 28 });
        expect(reportOutputTokens.mock.calls).toEqual([[6]]);
        expect(submit).toHaveBeenCalledOnce();
        expect(polls).toBe(1);
        return;
      }
      const signal = await awaitGateBeforeSettlement(reading.promise, attempt, "No usage request");
      try {
        const expectedPolls =
          outcome === "first" ? 1 : ["ready", "partial", "read-error"].includes(outcome) ? 2 : 3;
        if (cancelAt !== undefined) {
          await vi.advanceTimersByTimeAsync(cancelAt);
          expect(polls).toBe(expectedPolls);
          fixture.controller.abort();
          expect(outputSignal?.aborted).toBe(true);
        }
        await vi.advanceTimersByTimeAsync(limit - (cancelAt ?? 0) - 1);
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        if (outcome === "late") {
          expect(reportOutputTokens.mock.calls).toEqual([[3]]);
          late.resolve();
        }
        if (outcome === "ready") {
          await vi.advanceTimersByTimeAsync(500);
        }
        expect(signal.aborted).toBe(
          ["pending", "cleanup", "slow-output", "late"].includes(outcome),
        );
        const result = await attempt;
        const complete = ["first", "partial", "ready"].includes(outcome);
        expect(polls).toBe(expectedPolls);
        expect(submit).toHaveBeenCalledOnce();
        if (cancelAt !== undefined) {
          expect(result.terminal).toEqual({ kind: "aborted", source: "external" });
          expect(result.assistantTexts).toEqual([]);
          expect(fixture.onPartialReply).not.toHaveBeenCalled();
        } else if (outcome === "cleanup") {
          expect(result.terminal).toMatchObject({ kind: "failed", source: "prompt" });
        } else {
          expect(result.terminal).toEqual({ kind: "ok" });
          expect(result.assistantTexts).toEqual([answerText]);
          expect(result.messagesSnapshot).toContainEqual(savedAnswer);
          expect(result.currentAttemptCompletedAssistant).toMatchObject({
            usage: { output: complete ? 6 : 3 },
          });
        }
        expect(reportOutputTokens.mock.calls).toEqual([[complete ? 6 : 3]]);
        expect(result.attemptUsage).toMatchObject(
          complete ? { input: 22, output: 6, total: 28 } : { input: 11, output: 3, total: 14 },
        );
      } finally {
        late.resolve();
        if (!signal.aborted) {
          await vi.advanceTimersByTimeAsync(120_000);
        }
        await attempt;
      }
    },
  );

  it("preserves native tool ownership when another run reconciles prior turns", async () => {
    const fixture = await createAttempt();
    allowFollowup();
    const command: AgentsApiItem = {
      id: "native-command",
      type: "command_execution",
      turn_id: completedTurn.id,
      status: "completed",
      command: "printf replay-proof",
      cwd: "/workspace",
      exit_code: 0,
      output: "replay-proof",
    };
    createSession.mockImplementationOnce((options) =>
      completedSession(options, completedTurn, completedItem, { items: [command, completedItem] }),
    );
    readItems.mockResolvedValue([command, completedItem]);
    expect((await fixture.run()).terminal).toEqual({ kind: "ok" });
    const nativeRows = (await fixture.messages()).filter(isNativeCommand);
    expect(nativeRows).toHaveLength(2);
    expect(nativeRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "assistant", __openclaw: { runId: "run-fixture" } }),
        expect.objectContaining({
          role: "toolResult",
          __openclaw: expect.objectContaining({ runId: "run-fixture" }),
        }),
      ]),
    );
    fixture.completeNext("next-openclaw-run", "Follow-up completed.", [
      { turn: completedTurn, items: [command, completedItem] },
    ]);
    const result = await fixture.run();
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(result.assistantTexts).toEqual(["Follow-up completed."]);
    const messages = await fixture.messages();
    expect(messages.filter(isNativeCommand)).toEqual(nativeRows);
    expect(messages.at(-1)).toMatchObject({ __openclaw: { runId: "next-openclaw-run" } });
  });

  it("keeps a stopped command's first saved result when a later turn reads it back", async () => {
    const fixture = await createAttempt();
    const command: AgentsApiItem = {
      id: "command-stopped",
      type: "command_execution",
      turn_id: completedTurn.id,
      status: "incomplete",
      command: "sleep 60",
      cwd: "/workspace",
    };
    const save = async (options: { enclosingStatus?: string; capturedOutput?: string }) => {
      await recordAgentsApiNativeToolTranscript(
        fixture.params,
        createSessionTurnHistory(fixture.target),
        "session-fixture",
        completedTurn.id,
        command,
        () => {},
        Date.now,
        options,
      );
      return await fixture.messages();
    };
    const saved = await save({ capturedOutput: "partial output" });
    expect(saved).toHaveLength(2);
    expect(await save({ enclosingStatus: "cancelled" })).toEqual(saved);
  });

  it("saves a silent command after a reconnect once the saved record confirms it", async () => {
    const fixture = await createAttempt();
    const projection = new AgentsApiMessageProjection(
      fixture.params,
      createSessionTurnHistory(fixture.target),
      "session-fixture",
      () => {},
      () => {},
    );
    const command: AgentsApiItem = {
      id: "command-silent",
      type: "command_execution",
      turn_id: completedTurn.id,
      status: "in_progress",
      command: "sleep 60",
      cwd: "/workspace",
      output: null,
    };
    await projection.reconcile({ ...completedTurn, status: "in_progress" }, [command]);
    await projection.observe({
      type: "agent.session.turn.item.done",
      item: { ...command, status: "completed", exit_code: 0 },
    });
    await projection.reconcile({ ...completedTurn, status: "in_progress" }, [
      { ...command, status: "completed", exit_code: 0 },
    ]);
    expect((await fixture.messages()).at(-1)).toMatchObject({ role: "toolResult" });
  });

  it("saves the whole output after a reconnect when the finished event carries none", async () => {
    const fixture = await createAttempt();
    const projection = new AgentsApiMessageProjection(
      fixture.params,
      createSessionTurnHistory(fixture.target),
      "session-fixture",
      () => {},
      () => {},
    );
    const command: AgentsApiItem = {
      id: "command-recovered",
      type: "command_execution",
      turn_id: completedTurn.id,
      status: "in_progress",
      command: "build",
      cwd: "/workspace",
      output: "building",
    };
    await projection.reconcile({ ...completedTurn, status: "in_progress" }, [command]);
    await projection.observe({
      type: "agent.session.turn.item.done",
      item: { ...command, status: "completed", exit_code: 0, output: undefined },
    });
    await projection.reconcile(completedTurn, [
      { ...command, status: "completed", exit_code: 0, output: "building\nsuccess" },
    ]);
    const results = (await fixture.messages()).filter(({ role }) => role === "toolResult");
    expect(results).toMatchObject([{ content: [{ type: "text", text: "building\nsuccess" }] }]);
  });

  it("saves output that only arrived after a reconnect", async () => {
    const fixture = await createAttempt();
    const projection = new AgentsApiMessageProjection(
      fixture.params,
      createSessionTurnHistory(fixture.target),
      "session-fixture",
      () => {},
      () => {},
    );
    const command: AgentsApiItem = {
      id: "command-late-output",
      type: "command_execution",
      turn_id: completedTurn.id,
      status: "in_progress",
      command: "build",
      cwd: "/workspace",
      output: null,
    };
    await projection.reconcile({ ...completedTurn, status: "in_progress" }, [command]);
    await projection.observe({
      type: "agent.output.command_execution_output.delta",
      turn_id: completedTurn.id,
      item_id: command.id,
      delta: "success",
    });
    await projection.observe({
      type: "agent.session.turn.item.done",
      item: { ...command, status: "completed", exit_code: 0 },
    });
    await projection.reconcile(completedTurn, [
      { ...command, status: "completed", exit_code: 0, output: "building\nsuccess" },
    ]);
    const results = (await fixture.messages()).filter(({ role }) => role === "toolResult");
    expect(results).toMatchObject([{ content: [{ type: "text", text: "building\nsuccess" }] }]);
  });

  it("keeps a message sent during the save below the finished command", async () => {
    const fixture = await createAttempt();
    const history = createSessionTurnHistory(fixture.target);
    let savedBeforeMessage: Promise<string[]> | undefined;
    const projection = new AgentsApiMessageProjection(
      fixture.params,
      {
        ...history,
        append: (...args) => {
          const saved = history.append(...args);
          savedBeforeMessage ??= new Promise((resolve, reject) => {
            history
              .user(async () => resolve((await fixture.messages()).map(({ role }) => role)))
              .catch(reject);
          });
          return saved;
        },
      },
      "session-fixture",
      () => {},
      () => {},
    );
    await projection.observe({
      type: "agent.session.turn.item.done",
      item: {
        id: "command-pair",
        type: "command_execution",
        turn_id: completedTurn.id,
        status: "completed",
        command: "build",
        cwd: "/workspace",
        exit_code: 0,
        output: "success",
      },
    });
    expect((await savedBeforeMessage)?.slice(-2)).toEqual(["assistant", "toolResult"]);
  });

  it("publishes exact committed item identities without acquiring a newer preview", async () => {
    const fixture = await createAttempt();
    const events = vi.fn<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>();
    const history = createSessionTurnHistory({ ...fixture.target, runId: fixture.params.runId });
    const appending = createDeferred<void>();
    const release = createDeferred<void>();
    const projection = new AgentsApiMessageProjection(
      fixture.params,
      {
        ...history,
        append: async (...args) => {
          appending.resolve();
          await release.promise;
          return history.append(...args);
        },
      },
      "session-fixture",
      events,
      () => {},
    );
    const publish = vi.fn<Parameters<typeof onInternalSessionTranscriptUpdate>[0]>();
    const unsubscribe = onInternalSessionTranscriptUpdate(publish);
    const completion = projection.commit(completedTurn, [completedItem]);
    try {
      await appending.promise;
      await projection.observe({
        type: "agent.session.turn.item.added",
        item: {
          ...completedItem,
          id: "newer-preview",
          status: "in_progress",
          content: [{ type: "output_text", text: "Still working." }],
        },
      });
      expect(events.mock.lastCall?.[0]).toMatchObject({
        stream: "assistant",
        data: {
          itemId: `${replyKey}:newer-preview`,
          text: "Still working.",
        },
      });
      release.resolve();
      await completion;

      const manager = await SessionManager.openAsync(fixture.target, fixture.params.workspaceDir);
      const saved = manager.getBranch().find((entry) => entry.type === "message");
      assert(saved?.type === "message");
      expect(saved.message).toMatchObject({ __openclaw: { runId: fixture.params.runId } });
      expect(publish.mock.calls).toEqual([
        [
          expect.objectContaining({
            message: saved.message,
            messageId: saved.id,
            anchor: expect.objectContaining({ entryId: saved.id, displaySeq: 1 }),
            assistantItemIds: [`${replyKey}:answer-fixture`],
          }),
        ],
        [
          expect.objectContaining({
            message: expect.objectContaining({ openclawDisplayContent: [], stopReason: "stop" }),
            runId: fixture.params.runId,
            assistantItemIds: [`${replyKey}:answer-fixture`, `${replyKey}:reply`],
          }),
        ],
      ]);
      expect(events.mock.lastCall?.[0]).toMatchObject({
        stream: "assistant",
        data: {
          itemId: `${replyKey}:reply`,
          text: answerText,
        },
      });
    } finally {
      unsubscribe();
      release.resolve();
      await completion;
    }
  });

  it.each(["current", "cancelled", "revoked"] as const)(
    "settles the completed reply after artifact failure with %s custody",
    async (interruption) => {
      const fixture = await createAttempt();
      const failure = new Error(`fixture attempt ${interruption}`);
      vi.spyOn(AgentsApiClient.prototype, "artifacts").mockImplementation(async () => {
        if (interruption === "cancelled") {
          fixture.controller.abort(failure);
        } else if (interruption === "revoked") {
          fixture.revoke(failure);
        }
        throw failure;
      });

      const result = await fixture.run();

      expect(result).toHaveProperty(
        "terminal",
        interruption === "cancelled"
          ? { kind: "aborted", source: "external" }
          : { kind: "failed", source: "prompt", error: failure },
      );
      const persisted = await fixture.messages();
      expect(persisted).toEqual([savedAnswer]);
      if (interruption !== "current") {
        expect(result.assistantTexts).toEqual([]);
        expect(fixture.onPartialReply).not.toHaveBeenCalled();
        return;
      }
      expect(result).toMatchObject({
        assistantTexts: [answerText],
        assistantTranscriptOwned: true,
        assistantTranscriptIdempotencyKey: replyKey,
        currentAttemptCompletedAssistant: {
          role: "assistant",
          content: [{ type: "text", text: answerText }],
          stopReason: "stop",
        },
      });
      expect(fixture.onPartialReply).toHaveBeenCalledExactlyOnceWith({ text: answerText });
      expect(result.messagesSnapshot).toEqual(persisted);
      expect(result.replayMetadata).toEqual({ hadPotentialSideEffects: true, replaySafe: false });
    },
  );
});

it("rejects attachment steering without committing its recorder", async () => {
  const fixture = await createAttempt({ forwarding: { gatewayTools: false, mcpServers: false } });
  const media = [{ url: "media://inbound/brief.pdf", contentType: "application/pdf" }];
  const prompt = "Read the attached brief.";
  const recorder = await fixture.recorder(prompt, "pdf-followup", media);
  allowFollowup();
  const result = await whileRunning(fixture, {}, async (handle) => {
    await expect(
      handle.queueMessage(prompt, { media, userTurnTranscriptRecorder: recorder }),
    ).rejects.toThrow("Agents API attachments require a separate turn");
    expect(recorder.hasPersisted()).toBe(false);
  });
  expect(result.terminal).toEqual({ kind: "ok" });
});

it.for(["same run", "new run", "reset binding", "cancelled", "revoked"] as const)(
  "handles %s after steering without widening retry prompt history",
  async (retryScope, { signal }) => {
    const fixture = await createAttempt();
    await SessionManager.open(fixture.target, fixture.params.workspaceDir).appendMessageAsync(
      makeUserMessage("Earlier request.", 1),
    );
    const foreground = await fixture.recorder(fixture.params.prompt, "foreground-user");
    await foreground.persistApproved();
    fixture.params.userTurnTranscriptRecorder = foreground;
    const steering = await fixture.recorder(steeringText, "steering-user");
    const histories: unknown[][] = [];
    const priorHistory = [userMessage("Earlier request.")];
    const admittedHistory = [...priorHistory, userMessage(promptText), userMessage(steeringText)];
    const promptHook = vi
      .fn()
      .mockImplementation((event: { messages: Array<{ content: unknown }> }) => {
        histories.push(structuredClone(event.messages));
        if (histories.length === 1) {
          event.messages[0]!.content = "Hook-only mutation.";
        }
        return { prependContext: `Attempt context ${histories.length}.` };
      });
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_prompt_build", handler: promptHook }]),
    );
    allowFollowup();
    const failure = new Error("fixture provider failure after accepted steering");
    const first = await whileRunning(fixture, { failure, signal }, async (handle, attempt) => {
      const confirmSteerTarget = steering.confirmSteerTargetRunIdForPersistence;
      assert(confirmSteerTarget);
      const confirmed = createDeferred<void>();
      vi.spyOn(steering, "confirmSteerTargetRunIdForPersistence").mockImplementation(
        (targetRunId) => {
          const confirmation = confirmSteerTarget.call(steering, targetRunId);
          confirmed.resolve(confirmation);
          return confirmation;
        },
      );
      expect(
        queueAgentHarnessMessage(fixture.params.sessionId, steeringText, {
          isInboundUserMessage: true,
          toolAuthorityFingerprint: handle.toolAuthorityFingerprint,
          waitForTranscriptCommit: true,
          userTurnTranscriptRecorder: steering,
        }),
      ).toBe(true);
      await withinTest(
        awaitGateBeforeSettlement(
          confirmed.promise,
          attempt,
          "Agents API attempt settled before steering confirmation",
        ),
        signal,
      );
    });
    expect(first.terminal).toEqual({ kind: "failed", source: "prompt", error: failure });
    expect(histories).toEqual([priorHistory]);
    expect(steering.getPersistedMessage?.()).toMatchObject({
      __openclaw: { steerTargetRunId: fixture.params.runId },
    });

    fixture.params.prompt = "Continue the current task from the existing transcript.";
    fixture.params.skipPreparedUserTurnMessage = true;
    const interruption = new Error(`fixture ${retryScope}`);
    if (retryScope === "new run") {
      fixture.params.runId = "another-run";
    } else if (retryScope === "reset binding") {
      fixture.resetBinding();
    } else if (retryScope === "cancelled") {
      fixture.controller.abort(interruption);
    } else if (retryScope === "revoked") {
      fixture.revoke(interruption);
    }
    const historyReads = vi.spyOn(SessionManager, "openModelContextAsync");
    if (retryScope === "cancelled" || retryScope === "revoked") {
      await expect(fixture.run()).rejects.toBe(interruption);
      expect(historyReads).not.toHaveBeenCalled();
      expect(createSession).toHaveBeenCalledTimes(1);
      return;
    }
    const retried = await fixture.run();

    expect(historyReads).toHaveBeenCalledTimes(retryScope === "same run" ? 0 : 1);
    expect(retried.terminal).toEqual({ kind: "ok" });
    expect(retried.assistantTexts).toEqual([answerText]);
    expect(histories[1]).toEqual(priorHistory);
    expect(promptHook).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ currentUserMessage: promptText }),
      expect.anything(),
    );
    expect(retried.messagesSnapshot).toEqual([...admittedHistory, savedAnswer]);

    fixture.completeNext("next-user-run");
    fixture.params.prompt = "Start the next request.";
    fixture.params.skipPreparedUserTurnMessage = false;
    const nextTurn = await fixture.recorder(fixture.params.prompt, "next-user");
    await nextTurn.persistApproved();
    fixture.params.userTurnTranscriptRecorder = nextTurn;
    expect((await fixture.run()).terminal).toEqual({ kind: "ok" });
    expect(histories[2]).toEqual([
      ...admittedHistory,
      expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: answerText }],
      }),
    ]);
  },
);
async function createAttempt(pluginConfig: unknown = {}) {
  const config = {};
  setRuntimeConfigSnapshot(config);
  const workspaceDir = tempDirs.make();
  const target = {
    agentId: "main",
    sessionId: "artifact-reply",
    sessionKey: "agent:main:artifact-reply",
    sessionEntry: undefined,
    storePath: path.join(workspaceDir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({
    ...target,
    entry: { sessionId: target.sessionId, updatedAt: Date.now() },
  });
  const controller = new AbortController();
  let revocation: Error | undefined;
  const assertCurrent = () => {
    if (revocation) {
      throw revocation;
    }
  };
  const onPartialReply = vi.fn<NonNullable<AgentHarnessAttemptParamsV2["onPartialReply"]>>();
  const promptHistories: AgentsApiPromptHistories = new WeakMap();
  let binding: AgentsApiBinding | undefined;
  const params = createAttemptParams({
    ...target,
    sessionTarget: target,
    sessionFile: path.join(workspaceDir, "session.jsonl"),
    workspaceDir,
    agentDir: workspaceDir,
    config,
    prompt: promptText,
    timeoutMs: 5_000,
    abortSignal: controller.signal,
    disableTools: true,
    hostCapabilities: {
      assertActive: assertCurrent,
      createToolSurfaceAsync: async () => [],
    },
    onPartialReply,
  });
  return {
    target,
    params,
    controller,
    onPartialReply,
    completeNext(runId: string, text = answerText, history?: History) {
      const turn = createTurn({ id: `turn-${runId}` });
      const item = {
        ...completedItem,
        id: `answer-${runId}`,
        turn_id: turn.id,
        content: [{ type: "output_text", text }],
      };
      params.runId = runId;
      readTurn.mockResolvedValue(turn);
      readItems.mockResolvedValue([item]);
      createSession.mockImplementationOnce((options) =>
        completedSession(options, turn, item, { history }),
      );
    },
    async recorder(
      text: string,
      idempotencyKey: string,
      media?: AgentHarnessAttemptParamsV2["media"],
    ) {
      const create = await loadUserTurnTranscriptRecorderFactoryForTest();
      return create({ target, input: { text, idempotencyKey, media } });
    },
    messages: async () =>
      (await SessionManager.openAsync(target, params.workspaceDir)).buildSessionContext().messages,
    resetBinding: () => {
      binding = undefined;
    },
    revoke: (error: Error) => {
      revocation = error;
    },
    run: () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      return runInHarnessToolAuthorityForTest(params, "agentsapi", (admitted) =>
        runAgentsApiAttempt(
          admitted,
          binding,
          async (next) => {
            binding = next;
          },
          assertCurrent,
          () => {},
          target,
          () => pluginConfig,
          promptHistories,
        ),
      );
    },
  };
}

const completedTurn = createTurn();

const completedItem: AgentsApiItem = {
  id: "answer-fixture",
  turn_id: completedTurn.id,
  type: "message",
  role: "assistant",
  phase: "final_answer",
  status: "completed",
  content: [{ type: "output_text", text: answerText }],
};

const hostedSession = createHostedSession();

function allowFollowup() {
  vi.spyOn(AgentsApiClient.prototype, "setReasoningEffort").mockResolvedValue();
  vi.spyOn(AgentsApiClient.prototype, "artifacts").mockResolvedValue([]);
}

function isNativeCommand(message: Awaited<ReturnType<AttemptFixture["messages"]>>[number]) {
  return "idempotencyKey" in message && String(message.idempotencyKey).includes("native-command");
}

function userMessage(content: string) {
  return expect.objectContaining({ role: "user", content });
}
