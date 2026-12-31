import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi, type MockInstance } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { resolveAdmittedRunActiveAssertion } from "../agents/admitted-run-context.js";
import { addSession, deleteSession, markExited } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import {
  maybeNotifyOnExit,
  prepareExecExitNotification,
} from "../agents/bash-tools.exec-notify.js";
import * as runs from "../agents/embedded-agent-runner/runs.js";
import type { runEmbeddedAgent as executeEmbeddedAgent } from "../agents/embedded-agent.js";
import {
  addSubagentRunForTests,
  getSubagentRunByRunId,
  releaseSubagentRun,
  resumeSubagentRun,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import {
  withGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import { createCreateGoalTool, createUpdateGoalTool } from "../agents/tools/goal-tools.js";
import { dispatchInboundMessageWithDispatcher } from "../auto-reply/dispatch.js";
import * as replyConfig from "../auto-reply/reply/agent-runner-utils.js";
import * as statusReplies from "../auto-reply/reply/commands-status.js";
import * as goalContinuation from "../auto-reply/reply/goal-continuation.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../auto-reply/reply/queue/enqueue.js";
import * as queueLifecycle from "../auto-reply/reply/queue/lifecycle.js";
import * as turnPreparation from "../auto-reply/reply/reply-agent-turn-preparation.js";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import * as sessionEventTarget from "../auto-reply/reply/session-event-target.js";
import { getRuntimeConfig } from "../config/config.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { createSessionGoal, updateSessionGoalStatus } from "../config/sessions/goals.js";
import { loadSessionEntry, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import * as sessionReader from "../config/sessions/session-entry-read-runtime.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import * as pendingInputWithdrawal from "../config/sessions/session-pending-input-withdrawal.js";
import {
  publishSystemEventStoreConfig,
  resolvePhysicalSessionStorePath,
} from "../config/sessions/session-store-path.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { getReplyFromConfig as getSdkReply } from "../plugin-sdk/reply-runtime.js";
import {
  bindGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import type { SessionControllerMailboxClaim } from "../sessions/session-controller.contracts.js";
import { listRpcSourceEntries } from "../sessions/session-controller.rpc-sources.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { runOutsideOperatorToolGatewayAuthority } from "./operator-tool-gateway-authority.js";
import { progressCardStore } from "./progress-card-store.js";
import type { RespondFn } from "./server-methods/types.js";

export function registerGoalAutomaticContinuationCases(
  scope: () => { agentId: string; sessionKey: string; sessionId: string; storePath: string },
  runEmbeddedAgent: MockInstance<typeof executeEmbeddedAgent>,
  rpc: (
    method:
      | "progressCard.refresh"
      | "chat.send"
      | "chat.abort"
      | "sessions.abort"
      | "sessions.goal.update",
    params: Record<string, unknown>,
  ) => Promise<MockInstance<RespondFn>>,
  goalStart: (message: string) => Record<string, unknown>,
  userMessages: () => readonly unknown[],
) {
  const result = (sessionId: string, aborted?: boolean) => ({
    payloads: aborted ? [] : [{ text: "More work remains." }],
    meta: {
      durationMs: 0,
      stopReason: aborted ? "aborted" : "end_turn",
      ...(aborted === undefined ? {} : { aborted }),
      ...(aborted ? {} : { toolSummary: { calls: 1, tools: ["exec"] } }),
      agentMeta: { sessionId, provider: "test", model: "test", usage: { input: 1, output: 1 } },
    },
  });
  const expectDrained = async () =>
    expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
  const setGoalStatus = (status: "complete" | "paused") =>
    patchSessionEntryCore(scope(), (entry) => ({
      goal: entry.goal ? { ...entry.goal, status } : undefined,
    }));
  const start = async (message: string) =>
    expect((await rpc("chat.send", goalStart(message))).mock.calls[0]?.[0]).toBe(true);
  const queueMessage = async (id: string, message = "Label the results too") => {
    const { sessionKey } = scope();
    const queued = createDeferred();
    const unsubscribe = onSessionLifecycleEvent((event) => {
      if (event.sessionKey === sessionKey && event.reason === "agent.input.queued") {
        queued.resolve();
      }
    });
    onTestFinished(unsubscribe);

    await runInDetachedAsyncContext(() =>
      rpc("chat.send", {
        sessionKey,
        idempotencyKey: id,
        queueMode: "followup",
        message,
      }),
    );
    await queued.promise;
  };
  it.each(["before selection", "after claim", "final read", "upkeep"] as const)(
    "gives a waiting foreground request priority over automatic work (%s)",
    async (when) => {
      const failure = new Error("Direct request failed");
      let direct: Promise<void> | undefined;
      const queueDirect = () => {
        direct = runInDetachedAsyncContext(() =>
          withSessionTurn(
            { ...scope(), projectSessionActive: when === "upkeep" ? false : undefined },
            async (operation) => {
              expect(operation).toBeDefined();
              throw failure;
            },
          ),
        );
        void direct.catch(() => {});
      };
      const select = goalContinuation.enqueueTurnSuccessor;
      using _ = vi
        .spyOn(goalContinuation, "enqueueTurnSuccessor")
        .mockImplementationOnce(async (params) => {
          if (when === "before selection") {
            queueDirect();
          } else {
            const prepare = turnPreparation.prepareReplyAgentTurn;
            const spy = vi
              .spyOn(turnPreparation, "prepareReplyAgentTurn")
              .mockImplementationOnce(async (turn) => {
                expect(turn.queued.goalContinuation).toBeDefined();
                expect(turn.queued.controllerInput?.claim).toBeDefined();
                if (when !== "final read") {
                  queueDirect();
                  return prepare(turn);
                }
                const read = sessionReader.readSessionEntryInWorker;
                let reads = 0;
                using reader = vi.spyOn(sessionReader, "readSessionEntryInWorker");
                reader.mockImplementation(async (...args) => {
                  const entry = await read(...args);
                  if (
                    args[0].sessionKey === params.sessionKey &&
                    turn.queued.controllerInput?.claim?.operation &&
                    ++reads === 2
                  ) {
                    queueDirect();
                  }
                  return entry;
                });
                return await prepare(turn);
              });
            onTestFinished(() => spy.mockRestore());
          }
          return select(params);
        });
      runEmbeddedAgent.mockImplementationOnce(async ({ sessionId }) => result(sessionId));
      await start("Finish the checklist");
      await expectDrained();
      await expect(direct).rejects.toBe(failure);
      expect(
        runEmbeddedAgent.mock.calls.slice(1).map(([turn]) => turn.inputProvenance?.sourceTool),
      ).toEqual(when === "upkeep" ? ["session_goal_continue"] : []);
      expect(loadSessionEntry(scope())?.goal?.continuationTurns).toBe(when === "upkeep" ? 1 : 0);
    },
  );
  it.each([
    "before",
    "after",
    "claimed",
    "replacement",
    "queued refresh",
    "room event",
    "summary",
    "failed refresh",
  ] as const)("continues a Goal after queued message deletion (%s)", async (when) => {
    const runId = randomUUID();
    const { sessionKey } = scope();
    const priorId = randomUUID();
    const withRefresh = when === "queued refresh" || when === "failed refresh";
    const claimed = when === "claimed" || when === "summary";
    let summaryWaiting = false;
    if (withRefresh) {
      await progressCardStore.put(sessionKey, { markdown: "Waiting" }, scope().agentId);
    }
    let evictedRoomEvent = false;
    if (when === "summary") {
      await patchSessionEntryCore(scope(), () => ({
        queueCap: 1,
        queueDrop: "summarize" as const,
      }));
    } else if (when === "replacement" || when === "room event") {
      await patchSessionEntryCore(scope(), () => ({ queueCap: 1, queueDrop: "old" as const }));
    }
    runEmbeddedAgent.mockImplementationOnce(async (params) => {
      if (withRefresh || when === "before" || when === "replacement") {
        await (when === "replacement"
          ? queueMessage(priorId, "Sort the results")
          : queueMessage(runId));
      }
      return result(params.sessionId);
    });
    const select = goalContinuation.enqueueTurnSuccessor;
    let deleted: unknown;
    const removeMessage = async () => {
      const response = await runInDetachedAsyncContext(() =>
        rpc("chat.abort", {
          sessionKey,
          runId,
          discardPendingInput: true,
        }),
      );
      deleted = response.mock.calls[0]?.[1];
    };
    let yielded = false;
    const queueDuringAdmission = () => {
      const prepare = turnPreparation.prepareReplyAgentTurn;
      const spy = vi
        .spyOn(turnPreparation, "prepareReplyAgentTurn")
        .mockImplementationOnce(async (turn) => {
          const read = sessionReader.readSessionEntryInWorker;
          let queued = false;
          using _ = vi
            .spyOn(sessionReader, "readSessionEntryInWorker")
            .mockImplementation(async (...args) => {
              const entry = await read(...args);
              if (
                !queued &&
                turn.queued.goalContinuation &&
                turn.queued.controllerInput?.claim?.operation &&
                args[0].sessionKey === sessionKey
              ) {
                queued = true;
                if (when === "summary") {
                  runEmbeddedAgent.mockImplementationOnce(async ({ sessionId }) =>
                    result(sessionId),
                  );
                  await queueMessage(priorId, "Keep this note");
                }
                await queueMessage(runId);
                if (when === "summary") {
                  await removeMessage();
                  summaryWaiting = turn.queued.controllerInput.mailbox.summarySources.some(
                    (run) => run.controllerInput?.protocolRunId === priorId,
                  );
                }
              }
              return entry;
            });
          const admission = await prepare(turn);
          yielded = queued && admission.kind === "skipped" && admission.reason === "goal-inactive";
          if (when !== "summary") {
            await removeMessage();
          }
          return admission;
        });
      onTestFinished(() => spy.mockRestore());
    };
    let hadSuccessor: boolean | undefined;
    using _ = vi
      .spyOn(goalContinuation, "enqueueTurnSuccessor")
      .mockImplementationOnce(async (params) => {
        if (when === "room event") {
          const room = createQueueTestRun(
            {
              prompt: "A room update",
              messageId: priorId,
              currentInboundEventKind: "room_event",
              onQueueDisposition: (reason) => {
                evictedRoomEvent = reason === "queue-cap-old";
              },
            },
            { ...params.base.run, terminalReplyExpectation: "optional" },
          );
          enqueueFollowupRun(
            params.queueKey,
            room,
            params.settings,
            "message-id",
            params.runFollowup,
            false,
            { storePath: params.storePath },
          );
        }
        const enqueued = await select(params);
        hadSuccessor = enqueued;
        if (claimed) {
          queueDuringAdmission();
          return enqueued;
        }
        if (withRefresh) {
          runEmbeddedAgent.mockImplementationOnce(async (turn) => {
            if (when === "failed refresh") {
              throw new Error("Status rendering failed");
            }
            await progressCardStore.put(sessionKey, { markdown: "Current" }, scope().agentId);
            return result(turn.sessionId);
          });
          await runInDetachedAsyncContext(() =>
            rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() }),
          );
        } else if (when !== "before") {
          await queueMessage(runId);
        }
        if (when === "replacement") {
          await vi.waitFor(async () => {
            expect((await listSessionPendingInputs(scope())).items).toMatchObject([
              { runId: priorId, state: "cancelled", endCause: "overflow" },
              { runId, state: "queued" },
            ]);
          });
        }
        await removeMessage();
        return enqueued;
      });
    await start("Finish the checklist");
    await expectDrained();
    expect(hadSuccessor).toBe(when === "after" || claimed);
    expect(summaryWaiting).toBe(when === "summary");
    expect(yielded).toBe(claimed);
    expect(evictedRoomEvent).toBe(when === "room event");
    expect(deleted).toMatchObject({ aborted: true, runIds: [runId] });
    if (when === "summary") {
      expect(runEmbeddedAgent.mock.calls[1]?.[0].prompt).toContain("Keep this note");
    }
    if (when === "queued refresh") {
      expect((await progressCardStore.get(sessionKey, scope().agentId))?.markdown).toBe("Current");
    }
    expect(
      runEmbeddedAgent.mock.calls.slice(1).map(([turn]) => turn.inputProvenance?.sourceTool),
    ).toEqual(
      withRefresh
        ? ["progress_card_refresh", "session_goal_continue"]
        : when === "summary"
          ? [undefined, "session_goal_continue"]
          : ["session_goal_continue"],
    );
    expect(userMessages()).toHaveLength(when === "summary" ? 2 : 1);
    expect(loadSessionEntry(scope())?.goal?.continuationTurns).toBe(1);
  });

  it.each(["accepted", "refused"] as const)(
    "continues a Goal once when a message reaches the queue limit during a removal that is %s",
    async (removal) => {
      const { sessionKey } = scope();
      const removedId = randomUUID();
      const laterId = randomUUID();
      const messages = [
        ...(removal === "refused" ? ["Sort the results"] : []),
        "Label the results too",
      ];
      await patchSessionEntryCore(scope(), () => ({ queueCap: 1, queueDrop: "old" as const }));
      for (let turn = 0; turn <= messages.length; turn++) {
        runEmbeddedAgent.mockImplementationOnce(async (params) => result(params.sessionId));
      }
      const select = goalContinuation.enqueueTurnSuccessor;
      let hadSuccessor: boolean | undefined;
      let stopped: PromiseSettledResult<MockInstance<RespondFn>> | undefined;
      using _ = vi
        .spyOn(goalContinuation, "enqueueTurnSuccessor")
        .mockImplementationOnce(async (params) => {
          hadSuccessor = await select(params);
          await queueMessage(removedId, "Sort the results");
          const discard = pendingInputWithdrawal.discardSessionPendingInput;
          using removalSpy = vi
            .spyOn(pendingInputWithdrawal, "discardSessionPendingInput")
            .mockImplementationOnce(async (target, runId, assertCurrent, abortPoint) => {
              await queueMessage(laterId);
              return discard(
                target,
                runId,
                () => {
                  assertCurrent();
                  if (removal === "refused") {
                    throw new Error("Synthetic removal refusal");
                  }
                },
                abortPoint,
              );
            });
          [stopped] = await Promise.allSettled([
            runInDetachedAsyncContext(() =>
              rpc("chat.abort", { sessionKey, runId: removedId, discardPendingInput: true }),
            ),
          ]);
          expect(removalSpy).toHaveBeenCalledOnce();
          return hadSuccessor;
        });
      await start("Finish the checklist");
      await expectDrained();
      expect(hadSuccessor).toBe(true);
      if (removal === "refused") {
        expect(stopped).toMatchObject({
          status: "rejected",
          reason: { message: "Synthetic removal refusal" },
        });
      } else {
        expect(stopped?.status === "fulfilled" && stopped.value.mock.calls[0]?.[1]).toMatchObject({
          aborted: true,
          runIds: [removedId],
        });
      }
      const turns = runEmbeddedAgent.mock.calls.slice(1).map(([turn]) => turn);
      expect(turns.map((turn) => turn.inputProvenance?.sourceTool)).toEqual([
        ...messages.map(() => undefined),
        "session_goal_continue",
      ]);
      for (const [index, message] of messages.entries()) {
        expect(turns[index]?.prompt).toContain(message);
      }
      expect(userMessages()).toHaveLength(messages.length + 1);
      expect(loadSessionEntry(scope())?.goal?.continuationTurns).toBe(1);
    },
  );

  it("resumes the Goal after deleting a message returned by reply preparation", async () => {
    const { sessionKey } = scope();
    const runId = randomUUID();
    const resolveConfig = replyConfig.resolveQueuedReplyExecutionConfig;
    const select = goalContinuation.enqueueTurnSuccessor;
    const installed = createDeferred<SessionControllerMailboxClaim>();
    using resolver = vi.spyOn(replyConfig, "resolveQueuedReplyExecutionConfig");
    using _ = vi
      .spyOn(goalContinuation, "enqueueTurnSuccessor")
      .mockImplementationOnce(async (params) => {
        await queueMessage(runId);
        const input = expectDefined(
          params.base.controllerInput?.mailbox.entries.find(
            (entry) => entry.protocolRunId === runId,
          ),
          "Missing queued message",
        );
        resolver.mockImplementation(async (...args) => {
          if (input.claim?.operation && !input.putBack) {
            installed.resolve(input.claim);
            throw new GatewayDispatchUnavailableError("chat.send", true);
          }
          return resolveConfig(...args);
        });
        return select(params);
      });
    runEmbeddedAgent.mockImplementationOnce(async ({ sessionId }) => result(sessionId));
    await start("Finish the checklist");
    const claim = await installed.promise;
    await claim.settlement.promise;
    const input = listRpcSourceEntries().find(([id]) => id === runId)?.[1].input;
    expect(input).toBe(claim.inputs[0]);
    expect(input?.putBack).toBe(true);
    expect(input?.phase).toBe("waiting");
    expect(input?.claim).toBeUndefined();
    const deleted = await rpc("chat.abort", { sessionKey, runId, discardPendingInput: true });
    expect(deleted.mock.calls[0]?.[1]).toMatchObject({ aborted: true, runIds: [runId] });
    await expectDrained();
    expect(
      runEmbeddedAgent.mock.calls.slice(1).map(([turn]) => turn.inputProvenance?.sourceTool),
    ).toEqual(["session_goal_continue"]);
    expect(userMessages()).toHaveLength(1);
    expect(loadSessionEntry(scope())?.goal?.continuationTurns).toBe(1);
  });

  it("resumes the waiting Goal once after a summary of two progress refreshes", async () => {
    const { sessionKey, agentId } = scope();
    const runId = randomUUID();
    await patchSessionEntryCore(scope(), () => ({ queueCap: 1, queueDrop: "summarize" as const }));
    await progressCardStore.put(sessionKey, { markdown: "Waiting" }, agentId);
    runEmbeddedAgent.mockImplementationOnce(async ({ sessionId }) => result(sessionId));
    const select = goalContinuation.enqueueTurnSuccessor;
    using _ = vi
      .spyOn(goalContinuation, "enqueueTurnSuccessor")
      .mockImplementationOnce(async (params) => {
        const mailbox = expectDefined(
          params.base.controllerInput,
          "Missing Goal starter input",
        ).mailbox;
        const refreshes = [createDeferred(), createDeferred()];
        const unqueued = refreshes.values();
        const enqueue = queueLifecycle.markFollowupRunEnqueued;
        const observeQueue = vi
          .spyOn(queueLifecycle, "markFollowupRunEnqueued")
          .mockImplementation((run) => {
            const enqueued = enqueue(run);
            if (enqueued && run.controllerInput?.progressCardRefresh) {
              unqueued.next().value?.resolve();
            }
            return enqueued;
          });
        onTestFinished(() => observeQueue.mockRestore());
        for (const queued of refreshes) {
          const refresh = await runInDetachedAsyncContext(() =>
            rpc("progressCard.refresh", { sessionKey, idempotencyKey: randomUUID() }),
          );
          expect(refresh.mock.calls[0]?.[0]).toBe(true);
          await queued.promise;
        }
        await queueMessage(runId);
        expect(await select(params)).toBe(false);
        runEmbeddedAgent.mockImplementationOnce(async ({ sessionId }) => {
          expect(mailbox.claim?.summary).toBe(true);
          expect(mailbox.claim?.inputs.map((input) => input.progressCardRefresh)).toEqual([
            true,
            true,
          ]);
          await progressCardStore.put(sessionKey, { markdown: "Refreshed" }, agentId);
          return result(sessionId);
        });
        const deleted = await runInDetachedAsyncContext(() =>
          rpc("chat.abort", { sessionKey, runId, discardPendingInput: true }),
        );
        expect(deleted.mock.calls[0]?.[1]).toMatchObject({ aborted: true, runIds: [runId] });
        return false;
      });
    await start("Finish the checklist");
    await expectDrained();
    expect((await progressCardStore.get(sessionKey, agentId))?.markdown).toBe("Refreshed");
    expect(
      runEmbeddedAgent.mock.calls.slice(1).map(([turn]) => turn.inputProvenance?.sourceTool),
    ).toEqual(["progress_card_refresh", "session_goal_continue"]);
    expect(userMessages()).toHaveLength(1);
    expect(loadSessionEntry(scope())?.goal?.continuationTurns).toBe(1);
  });

  it("preserves the child result's Goal continuation across a progress refresh after deletion", async () => {
    const { sessionKey, sessionId, agentId } = scope();
    const runId = randomUUID();
    const childId = randomUUID();
    const childResult = `First item done ${childId}`;
    const cfg = getRuntimeConfig();
    publishSystemEventStoreConfig({
      ...cfg,
      session: { ...cfg.session, store: scope().storePath },
    });
    onTestFinished(() => publishSystemEventStoreConfig(cfg));
    const startedAt = Date.now();
    let resolveGatewayContext: Parameters<typeof bindGatewayContextResolver>[1];
    const saveChild = (
      progress: Pick<Parameters<typeof addSubagentRunForTests>[0], "execution" | "completion">,
    ) =>
      addSubagentRunForTests({
        runId: childId,
        childSessionKey: `agent:main:subagent:${childId}`,
        requesterSessionKey: sessionKey,
        requesterAgentId: agentId,
        requesterStorePath: resolvePhysicalSessionStorePath(scope()),
        completionRequesterSessionId: sessionId,
        createdAt: startedAt,
        expectsCompletionMessage: true,
        delivery: { status: "pending" },
        ...progress,
      });
    const queueDuringTurn = (id: string) =>
      runEmbeddedAgent.mockImplementationOnce(async (params) => {
        await queueMessage(id);
        return result(params.sessionId);
      });
    queueDuringTurn(randomUUID());
    const prior = await rpc("chat.send", {
      sessionKey,
      message: "Collect the results",
      idempotencyKey: randomUUID(),
    });
    expect(prior.mock.calls[0]?.[0]).toBe(true);
    await expectDrained();
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(2);
    const { card } = await progressCardStore.put(sessionKey, { markdown: "Waiting" }, agentId);
    const initialRevision = expectDefined(card, "Missing initial progress card").revision;
    queueDuringTurn(runId);
    const select = goalContinuation.enqueueTurnSuccessor;
    let removed: unknown;
    using _ = vi
      .spyOn(goalContinuation, "enqueueTurnSuccessor")
      .mockImplementationOnce(async (params) => {
        resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
        await saveChild({ execution: { status: "running", startedAt } });
        const enqueued = await select(params);
        const response = await runInDetachedAsyncContext(() =>
          rpc("chat.abort", { sessionKey, runId, discardPendingInput: true }),
        );
        removed = response.mock.calls[0]?.[1];
        return enqueued;
      });
    try {
      await start("Finish the checklist");
      await expectDrained();
      expect(removed).toMatchObject({ aborted: true, runIds: [runId] });
      expect(runEmbeddedAgent).toHaveBeenCalledTimes(3);
      runEmbeddedAgent.mockImplementationOnce(async (params) => {
        await progressCardStore.put(sessionKey, { markdown: "Current" }, agentId);
        return result(params.sessionId);
      });
      const refresh = await rpc("progressCard.refresh", {
        sessionKey,
        idempotencyKey: randomUUID(),
      });
      expect(refresh.mock.calls[0]?.[0]).toBe(true);
      await expectDrained();
      expect(runEmbeddedAgent.mock.calls.at(-1)?.[0].inputProvenance?.sourceTool).toBe(
        "progress_card_refresh",
      );
      const saved = await progressCardStore.get(sessionKey, agentId);
      expect(saved?.markdown).toBe("Current");
      expect(saved?.revision).toBeGreaterThan(initialRevision);
      expect(loadSessionEntry(scope())?.goal?.continuationTurns).toBe(0);
      runEmbeddedAgent.mockImplementationOnce(async (params) => result(params.sessionId));
      await saveChild({
        execution: {
          status: "terminal",
          startedAt,
          endedAt: Date.now(),
          outcome: { status: "ok" },
        },
        completion: { required: true, resultText: childResult },
      });
      bindGatewayContextResolver(
        expectDefined(getSubagentRunByRunId(childId), "Missing finished child"),
        resolveGatewayContext,
      );
      resumeSubagentRun(childId);
      await vi.waitFor(
        () => expect(getSubagentRunByRunId(childId)?.delivery?.status).toBe("delivered"),
        { timeout: 10_000 },
      );
      await expectDrained();
    } finally {
      await releaseSubagentRun(childId);
    }
    expect(
      runEmbeddedAgent.mock.calls.slice(3).map(([turn]) => turn.inputProvenance?.sourceTool),
    ).toEqual(["progress_card_refresh", "exec", "session_goal_continue"]);
    expect(runEmbeddedAgent.mock.calls[4]?.[0].prompt).toContain(childResult);
    expect(loadSessionEntry(scope())?.goal?.continuationTurns).toBe(1);
    expect(
      userMessages().filter((message) => asOptionalRecord(message)?.display !== false),
    ).toHaveLength(3);
  });

  it("continues a Goal past a yielded child whose delivery was discarded", async () => {
    const runId = randomUUID();
    await addSubagentRunForTests({
      runId,
      childSessionKey: `agent:main:subagent:${runId}`,
      requesterSessionKey: scope().sessionKey,
      expectsCompletionMessage: true,
      execution: { status: "terminal", endedAt: Date.now() },
      pauseReason: "sessions_yield",
      delivery: { status: "not_required", discardedAt: Date.now() },
    });
    onTestFinished(async () => {
      await releaseSubagentRun(runId);
    });
    runEmbeddedAgent.mockImplementation(async (params) => {
      if (params.inputProvenance?.sourceTool === "session_goal_continue") {
        await setGoalStatus("complete");
      }
      return result(params.sessionId);
    });
    await start("Finish the checklist");
    await expectDrained();
    expect(loadSessionEntry(scope())?.goal).toMatchObject({
      status: "complete",
      continuationTurns: 1,
    });
  });
  it.each([
    ["/status", 2, "sdk"],
    ["/goal", 3, "dispatch"],
    ["/goal edit Verify the revised checklist", 3, "dispatch"],
  ] as const)("advances past %s until turn %i via %s", async (body, finishAt, route) => {
    const editing = body.startsWith("/goal edit ");
    const entered = createDeferred();
    const release = createDeferred();
    const select = goalContinuation.enqueueTurnSuccessor;
    const selection = vi
      .spyOn(goalContinuation, "enqueueTurnSuccessor")
      .mockImplementation(async (params) => {
        const queued = await select(params);
        if (params.base.goalContinuation) {
          release.resolve();
        }
        return queued;
      });
    let command: Promise<unknown> | undefined;
    runEmbeddedAgent.mockImplementation(async (params) => {
      const turn = runEmbeddedAgent.mock.calls.length;
      if (turn > finishAt) {
        return result(params.sessionId, true);
      }
      if (turn === 2) {
        const ctx = {
          SessionKey: scope().sessionKey,
          ChatType: "direct",
          Body: body,
          RawBody: body,
          SenderId: "456",
          InboundAccessAuthorized: true,
          CommandAuthorized: true,
          CommandSource: "text",
          From: "telegram:456",
          To: "telegram:456",
          Provider: "telegram",
        } as const;
        const holdStatus = async () => {
          entered.resolve();
          await release.promise;
          return { text: "Status" };
        };
        const unsubscribe = editing
          ? onSessionLifecycleEvent((event) => {
              if (event.sessionKey === ctx.SessionKey && event.reason === "agent.input.queued") {
                entered.resolve();
              }
            })
          : undefined;
        try {
          using render =
            route === "sdk"
              ? vi.spyOn(statusReplies, "buildStatusReply").mockImplementationOnce(holdStatus)
              : undefined;
          command = runInDetachedAsyncContext(() =>
            render
              ? getSdkReply(ctx)
              : dispatchInboundMessageWithDispatcher({
                  cfg: getRuntimeConfig(),
                  ctx,
                  dispatcherOptions: { deliver: async () => {} },
                  replyResolver: editing ? undefined : holdStatus,
                }),
          );
          await awaitGateBeforeSettlement(entered.promise, command, "command did not start");
        } finally {
          unsubscribe?.();
        }
      }
      if (turn === finishAt || (editing && turn === 2)) {
        await createUpdateGoalTool({
          agentSessionKey: scope().sessionKey,
          config: { session: { store: scope().storePath } },
          inputProvenance: params.inputProvenance,
        }).execute("finish", { status: "complete" });
      }
      return result(params.sessionId);
    });
    try {
      await start("Finish the checklist");
      await expectDrained();
    } finally {
      release.resolve();
      selection.mockRestore();
      await command;
    }
    if (editing) {
      const next = runEmbeddedAgent.mock.calls[2]?.[0];
      expect(next?.inputProvenance?.sourceTool).toBe("session_goal_continue");
      expect(next?.currentInboundContext?.text).toContain("Verify the revised checklist");
    }
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(finishAt);
    expect(loadSessionEntry(scope())?.goal?.status).toBe("complete");
  });

  it.each(["missing", "complete"] as const)(
    "nudges consecutive normal final turns with a %s predecessor",
    async (predecessor) => {
      if (predecessor === "complete") {
        await createSessionGoal({ ...scope(), objective: "Finished checklist" });
        await updateSessionGoalStatus({ ...scope(), status: "complete" });
      }
      const completed = createDeferred();
      runEmbeddedAgent.mockImplementation(async (params) => {
        const calls = runEmbeddedAgent.mock.calls.length;
        if (calls === 3) {
          await setGoalStatus("complete");
          completed.resolve();
        }
        return result(params.sessionId);
      });
      await start("Finish a three-turn checklist");
      await completed.promise;
      await expectDrained();
      expect(runEmbeddedAgent).toHaveBeenCalledTimes(3);
      expect(runEmbeddedAgent.mock.calls[1]?.[0].prompt).toContain("Advance");
      expect(runEmbeddedAgent.mock.calls[2]?.[0].prompt).toContain("Advance");
      expect(userMessages()).toHaveLength(1);
      expect(loadSessionEntry(scope())?.goal).toMatchObject({
        status: "complete",
        continuationTurns: 2,
      });
    },
  );

  it.each([
    ["direct", "before"],
    ["queued", "before"],
    ["direct", "during"],
    ["queued", "during"],
  ] as const)(
    "continues a replacement created by the goal tool during a %s user turn (predecessor completes %s turn)",
    async (route, completion) => {
      const previous = await createSessionGoal({ ...scope(), objective: "Finished task" });
      if (completion === "before") {
        await updateSessionGoalStatus({ ...scope(), status: "complete" });
      }
      const nextTask =
        completion === "during"
          ? "Complete the finished goal, then create a goal for the next task"
          : "Create a goal for the next task";
      let replacementId: string | undefined;
      const createAt = route === "queued" ? 2 : 1;
      runEmbeddedAgent.mockImplementation(async (params) => {
        const calls = runEmbeddedAgent.mock.calls.length;
        const options = {
          runId: params.runId,
          agentSessionKey: scope().sessionKey,
          config: { session: { store: scope().storePath } },
        };
        if (route === "queued" && calls === 1) {
          expect(
            (
              await rpc("chat.send", {
                sessionKey: scope().sessionKey,
                message: nextTask,
                idempotencyKey: randomUUID(),
              })
            ).mock.calls[0]?.[0],
          ).toBe(true);
        } else if (calls === createAt) {
          if (completion === "during") {
            await createUpdateGoalTool(options).execute("complete-previous", {
              status: "complete",
            });
            expect(loadSessionEntry(scope())?.goal).toMatchObject({
              id: previous.id,
              status: "complete",
            });
          }
          await createCreateGoalTool(options).execute("create-next", { objective: "Next task" });
          replacementId = loadSessionEntry(scope())?.goal?.id;
          expect(replacementId).not.toBe(previous.id);
        } else {
          expect(params.prompt).toContain("Advance the active goal");
          await createUpdateGoalTool(options).execute("finish-next", { status: "complete" });
        }
        return result(params.sessionId);
      });
      expect(
        (
          await rpc("chat.send", {
            sessionKey: scope().sessionKey,
            message: route === "queued" ? "Check the current work" : nextTask,
            idempotencyKey: randomUUID(),
          })
        ).mock.calls[0]?.[0],
      ).toBe(true);
      await expectDrained();
      expect(runEmbeddedAgent).toHaveBeenCalledTimes(createAt + 1);
      expect(loadSessionEntry(scope())?.goal).toMatchObject({
        id: replacementId,
        objective: "Next task",
        status: "complete",
        continuationTurns: 1,
      });
    },
  );

  const completeExecDuringFirstTurn = (
    onEventTurn: () => Promise<void>,
    event: { deliver?: false } = {},
  ) => {
    const prompts: string[] = [];
    const delivery: Array<false | undefined> = [];
    runEmbeddedAgent.mockImplementation(async (params) => {
      prompts.push(params.prompt);
      delivery.push(getAgentRunContext(params.runId)?.sessionEventDelivery);
      if (runEmbeddedAgent.mock.calls.length === 1) {
        const receipt = sessionEventHandoff.enqueueSessionEventForHost(
          "Background exec completed",
          {
            ...scope(),
            ...event,
            source: "exec",
            sourceTurnId: "exec:goal-background",
          },
        );
        expect(await receipt.accepted).toEqual({ ok: true });
      } else if (runEmbeddedAgent.mock.calls.length >= 2) {
        await onEventTurn();
      }
      return result(params.sessionId);
    });
    return { prompts, delivery };
  };
  it.each([
    { name: "a background exec completion", event: {}, successorDelivery: undefined },
    {
      name: "an explicitly silent completion",
      event: { deliver: false },
      successorDelivery: false,
    },
  ] as const)("keeps pursuing after $name takes the next turn", async (testCase) => {
    const completed = createDeferred();
    const { prompts, delivery } = completeExecDuringFirstTurn(async () => {
      if (runEmbeddedAgent.mock.calls.length === 4) {
        await setGoalStatus("complete");
        completed.resolve();
      }
    }, testCase.event);
    await start("Finish after the transfer");
    await completed.promise;
    await expectDrained();
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(4);
    expect(prompts[1]).toContain("Background exec completed");
    expect(prompts[2]).toContain("Advance");
    expect(prompts[3]).toContain("Advance");
    expect(delivery).toEqual([
      undefined,
      testCase.successorDelivery,
      testCase.successorDelivery,
      testCase.successorDelivery,
    ]);
    expect(loadSessionEntry(scope())?.goal).toMatchObject({
      status: "complete",
      continuationTurns: 2,
    });
  });

  const withOwnerPolicy = (revoke = false) => {
    const initial = getRuntimeConfig();
    const owners = revoke ? [] : ["456"];
    setRuntimeConfigSnapshot({
      ...initial,
      commands: { ...initial.commands, ownerAllowFrom: owners },
      channels: { ...initial.channels, telegram: {} },
    });
    return () => setRuntimeConfigSnapshot(initial);
  };
  const completeRequesterExec = async (senderId: string, silent = false) => {
    const { agentId, sessionKey } = scope();
    const id = `goal-${senderId}-${randomUUID()}`;
    const process = createProcessSessionFixture({ id, backgrounded: true });
    Object.assign(process, { agentId, sessionKey, notifyOnExit: true });
    Object.assign(process, { notifyOnExitEmptySuccess: true });
    const requesterOrigin = { sessionKey, messageProvider: "telegram", senderId };
    const caller = { agentId, sessionKey, requesterOrigin };
    const resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
    await runOutsideOperatorToolGatewayAuthority(() =>
      withPluginRuntimeGatewayContextResolver(
        resolveGatewayContext,
        () =>
          withoutGatewayToolCallerIdentity(async () => {
            await withGatewayToolCallerIdentity(
              silent ? { ...caller, sessionEventDelivery: false as const } : caller,
              () => prepareExecExitNotification(process, false, false),
            );
            addSession(process);
            try {
              markExited(process, 0, null, "completed");
              await maybeNotifyOnExit(process, "completed", false);
            } finally {
              deleteSession(id);
            }
          }),
        { inheritRequestScope: false },
      ),
    );
  };
  it.each([
    { name: "owner", senderId: "456", silent: false, owner: true },
    { name: "guest", senderId: "789", silent: false, owner: false },
    { name: "owner's silent", senderId: "456", silent: true, owner: true },
  ] as const)("keeps pursuing after an $name exec completion", async (testCase) => {
    const restore = withOwnerPolicy();
    const completed = createDeferred();
    const seen: Array<{ owner?: boolean; delivery?: false; prompt: string }> = [];
    runEmbeddedAgent.mockImplementation(async (params) => {
      const delivery = getAgentRunContext(params.runId)?.sessionEventDelivery;
      seen.push({ owner: params.senderIsOwner, delivery, prompt: params.prompt });
      if (seen.length === 1) {
        await completeRequesterExec(testCase.senderId, testCase.silent);
      } else if (seen.length === 4) {
        await setGoalStatus("complete");
        completed.resolve();
      }
      return result(params.sessionId);
    });
    try {
      await start("Finish after the owner's transfer");
      await completed.promise;
      await expectDrained();
    } finally {
      restore();
    }
    expect(seen[1]?.prompt).toContain("Exec completed");
    expect(seen.slice(2).map((turn) => turn.prompt)).toEqual([
      expect.stringContaining("Advance"),
      expect.stringContaining("Advance"),
    ]);
    const expected = { owner: testCase.owner, delivery: testCase.silent ? false : undefined };
    expect(seen.slice(1).map(({ owner, delivery }) => ({ owner, delivery }))).toEqual(
      Array.from({ length: 3 }, () => expected),
    );
  });

  it("lets an exec result in admission preparation take the turn before the Goal advances", async () => {
    const restore = withOwnerPolicy();
    const released = createDeferred();
    const enqueueGoal = goalContinuation.enqueueTurnSuccessor;
    const goalCheck = vi
      .spyOn(goalContinuation, "enqueueTurnSuccessor")
      .mockImplementationOnce(async (params) => {
        const enqueued = await enqueueGoal(params);
        if (!enqueued) {
          released.resolve();
        }
        return enqueued;
      });
    const prepareTarget = sessionEventTarget.prepareSessionEventTargetForHost;
    const heldPreparation = vi
      .spyOn(sessionEventTarget, "prepareSessionEventTargetForHost")
      .mockImplementationOnce(async (...args) => {
        await released.promise;
        return prepareTarget(...args);
      });
    const prompts: string[] = [];
    runEmbeddedAgent.mockImplementation(async (params) => {
      prompts.push(params.prompt);
      if (prompts.length === 1) {
        await completeRequesterExec("456");
      } else {
        released.resolve();
      }
      if (prompts.length === 3) {
        await setGoalStatus("complete");
      }
      return result(params.sessionId);
    });
    try {
      await start("Finish after the held transfer");
      await expectDrained();
    } finally {
      goalCheck.mockRestore();
      heldPreparation.mockRestore();
      restore();
    }
    expect(prompts).toEqual([
      expect.stringContaining("Finish after the held transfer"),
      expect.stringContaining("Exec completed"),
      expect.stringContaining("Advance"),
    ]);
  });

  it("runs the Goal after an exec wake fails before it becomes a turn", async () => {
    const restore = withOwnerPolicy();
    const completed = createDeferred();
    const refusedPreparation = vi
      .spyOn(sessionEventTarget, "prepareSessionEventTargetForHost")
      .mockRejectedValueOnce(new Error("destination refused"));
    const prompts: string[] = [];
    runEmbeddedAgent.mockImplementation(async (params) => {
      prompts.push(params.prompt);
      if (prompts.length === 1) {
        await completeRequesterExec("456");
      } else if (prompts.length === 3) {
        await setGoalStatus("complete");
        completed.resolve();
      }
      return result(params.sessionId);
    });
    let refusals = 0;
    try {
      await start("Finish after the refused transfer");
      await completed.promise;
      await expectDrained();
      refusals = refusedPreparation.mock.calls.length;
    } finally {
      refusedPreparation.mockRestore();
      restore();
    }
    expect(refusals).toBeGreaterThan(0);
    expect(prompts).toEqual([
      expect.stringContaining("Finish after the refused transfer"),
      expect.stringContaining("Exec completed"),
      expect.stringContaining("Advance"),
    ]);
  });

  it("delivers every result of a refused shared exec turn", async () => {
    const restore = withOwnerPolicy();
    const enqueueEvent = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
    const prompts: string[] = [];
    const bothDelivered = createDeferred();
    const delivered = () =>
      prompts.slice(2).flatMap((prompt) => prompt.match(/Exec completed/g) ?? []);
    runEmbeddedAgent.mockImplementation(async (params) => {
      prompts.push(params.prompt);
      if (prompts.length === 1) {
        await completeRequesterExec("456");
      } else if (prompts.length === 2) {
        await completeRequesterExec("456");
        await completeRequesterExec("456");
        enqueueEvent.mockImplementationOnce(() => ({
          id: "refused-shared-turn",
          cancel: () => false,
          accepted: Promise.resolve({ ok: false, error: "destination refused" }),
          settled: Promise.resolve({
            status: "failed",
            executionStarted: false,
            delivered: false,
            error: "destination refused",
          }),
        }));
      } else {
        await setGoalStatus("complete");
      }
      if (delivered().length >= 2) {
        bothDelivered.resolve();
      }
      return result(params.sessionId);
    });
    try {
      await start("Finish after three transfers");
      await bothDelivered.promise;
      await expectDrained();
    } finally {
      enqueueEvent.mockRestore();
      restore();
    }
    expect(delivered()).toHaveLength(2);
  });

  it("downgrades an owner's Goal successor once ownership is revoked", async () => {
    let restore = withOwnerPolicy();
    const owners: Array<boolean | undefined> = [];
    runEmbeddedAgent.mockImplementation(async (params) => {
      owners.push(params.senderIsOwner);
      if (owners.length === 1) {
        await completeRequesterExec("456");
      } else if (owners.length === 3) {
        restore();
        restore = withOwnerPolicy(true);
      } else if (owners.length === 4) {
        expect(params.prompt).toContain("Advance");
        await setGoalStatus("complete");
      }
      return result(params.sessionId);
    });
    try {
      await start("Continue after the configured owner is removed");
      await expectDrained();
    } finally {
      restore();
    }
    expect(owners.slice(1)).toEqual([true, true, false]);
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(4);
    expect(loadSessionEntry(scope())?.goal).toMatchObject({
      status: "complete",
      continuationTurns: 2,
    });
  });

  it("lets an admitted owner Goal successor's tool effect finish after ownership is revoked", async () => {
    let restore = withOwnerPolicy();
    const effects: string[] = [];
    runEmbeddedAgent.mockImplementation(async (params) => {
      const calls = runEmbeddedAgent.mock.calls.length;
      if (calls === 1) {
        await completeRequesterExec("456");
      } else if (calls === 3) {
        expect(params).toMatchObject({
          senderIsOwner: true,
          prompt: expect.stringContaining("Advance"),
        });
        const admission = expectDefined(params.preparedRunAdmission, "successor admission");
        const assertTool = expectDefined(
          resolveAdmittedRunActiveAssertion(await admission.admit("embedded")),
          "admitted successor tool assertion",
        );
        const ownerEffect = (label: string) => {
          assertTool();
          effects.push(label);
        };
        ownerEffect("while owner");
        restore();
        restore = withOwnerPolicy(true);
        ownerEffect("after revocation");
        await setGoalStatus("complete");
      }
      return result(params.sessionId);
    });
    try {
      await start("Continue until ownership changes mid-turn");
      await expectDrained();
    } finally {
      restore();
    }
    expect(effects).toEqual(["while owner", "after revocation"]);
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(3);
  });

  it.each([
    { name: "a background exec completion", event: {} },
    { name: "an explicitly silent completion", event: { deliver: false } },
  ] as const)("does not continue past a pause made during $name turn", async ({ event }) => {
    completeExecDuringFirstTurn(async () => {
      if (runEmbeddedAgent.mock.calls.length === 2) {
        await setGoalStatus("paused");
      }
    }, event);
    await start("Pause while the transfer reports");
    await expectDrained();
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(2);
    expect(loadSessionEntry(scope())?.goal?.status).toBe("paused");
  });

  it.each([
    { source: "a continuation", stopCall: 2, exec: false },
    { source: "an owner's silent exec completion successor", stopCall: 3, exec: true },
  ] as const)("stops automatic pursuit of $source and resumes the Goal once", async (testCase) => {
    const { sessionKey } = scope();
    const restore = testCase.exec ? withOwnerPolicy() : () => {};
    const secondStarted = createDeferred();
    const released = createDeferred();
    let continuationSignal: AbortSignal | undefined;
    let continuationRunId: string | undefined;
    runEmbeddedAgent.mockImplementation(async (params) => {
      const { sessionId: id, sessionFile: file, replyOperation: operation } = params;
      if (testCase.exec && runEmbeddedAgent.mock.calls.length === 1) {
        await completeRequesterExec("456", true);
      }
      if (runEmbeddedAgent.mock.calls.length === testCase.stopCall) {
        continuationRunId = params.runId;
        const runtimeAbort = new AbortController();
        continuationSignal = params.abortSignal
          ? AbortSignal.any([params.abortSignal, runtimeAbort.signal])
          : runtimeAbort.signal;
        const abort = () => {
          runtimeAbort.abort();
          released.resolve();
        };
        const backend = {
          kind: "embedded" as const,
          runId: params.runId,
          cancel: abort,
          abort,
          isStreaming: () => !runtimeAbort.signal.aborted,
          isAborted: () => runtimeAbort.signal.aborted,
          isCompacting: () => false,
          queueMessage: async () => {},
        };
        operation?.attachBackend(backend);
        runs.attachActiveEmbeddedRun(id, backend, sessionKey, file, "main", operation);
        secondStarted.resolve();
        try {
          await released.promise;
        } finally {
          runs.detachActiveEmbeddedRun(id, backend, sessionKey, file);
          operation?.detachBackend(backend);
        }
      }
      return result(id, continuationSignal?.aborted === true);
    });
    await start("Keep working until stopped");
    try {
      await secondStarted.promise;
      const stopped = await rpc("sessions.abort", { key: sessionKey, runId: continuationRunId });
      expect(stopped.mock.calls[0]?.[0]).toBe(true);
      expect(continuationSignal?.aborted).toBe(true);
    } finally {
      if (continuationSignal?.aborted !== true) {
        await setGoalStatus("paused");
      }
      released.resolve();
    }
    await expectDrained();
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(testCase.stopCall);
    const stoppedEntry = loadSessionEntry(scope());
    expect(stoppedEntry?.goal).toMatchObject({ status: "active" });
    expect(stoppedEntry?.goal?.lastStatusNote).toBeUndefined();
    expect(stoppedEntry?.abortedLastRun).toBe(true);
    const goal = stoppedEntry?.goal;
    const request = {
      sessionKey,
      sessionId: scope().sessionId,
      goalId: goal?.id,
      action: "resume",
      operationId: `resume-stopped-goal-${testCase.stopCall}`,
      issuedAtMs: Date.now(),
    };
    runEmbeddedAgent.mockImplementation(async (params) => {
      await params.userTurnTranscriptRecorder?.persistApproved();
      await setGoalStatus("complete");
      return result(params.sessionId);
    });
    const resumed = await rpc("sessions.goal.update", request);
    expect(resumed.mock.calls[0]).toEqual([
      true,
      expect.objectContaining({ status: "started", runId: request.operationId, goalId: goal?.id }),
      undefined,
      expect.anything(),
    ]);
    await expectDrained();
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(testCase.stopCall + 1);
    expect(loadSessionEntry(scope())?.goal).toMatchObject({
      id: goal?.id,
      createdAt: goal?.createdAt,
      status: "complete",
    });
    await rpc("sessions.goal.update", request);
    expect(loadSessionEntry(scope())?.goal).toMatchObject({ id: goal?.id, status: "complete" });
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(testCase.stopCall + 1);
    expect(userMessages()).toHaveLength(2);
    restore();
  });
}
