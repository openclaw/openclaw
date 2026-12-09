import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  isAgentRunRestartAbortReason,
} from "../../agents/run-termination.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  listSessionPendingInputs,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import * as pendingInputs from "../../config/sessions/session-accessor.pending-inputs.js";
import { readSessionQueuedInputPage } from "../../config/sessions/session-pending-input-history.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { captureGatewayRootWorkReleaseObserver } from "../../process/gateway-work-admission.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { abortSessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import {
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import {
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawAgentDatabasesAsync,
} from "../../state/openclaw-agent-db.js";
import type { QueuedFollowupReplyDelivery } from "../get-reply-options.types.js";
import { executeAgentTurn } from "./agent-runner-execution.js";
import { runMemoryFlushIfNeeded } from "./agent-runner-memory.js";
import { executeFollowupTurn } from "./followup-turn-execution.js";
import {
  admitFollowupRunLifecycle,
  enqueueFollowupRun,
  scheduleFollowupDrain,
  type FollowupRun,
} from "./queue.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import { createTypingController } from "./typing.js";

vi.mock("./agent-runner-execution.js", () => ({ executeAgentTurn: vi.fn() }));
// mock-isolation: Exercise real input custody with controlled maintenance failures, without loading provider compaction.
vi.mock("./agent-runner-memory.js", () => ({
  runMemoryFlushIfNeeded: vi.fn(),
}));

const fault = useSqliteWorkerFault([
  {
    name: "fail_second_source",
    match: /^insert into transcript_events\b/u,
    sql: `CREATE TEMP TRIGGER fail_second_source BEFORE INSERT ON main.transcript_events
      WHEN instr(NEW.event_json, 'second:user') > 0
      BEGIN SELECT RAISE(ABORT, 'injected second source failure'); END;`,
  },
  {
    name: "fail_handled_source",
    match: /^insert into transcript_events\b/u,
    sql: `CREATE TEMP TRIGGER fail_handled_source BEFORE INSERT ON main.transcript_events
      WHEN instr(NEW.event_json, 'edited:user') > 0
      BEGIN SELECT RAISE(ABORT, 'handled persistence unavailable'); END;`,
  },
]);

describe("followup queue durable input consumption", () => {
  const fixture = useTempSessionsFixture("openclaw-queue-pending-");
  let config: OpenClawConfig;
  let caseSequence = 0;
  let sessionKey = "";
  const sessionId = "queue-pending-session";
  const recorders: UserTurnTranscriptRecorder[] = [];
  const scope = () => ({ agentId: "main", sessionId, sessionKey, storePath: fixture.storePath() });

  beforeEach(async () => {
    config = { session: { store: fixture.storePath() } };
    setRuntimeConfigSnapshot(config);
    sessionKey = `agent:main:queue-pending-${++caseSequence}`;
    vi.mocked(executeAgentTurn).mockReset();
    vi.mocked(runMemoryFlushIfNeeded).mockReset();
    await upsertSessionEntryCore(scope(), { sessionId, updatedAt: 1 });
  });

  afterEach(async () => {
    resetGlobalHookRunner();
    clearFollowupQueue(sessionKey, "reset");
    for (const recorder of recorders.splice(0)) {
      recorder.finishPendingInput?.("interrupted", "failed");
    }
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    clearRuntimeConfigSnapshot();
  });

  const createStagedRun = async (runId: string) => {
    const beforeMessageWrite = vi.fn((params: { message: PersistedUserTurnMessage }) => ({
      ...params.message,
      content: `${runId} approved`,
    }));
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: `${runId} private source`, idempotencyKey: `${runId}:user` },
      target: { ...scope(), sessionEntry: undefined, config },
      beforeMessageWrite,
      updateMode: "none",
    });
    recorders.push(recorder);
    expect(await recorder.stageApproved?.({ runId, assertCurrent: () => {} })).toBe(true);
    const run = Object.assign(
      createQueueTestRun({ prompt: `${runId} approved`, messageId: runId }),
      {
        // A stale display projection must not undo the approval when sources combine.
        transcriptPrompt: `${runId} private source`,
        userTurnTranscriptRecorder: recorder,
        currentInboundContext: { text: `${runId} runtime context` },
        turnAdoptionLifecycle: { admission: "cancel-only", onAdopted: async () => {} },
      } satisfies Partial<FollowupRun>,
    );
    Object.assign(run.run, { agentId: "main", sessionKey, sessionId, config });
    return { run, beforeMessageWrite };
  };

  const persistQueuedRun = async (run: FollowupRun) => {
    const recorder = run.userTurnTranscriptRecorder;
    assert(recorder?.withPendingInput, "queued turn is missing its transcript owner");
    return await recorder.withPendingInput(() => recorder.persistApproved());
  };

  const enqueue = (...runs: FollowupRun[]) => {
    for (const run of runs) {
      expect(enqueueFollowupRun(sessionKey, run, { mode: "collect", debounceMs: 0 })).toBe(true);
    }
  };
  const drain = async (consume = async (_run: FollowupRun, _index: number) => {}) => {
    const calls: FollowupRun[] = [];
    const failures: unknown[] = [];
    scheduleFollowupDrain(sessionKey, async (run) => {
      calls.push(run);
      try {
        await consume(run, calls.length - 1);
      } catch (error) {
        failures.push(error);
      }
    });
    await vi.waitFor(() => expect(getExistingFollowupQueue(sessionKey)).toBeUndefined());
    expect(failures).toEqual([]);
    return calls;
  };
  const loadMessages = async () =>
    (await loadTranscriptEvents(scope()))
      .filter(isRecord)
      .filter((event) => event.type === "message");
  const expectWrites = (...sources: Awaited<ReturnType<typeof createStagedRun>>[]) => {
    for (const { beforeMessageWrite } of sources) {
      expect(beforeMessageWrite).toHaveBeenCalledOnce();
    }
  };
  const pending = () => listSessionPendingInputs(scope());
  const pair = async () =>
    [await createStagedRun("first"), await createStagedRun("second")] as const;
  const collected = (...texts: string[]) =>
    `[Queued messages while agent was busy]\n\n${texts.map((text, i) => `---\nQueued #${i + 1}\n${text}`).join("\n\n")}`;

  it("rejects a different run ID when reattaching a relinquished native queued input", async () => {
    const message = {
      role: "user",
      content: "Retain the original accepted native run identity.",
      idempotencyKey: "native-run-identity:user",
      timestamp: 1,
    } satisfies PersistedUserTurnMessage;
    const receipts: pendingInputs.SessionPendingInputReceipt[] = [];
    try {
      const original = await pendingInputs.stageSessionPendingInput(scope(), {
        runId: "native-original",
        message,
        assertCurrent() {},
      });
      assert(original, "Expected the original native receipt");
      receipts.push(original);
      original.relinquish();
      await original.settled?.();
      await expect(
        pendingInputs
          .stageSessionPendingInput(scope(), {
            runId: "native-different",
            message,
            reattachInputId: original.inputId,
            assertCurrent() {},
          })
          .then((receipt) => {
            if (receipt) {
              receipts.push(receipt);
            }
            return receipt;
          }),
      ).rejects.toThrow("Pending input idempotency key conflicts with the accepted input");
      await expect(
        pendingInputs.stageSessionPendingInput(scope(), {
          runId: "native-original",
          message,
          reattachInputId: "another-queued-input",
          assertCurrent() {},
        }),
      ).rejects.toThrow("Pending input ownership ended");
      expect((await pending()).items).toMatchObject([
        { runId: "native-original", state: "queued", message },
      ]);
      expect((await readSessionQueuedInputPage(scope())).rows).toMatchObject([
        { run_id: "native-original", state: "queued" },
      ]);
      expect(await loadMessages()).toEqual([]);
    } finally {
      for (const receipt of receipts) {
        if (receipt.state === "consumed") {
          receipt.release();
        } else {
          receipt.relinquish();
        }
        await receipt.settled?.();
      }
    }
  });

  it("admits one native owner when authorized retries race to reattach a relinquished queued input", async () => {
    const runId = "native-reattach-race";
    const message = {
      role: "user",
      content: "Execute the accepted native input exactly once.",
      idempotencyKey: `${runId}:user`,
      timestamp: 1,
    } satisfies PersistedUserTurnMessage;
    const receipts: pendingInputs.SessionPendingInputReceipt[] = [];
    try {
      const original = await pendingInputs.stageSessionPendingInput(scope(), {
        runId,
        message,
        assertCurrent() {},
      });
      assert(original, "Expected the original native receipt");
      receipts.push(original);
      original.relinquish();
      await original.settled?.();
      const attempts = await Promise.allSettled(
        [scope(), scope()].map((target) =>
          pendingInputs.stageSessionPendingInput(target, {
            runId,
            message,
            reattachInputId: original.inputId,
            assertCurrent() {},
          }),
        ),
      );
      const admitted = attempts.flatMap((result) =>
        result.status === "fulfilled" && result.value ? [result.value] : [],
      );
      receipts.push(...admitted);
      const refused = attempts.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      expect(admitted).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({
        message: expect.stringMatching(/already admitted|already has a live owner/u),
      });
      const winner = admitted[0];
      assert(winner, "Expected one native reattachment owner");
      const execute = vi.fn(async () => appendTranscriptMessage(scope(), { message }));
      await winner.run(execute);
      expect(execute).toHaveBeenCalledOnce();
      winner.release();
      await winner.settled?.();
      const messages = await loadMessages();
      expect(messages).toHaveLength(1);
      expect(messages).toMatchObject([{ message }]);
      expect((await pending()).items).toEqual([]);
    } finally {
      for (const receipt of receipts) {
        if (receipt.state === "consumed") {
          receipt.release();
        } else {
          receipt.relinquish();
        }
        await receipt.settled?.();
      }
    }
  });

  it("preserves the committed prefix when a native batch falls back after a later source write fails", async () => {
    const [first, second] = await pair();
    await persistQueuedRun(first.run);
    fault.enable();
    try {
      await expect(persistQueuedRun(second.run)).rejects.toThrow("injected second source failure");
    } finally {
      fault.disable();
    }
    expect(first.run.userTurnTranscriptRecorder?.hasPersisted()).toBe(true);
    expect(second.run.userTurnTranscriptRecorder?.hasPersisted()).toBe(false);
    const before = await loadTranscriptEvents(scope());
    enqueue(first.run, second.run);
    const calls = await drain(async (run) => {
      await admitFollowupRunLifecycle(run);
      await persistQueuedRun(run);
    });
    expect(
      calls.map(({ prompt, userTurnTranscriptRecorder }) => [prompt, userTurnTranscriptRecorder]),
    ).toEqual([
      ["first approved", first.run.userTurnTranscriptRecorder],
      ["second approved", second.run.userTurnTranscriptRecorder],
    ]);
    const after = await loadTranscriptEvents(scope());
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.filter(isRecord).filter((event) => event.type === "message")).toMatchObject([
      { message: { content: "first approved", idempotencyKey: "first:user" } },
      { message: { content: "second approved", idempotencyKey: "second:user" } },
    ]);
    expect((await pending()).items).toEqual([]);
    expectWrites(first, second);
  });

  it.for([
    "execute",
    "stop",
    "stop-after-refresh",
    "restart",
    "read-failure",
    "staging-failure",
    "handled-persistence-failure",
  ])("settles refreshed queued input on %s", async (mode, { signal }) => {
    const { createFollowupRunner } = await import("./followup-runner.js");
    const text = "BLUE\n[retained attachment]";
    const recorder = createUserTurnTranscriptRecorder({
      input: { text, idempotencyKey: "edited:user" },
      target: { ...scope(), sessionEntry: undefined, config },
      updateMode: "none",
    });
    recorders.push(recorder);
    const preparing = createDeferred();
    const release = createDeferred();
    const adopted = vi.fn();
    const abandoned = vi.fn();
    const deliver = vi.fn<QueuedFollowupReplyDelivery>(async () => {});
    const retryableFailure = mode === "staging-failure" || mode === "handled-persistence-failure";
    const readFailed = mode === "read-failure" || retryableFailure;
    if (mode === "read-failure" || mode === "handled-persistence-failure") {
      const registry = createEmptyPluginRegistry();
      registry.typedHooks.push({
        pluginId: "policy-gate",
        hookName: "before_agent_run",
        handler: async () => ({ outcome: "pass" }),
        source: "test",
      });
      initializeGlobalHookRunner(registry);
    }
    if (mode === "handled-persistence-failure") {
      fault.enable(1);
    }
    const stagingError = new Error("source staging unavailable");
    if (mode === "staging-failure") {
      vi.spyOn(recorder, "stageApproved").mockRejectedValue(stagingError);
    }
    const run = createQueueTestRun(
      {
        prompt: text,
        transcriptPrompt: text,
        userTurnTranscriptRecorder: recorder,
        queuedFollowupReplyDisposition: { kind: "deliver", deliver },
        turnAdoptionLifecycle: {
          admission: "exclusive",
          onAdopted: adopted,
          onAbandoned: abandoned,
          prepareQueuedInput: async ({ prompt, transcriptPrompt, abortSignal }) => {
            preparing.resolve();
            if (readFailed) {
              throw new Error("exact source read failed");
            }
            if (mode === "stop" || mode === "restart") {
              await release.promise;
              abortSignal.throwIfAborted();
            }
            if (mode === "stop-after-refresh") {
              const input = run.controllerInput;
              assert(input, "queued input owner missing");
              queueMicrotask(() =>
                abortSessionControllerInput(input, createAgentRunDirectAbortError("rpc")),
              );
            }
            return {
              prompt: prompt.replace("BLUE", "GREEN"),
              transcriptPrompt: transcriptPrompt?.replace("BLUE", "GREEN"),
            };
          },
        },
      },
      { agentId: "main", sessionKey, sessionId, config },
    );
    const inputs: string[] = [];
    vi.mocked(executeAgentTurn).mockImplementation(async (params) => {
      inputs.push(params.commandBody);
      const message = await params.followupRun.userTurnTranscriptRecorder?.resolveMessage();
      assert(message, "runtime user message missing");
      await appendTranscriptMessage(scope(), { message });
      return { runId: "edited-run", outcome: { kind: "rejected", payload: { text: "done" } } };
    });
    enqueue(run);
    if (mode === "read-failure") {
      const successorRecorder = createUserTurnTranscriptRecorder({
        input: { text: "DONE", idempotencyKey: "successor:user" },
        target: { ...scope(), sessionEntry: undefined, config },
        updateMode: "none",
      });
      recorders.push(successorRecorder);
      enqueue(
        createQueueTestRun(
          {
            prompt: "DONE",
            messageId: "successor",
            userTurnTranscriptRecorder: successorRecorder,
          },
          { agentId: "main", sessionKey, sessionId, config },
        ),
      );
    }
    const runFollowup = createFollowupRunner({
      storePath: fixture.storePath(),
      sessionKey,
      typingMode: "never",
      defaultModel: "gpt-test",
    });
    const completed = createDeferred<"settled" | "reset">();
    const failures: unknown[] = [];
    scheduleFollowupDrain(sessionKey, async (queued) => {
      const observeRelease = captureGatewayRootWorkReleaseObserver();
      assert(observeRelease, "followup execution must own root admission");
      if (mode !== "read-failure" || queued.messageId === "successor") {
        observeRelease(completed.resolve);
      }
      try {
        await runFollowup(queued);
      } catch (error) {
        if (
          (mode !== "restart" || !isAgentRunRestartAbortReason(error)) &&
          error !== stagingError &&
          !(
            mode === "handled-persistence-failure" &&
            String(error).includes("handled persistence unavailable")
          )
        ) {
          failures.push(error);
        }
        throw error;
      }
    });
    if (mode === "stop" || mode === "restart") {
      await withinTest(preparing.promise, signal);
      assert(run.controllerInput, "queued input owner missing");
      expect(
        abortSessionControllerInput(
          run.controllerInput,
          mode === "stop"
            ? createAgentRunDirectAbortError("rpc")
            : createAgentRunRestartAbortError(),
        ),
      ).toBe(true);
      release.resolve();
    }
    await withinTest(completed.promise, signal);
    expect(failures).toEqual([]);
    if (retryableFailure) {
      expect(adopted).not.toHaveBeenCalled();
      expect(inputs).toEqual([]);
      expect(await loadMessages()).toEqual([]);
      if (mode === "handled-persistence-failure") {
        expect(recorder.hasPersisted()).toBe(false);
        expect(abandoned).toHaveBeenCalledOnce();
        expect(getExistingFollowupQueue(sessionKey)).toBeUndefined();
        expect(deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            payloads: [],
            completion: expect.objectContaining({ kind: "failed" }),
          }),
        );
      } else {
        expect(deliver).not.toHaveBeenCalled();
        expect(getExistingFollowupQueue(sessionKey)?.items).toContain(run);
      }
      return;
    }
    expect(adopted).toHaveBeenCalledTimes(mode === "restart" ? 0 : 1);
    expect(abandoned).toHaveBeenCalledTimes(mode === "restart" ? 1 : 0);
    if (mode === "read-failure") {
      expect(inputs).toEqual(["DONE"]);
      expect(deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          completion: expect.objectContaining({ kind: "failed" }),
          payloads: [
            expect.objectContaining({
              isError: true,
              text: expect.stringContaining("Please send it again"),
            }),
          ],
        }),
      );
      expect(await loadMessages()).toMatchObject([
        {
          message: {
            role: "user",
            content: text,
            idempotencyKey: "edited:user",
            excludeFromContext: true,
          },
        },
        { message: { role: "user", content: "DONE", idempotencyKey: "successor:user" } },
      ]);
      expect((await pending()).items).toEqual([]);
      expect(getExistingFollowupQueue(sessionKey)).toBeUndefined();
      return;
    }
    if (mode !== "execute") {
      expect(inputs).toEqual([]);
      expect(await loadMessages()).toEqual([]);
      return;
    }
    expect(inputs).toEqual(["GREEN\n[retained attachment]"]);
    expect(await loadMessages()).toMatchObject([
      {
        message: {
          role: "user",
          content: "GREEN\n[retained attachment]",
          idempotencyKey: "edited:user",
        },
      },
    ]);
  });

  it("keeps unstaged input out of an already-approved collect group", async () => {
    const staged = await createStagedRun("staged");
    const unstaged: FollowupRun = {
      ...staged.run,
      prompt: "unstaged runtime body",
      transcriptPrompt: "unstaged transcript body",
      messageId: "unstaged",
      userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
        input: { text: "unstaged transcript body" },
        target: { ...scope(), sessionEntry: undefined, config: staged.run.run.config },
      }),
      turnAdoptionLifecycle: { admission: "cancel-only", onAdopted: async () => {} },
    };
    enqueue(staged.run, unstaged);
    const calls = await drain();
    expect(calls.map((run) => run.prompt)).toEqual(["staged approved", "unstaged runtime body"]);
    expect(calls[1]?.transcriptPrompt).toContain("unstaged transcript body");
  });

  it.for([false, true])(
    "binds collected custody before runtime append (cancel during preparation: %s)",
    async (abortDuringPreparation, { signal }) => {
      const [first, second] = await pair();
      first.run.prompt = "first private source";
      second.run.prompt = "second private source";
      enqueue(first.run, second.run);
      const calls: FollowupRun[] = [];
      const failures: unknown[] = [];
      const pendingTotals: number[] = [];
      const drainReleased = createDeferred<"settled" | "reset">();
      vi.mocked(executeAgentTurn).mockImplementation(async (params) => {
        const message = await params.followupRun.userTurnTranscriptRecorder?.resolveMessage();
        if (!message) {
          throw new Error("runtime user message missing");
        }
        // The runtime writes directly, not through the recorder's self-persistence helper.
        await appendTranscriptMessage(scope(), { message });
        return { runId: "collected-run", outcome: { kind: "rejected", payload: { text: "done" } } };
      });
      scheduleFollowupDrain(sessionKey, async (run) => {
        const observeRelease = captureGatewayRootWorkReleaseObserver();
        assert(observeRelease, "followup execution must own root admission");
        observeRelease(drainReleased.resolve);
        calls.push(run);
        const operation = createReplyOperation({
          sessionKey,
          sessionId,
          resetTriggered: false,
          mailboxClaim: run.controllerClaim ?? run.controllerInput!.claim,
        });
        const typing = createTypingController({});
        try {
          pendingTotals.push((await pending()).total);
          await admitFollowupRunLifecycle(run);
          if (abortDuringPreparation) {
            const recorder = second.run.userTurnTranscriptRecorder!;
            const resolveMessage = recorder.resolveMessage;
            vi.spyOn(recorder, "resolveMessage").mockImplementation(async () => {
              await Promise.resolve();
              operation.abortForRestart();
              return resolveMessage();
            });
          }
          await executeFollowupTurn({
            turn: {
              runId: "collected-run",
              queued: run,
              operation,
              config: run.run.config,
              session: {
                kind: "detached",
                current: () => undefined,
                publish: () => {},
              },
              sendPolicy: "allow",
              preflightCompactionApplied: false,
            },
            defaults: { typing, typingMode: "never", defaultModel: "gpt-test" },
            onToolResult: async () => {},
            onCompactionNoticePayload: async () => {},
          });
          pendingTotals.push((await pending()).total);
        } catch (error) {
          failures.push(error);
        } finally {
          operation.complete();
          typing.cleanup();
        }
      });
      expect(await withinTest(drainReleased.promise, signal)).toBe("settled");
      expect(getExistingFollowupQueue(sessionKey)).toBeUndefined();
      expect(failures).toHaveLength(abortDuringPreparation ? 1 : 0);
      expect(pendingTotals).toEqual(abortDuringPreparation ? [2] : [2, 0]);
      expect(calls).toHaveLength(1);
      expect(executeAgentTurn).toHaveBeenCalledTimes(abortDuringPreparation ? 0 : 1);
      const expected = collected("first approved", "second approved");
      expect(calls[0]).toMatchObject({ prompt: expected, transcriptPrompt: expected });
      expect(calls[0]?.currentInboundContext?.text).toBe(
        "Queued #1 context:\nfirst runtime context\n\nQueued #2 context:\nsecond runtime context",
      );
      expect(await loadMessages()).toMatchObject(
        abortDuringPreparation ? [] : [{ message: { role: "user", content: expected } }],
      );
      expect((await pending()).total).toBe(abortDuringPreparation ? 2 : 0);
      expectWrites(first, second);
    },
  );

  it("retains every overflow source until the combined turn commits", async () => {
    const sources = await Promise.all(["first", "second", "third"].map(createStagedRun));
    const settings = { mode: "followup", debounceMs: 0, cap: 1, dropPolicy: "summarize" } as const;
    for (const source of sources) {
      source.run.summaryLine = `${source.run.messageId} private summary`;
      expect(enqueueFollowupRun(sessionKey, source.run, settings)).toBe(true);
    }
    const pendingRunIds: string[][] = [];
    const calls: FollowupRun[] = [];
    const failures: unknown[] = [];
    scheduleFollowupDrain(sessionKey, async (run) => {
      calls.push(run);
      try {
        await admitFollowupRunLifecycle(run);
        await persistQueuedRun(run);
        pendingRunIds.push((await pending()).items.map((input) => input.runId));
      } catch (error) {
        failures.push(error);
      }
    });
    // Durable append owns real worker I/O; a polling deadline is not its receipt.
    await Promise.all(sources.map(({ run }) => run.controllerInput!.settlement.promise));
    await Promise.all(
      sources.flatMap(({ run }) => {
        const claim = run.controllerInput!.claim;
        return claim ? [claim.settlement.promise] : [];
      }),
    );
    expect(getExistingFollowupQueue(sessionKey)).toBeUndefined();
    expect(failures).toEqual([]);
    expect(calls).toHaveLength(2);
    // Each overflowed source reaches the model with its approved text, not a summary line.
    expect(calls[0]?.prompt).toMatch(
      /^\[Queued messages while agent was busy\]\n\n---\nQueued #1[^\n]*\nfirst approved\n\n---\nQueued #2[^\n]*\nsecond approved$/,
    );
    expect(calls[0]?.prompt).not.toContain("private summary");
    expect(calls[0]?.currentInboundContext?.text).toMatch(
      /first runtime context[\s\S]*second runtime context/,
    );
    expect(pendingRunIds).toEqual([["third"], []]);
    expect(await loadMessages()).toMatchObject([
      { message: { content: expect.stringMatching(/first approved[\s\S]*second approved/) } },
      { message: { content: "third approved" } },
    ]);
    expectWrites(...sources);
  });
});
