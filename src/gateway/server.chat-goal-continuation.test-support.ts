import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi, type MockInstance } from "vitest";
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
  withGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import { createCreateGoalTool, createUpdateGoalTool } from "../agents/tools/goal-tools.js";
import { dispatchInboundMessageWithDispatcher } from "../auto-reply/dispatch.js";
import * as statusReplies from "../auto-reply/reply/commands-status.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import * as goalContinuation from "../auto-reply/reply/goal-continuation.js";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import * as sessionEventTarget from "../auto-reply/reply/session-event-target.js";
import { getRuntimeConfig } from "../config/config.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { createSessionGoal, updateSessionGoalStatus } from "../config/sessions/goals.js";
import { loadSessionEntry, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { getReplyFromConfig as getSdkReply } from "../plugin-sdk/reply-runtime.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { runOutsideOperatorToolGatewayAuthority } from "./operator-tool-gateway-authority.js";
import type { RespondFn } from "./server-methods/types.js";

export function registerGoalAutomaticContinuationCases(
  scope: () => { agentId: string; sessionKey: string; sessionId: string; storePath: string },
  runEmbeddedAgent: MockInstance<typeof executeEmbeddedAgent>,
  rpc: (
    method: "chat.send" | "sessions.abort" | "sessions.goal.update",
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
  it.each([
    ["/status", 2, "dispatch"],
    ["/status", 3, "dispatch"],
    ["/goal status", 2, "dispatch"],
    ["/goal", 3, "dispatch"],
    ["/goal edit Verify the revised checklist", 3, "dispatch"],
    ["/status", 2, "sdk"],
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
    let status: Promise<unknown> | undefined;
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
        const unsubscribe = onSessionLifecycleEvent((event) => {
          if (event.sessionKey === ctx.SessionKey && event.reason === "agent.input.queued") {
            entered.resolve();
          }
        });
        try {
          using render =
            route === "sdk"
              ? vi.spyOn(statusReplies, "buildStatusReply").mockImplementationOnce(holdStatus)
              : undefined;
          status = runInDetachedAsyncContext(() =>
            route === "sdk"
              ? getSdkReply(ctx)
              : dispatchInboundMessageWithDispatcher({
                  cfg: getRuntimeConfig(),
                  ctx,
                  dispatcherOptions: { deliver: async () => {} },
                  replyResolver: editing
                    ? (input, opts) => getReplyFromConfig(input, opts)
                    : holdStatus,
                }),
          );
          await awaitGateBeforeSettlement(entered.promise, status, "status did not start");
          if (render) {
            expect(render).toHaveBeenCalledOnce();
          }
        } finally {
          unsubscribe();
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
      await start("Finish while status is running");
      await expectDrained();
    } finally {
      release.resolve();
      selection.mockRestore();
      await status;
    }
    if (editing) {
      expect(loadSessionEntry(scope())?.goal?.objective).toBe("Verify the revised checklist");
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

  // Admit the completion before ending the first turn. Goal successors outlive the
  // event's signal and one-shot delivery but retain its explicit delivery restriction.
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
    // Goal successors keep the completion's automatic-delivery restriction.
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

  // The real exec producer captures its requester's command-owner check in the
  // completion target. Only "telegram:456" is a configured owner.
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
    // This Telegram exec is independent of the UI request executing the held model.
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
    // Successors readmit the requester's owner authority and retain the delivery policy.
    const expected = { owner: testCase.owner, delivery: testCase.silent ? false : undefined };
    expect(seen.slice(1).map(({ owner, delivery }) => ({ owner, delivery }))).toEqual(
      Array.from({ length: 3 }, () => expected),
    );
  });

  // The completion is still in admission preparation when the first turn ends, and stays there
  // until the Goal either defers or starts its next turn. Its stored result keeps the Goal behind it.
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
        // An Advance that overtook the held completion releases it behind itself.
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

  // The live wake fails before it becomes a turn. The stored result wakes the chat again, and
  // that turn continues the Goal instead of leaving it to the next message.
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

  // Two results wait behind a completion turn and share the next one, which is refused before
  // it stages its input. Each result retries from its own stored row, so neither is lost.
  it("delivers every result of a refused shared exec turn", async () => {
    const restore = withOwnerPolicy();
    const enqueueEvent = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
    const prompts: string[] = [];
    // Retries start from the batch lane's settle timer, after the active work drains, so wait for
    // the results themselves.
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
        // The next successor re-admits as a nonowner instead of losing the Goal turn.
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
        // The same assertion the runner hands its tools as `assertInvocationCurrent`.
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
        // The model is mocked; preserve the runtime's real Stop registration boundary.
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
