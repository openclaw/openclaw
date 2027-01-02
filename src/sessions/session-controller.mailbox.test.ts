import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../agents/run-termination.js";
import {
  createQueueTestRun,
  rejectQueuePreparation,
} from "../auto-reply/reply/queue.test-helpers.js";
import { scheduleFollowupDrain } from "../auto-reply/reply/queue/drain.js";
import { reserveSteerCandidate, enqueueFollowupRun } from "../auto-reply/reply/queue/enqueue.js";
import {
  admitFollowupRunLifecycle,
  completeFollowupRunLifecycle,
} from "../auto-reply/reply/queue/lifecycle.js";
import { clearFollowupQueue } from "../auto-reply/reply/queue/state.js";
import { FollowupRunDeferredError, type FollowupRun } from "../auto-reply/reply/queue/types.js";
import { ownedTranscriptWriteContext } from "../config/sessions/transcript-write-context-store.js";
import { decideTurnGrant } from "../gateway/operator-admission.js";
import {
  createDiagnosticTraceContext,
  createDiagnosticTraceContextFromActiveScope,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { beginGatewayRestartSignalAdmission } from "../process/gateway-work-admission.js";
import { AsyncWorkScope, getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { expectCollected, expectLiveObjects } from "../test-utils/retention.js";
import { withSessionTurn } from "./session-controller.admission.js";
import {
  registerFollowupAdmissionBarrier,
  registerReplyOperationSuccessorBarrier,
} from "./session-controller.barriers.js";
import { deferSessionControllerClaimBeforeExecution } from "./session-controller.mailbox-claim.js";
import {
  reserveSessionControllerSource,
  attachSessionControllerInputOperation,
  bindSessionControllerSource,
  claimSessionControllerInput,
  releaseSessionControllerClaim,
  releaseSessionControllerSourceTurn,
  retireSessionControllerInput,
  holdSessionControllerSourceWithdrawal,
  abortSessionControllerInput,
  getExistingSessionControllerMailbox,
  hasQueuedSessionControllerTurn,
  captureSessionControllerSourceSettlement,
  beginSessionControllerSourceInjection,
  claimSessionControllerTask,
  tryClaimSessionControllerTask,
  wakeSessionControllerMailboxes,
  reorderSessionControllerInputs,
} from "./session-controller.mailbox.js";
import { createReplyOperation } from "./session-controller.operation.js";
import {
  findSessionControllerEntry,
  getSessionControllerEntryForOperation,
} from "./session-controller.state.js";
import { captureSessionTarget } from "./session-controller.target.js";
import { onSessionLifecycleEvent } from "./session-lifecycle-events.js";
const key = "agent:mailbox:test";
const ownedInjections: ReturnType<typeof beginSessionControllerSourceInjection>[] = [];
const ownedInputs: ReturnType<typeof reserveSessionControllerSource>[] = [];
const ownedOperations: ReturnType<typeof createReplyOperation>[] = [];
function reserveSource(
  options: Partial<Parameters<typeof reserveSessionControllerSource>[1]> = {},
) {
  const input = reserveSessionControllerSource(key, { policy: { mode: "followup" }, ...options });
  ownedInputs.push(input);
  return input;
}
function interruptSource(protocolRunId?: string) {
  return reserveSource({ protocolRunId, policy: { mode: "interrupt" } });
}
function activeOperation(
  sessionId: string,
  options: Partial<Parameters<typeof createReplyOperation>[0]> = {},
) {
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId,
    resetTriggered: false,
    ...options,
  });
  ownedOperations.push(operation);
  return operation;
}
async function releaseClaim(claim: Parameters<typeof releaseSessionControllerClaim>[0]) {
  releaseSessionControllerClaim(claim);
  await claim.settlement.promise;
}
function observeAdmission(injection: ReturnType<typeof beginSessionControllerSourceInjection>) {
  const admitted = vi.fn();
  const pending = injection.admit().then((value) => {
    admitted(value);
    return value;
  });
  return { admitted, pending };
}
async function settleInputs(...inputs: ReturnType<typeof reserveSource>[]) {
  for (const input of inputs) {
    retireSessionControllerInput(input);
  }
  await Promise.all(
    inputs.map(async (input) => {
      await input.settlement.promise;
      await input.claim?.settlement.promise;
    }),
  );
}
function inject(input: ReturnType<typeof reserveSource>) {
  const injection = beginSessionControllerSourceInjection(input);
  ownedInjections.push(injection);
  return injection;
}

afterEach(async () => {
  for (const operation of ownedOperations.splice(0)) {
    operation.complete();
  }
  for (const injection of ownedInjections.splice(0)) {
    injection.finish(false);
  }
  findSessionControllerEntry(key)?.active?.complete();
  clearFollowupQueue(key, "reset");
  for (const input of ownedInputs) {
    if (input.claim) {
      releaseSessionControllerClaim(input.claim);
    }
  }
  await settleInputs(...ownedInputs.splice(0));
  vi.useRealTimers();
});
function source(prompt: string) {
  const run = createQueueTestRun({ prompt });
  run.run.sessionKey = key;
  return run;
}
function revocableAuthority(message: string, beforeThrow?: () => void) {
  const revocation = new AbortController();
  let current = true;
  return {
    revoke: () => {
      current = false;
    },
    authority: {
      signal: revocation.signal,
      assertCurrent() {
        if (!current) {
          beforeThrow?.();
          revocation.abort(new Error(message));
          throw new Error(message);
        }
      },
    },
  };
}

describe("controller mailbox scheduling", () => {
  it("publishes changed waiting order for observing clients", () => {
    const target = captureSessionTarget({
      storeScope: "store",
      sessionKey: key,
      agentId: "mailbox",
      incarnation: "queue-order",
    });
    const first = reserveSource({ target, protocolRunId: "first" });
    reserveSource({ target, protocolRunId: "second" });
    const changes: unknown[] = [];
    const stop = onSessionLifecycleEvent((event) => {
      if (event.sessionKey === key && event.reason === "agent.input.queue-status") {
        changes.push(event);
      }
    });
    try {
      reorderSessionControllerInputs(target, ["first", "second"]);
      expect(changes).toEqual([]);
      reorderSessionControllerInputs(target, ["second", "first"]);
      expect(first.mailbox.entries.map((input) => input.protocolRunId)).toEqual([
        "second",
        "first",
      ]);
      expect(changes).toEqual([
        {
          sessionKey: key,
          agentId: "mailbox",
          reason: "agent.input.queue-status",
          scope: "runtime",
        },
      ]);
      reorderSessionControllerInputs(target, ["second", "first"]);
      reorderSessionControllerInputs(target, []);
      expect(changes).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("publishes runnable turns through settlement, not unbound injections", async () => {
    const run = source("steer");
    const target = captureSessionTarget({
      storeScope: "store",
      sessionKey: key,
      incarnation: run.run.sessionId,
    });
    const queued = () => hasQueuedSessionControllerTurn(key, target);
    const states: boolean[] = [];
    const stop = onSessionLifecycleEvent((event) => {
      if (event.sessionKey === key && event.reason === "mailbox") {
        states.push(queued());
      }
    });
    try {
      const input = reserveSource({ target });
      bindSessionControllerSource(input, run);
      const steer = inject(input);
      expect.soft(queued()).toBe(false);
      steer.finish(false);
      await settleInputs(input);
      expect(states).toEqual([]);
      const direct = reserveSource({ target });
      const claim = await claimSessionControllerTask(direct, () => {});
      expect(queued()).toBe(true);
      await releaseClaim(claim);
      expect(states).toEqual([true, false]);
    } finally {
      stop();
    }
  });

  it.each(["idle", "busy"])(
    "keeps the completion trace when the requester is %s",
    async (state) => {
      const active = state === "busy" ? activeOperation("busy") : undefined;
      const completion = createDiagnosticTraceContext();
      const started = vi.fn();
      const pending = runWithDiagnosticTraceContext(completion, () =>
        claimSessionControllerTask(
          reserveSource({ protocolRunId: "announce:requester-settle:main:yield-1" }),
          () => {
            started(createDiagnosticTraceContextFromActiveScope());
          },
        ),
      );
      if (active) {
        expect(started).not.toHaveBeenCalled();
        active.complete();
      }
      await releaseClaim(await pending);
      expect(started).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          traceId: completion.traceId,
          parentSpanId: completion.spanId,
          parentKind: "local",
        }),
      );
      expect(getActiveDiagnosticTraceContext()).toBeUndefined();
    },
  );

  it.each(["idle", "busy"])(
    "keeps the reserved completion as parent when the Gateway is %s",
    async (state) => {
      const active = state === "busy" ? activeOperation("requester") : undefined;
      const completion = createDiagnosticTraceContext();
      const input = runWithDiagnosticTraceContext(completion, () => reserveSource());
      const turn = withSessionTurn(
        { sessionKey: key, sessionId: "requester", controllerInput: input },
        async () => createDiagnosticTraceContextFromActiveScope(),
      );
      if (active) {
        expect(input.phase).toBe("waiting");
        active.complete();
      }
      expect(await turn).toMatchObject({
        traceId: completion.traceId,
        parentSpanId: completion.spanId,
        parentKind: "local",
      });
    },
  );

  it.each(["followup", "steer"] as const)(
    "drains %s under its own trace, not the finishing turn's",
    async (mode) => {
      const active = activeOperation("draining");
      const queued = source("follow-up");
      const trace = mode === "steer" ? createDiagnosticTraceContext() : undefined;
      const dispatched = vi.fn();
      const dispatch = async () => {
        dispatched(getActiveDiagnosticTraceContext());
      };
      const settings = { mode, debounceMs: 0 };
      if (mode === "steer") {
        const steer = runWithDiagnosticTraceContext(trace, () =>
          reserveSteerCandidate(key, queued, settings, dispatch),
        );
        assert(steer);
        expect(await steer.admit()).toBe("steer");
        steer.fallback();
      } else {
        enqueueFollowupRun(key, queued, settings, "none", dispatch);
      }
      ownedInputs.push(queued.controllerInput!);
      expect(dispatched).not.toHaveBeenCalled();
      runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () => active.complete());
      await queued.controllerInput!.settlement.promise;
      expect(dispatched).toHaveBeenCalledExactlyOnceWith(trace);
    },
  );

  it("does not pass a yielding turn's transcript writer to its queued follow-up", async () => {
    const active = activeOperation("publishing");
    const released = createDeferredCore();
    ownedTranscriptWriteContext.run({ withTranscriptWrite: async (write) => write() }, () =>
      registerReplyOperationSuccessorBarrier({
        operation: active,
        sessionId: active.sessionId,
        sessionKeys: [key],
        start: () => released.promise,
      }),
    );
    const queued = source("Continue after publication");
    const dispatched = vi.fn();
    enqueueFollowupRun(key, queued, { mode: "followup", debounceMs: 0 }, "none", async () => {
      dispatched(ownedTranscriptWriteContext.getStore());
    });
    ownedInputs.push(queued.controllerInput!);
    active.complete();
    expect(dispatched).not.toHaveBeenCalled();
    released.resolve(undefined);
    await queued.controllerInput!.settlement.promise;
    expect(dispatched).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  describe("queued turn whose dispatcher's work scope closes while it waits", () => {
    function blockBehindYieldingTurn(sessionId: string) {
      const active = activeOperation(sessionId);
      const released = createDeferredCore();
      registerReplyOperationSuccessorBarrier({
        operation: active,
        sessionId: active.sessionId,
        sessionKeys: [key],
        start: () => released.promise,
      });
      return () => {
        active.complete();
        released.resolve(undefined);
      };
    }

    function queueTurnIn(
      dispatcherWork: AsyncWorkScope,
      sessionId: string,
      abortSignal?: AbortSignal,
    ) {
      const input = reserveSource();
      const ran = vi.fn();
      const turn = dispatcherWork.run(() =>
        withSessionTurn(
          { sessionKey: key, sessionId, controllerInput: input, abortSignal },
          async () => {
            const signal = getAsyncWorkSignal();
            ran(signal?.aborted ?? false);
            signal?.throwIfAborted();
            return "delivered";
          },
        ),
      );
      void turn.catch(() => {});
      return { turn, ran };
    }

    it.each([
      ["the dispatching turn's cleanup", "closed-dispatcher-turn"],
      ["a plugin replacement", "closed-plugin-scope"],
    ])("still runs after %s drains that scope", async (_cause, sessionId) => {
      const release = blockBehindYieldingTurn(`${sessionId}-active`);
      const dispatcherWork = new AsyncWorkScope();
      const { turn, ran } = queueTurnIn(dispatcherWork, sessionId);
      void dispatcherWork.drain();
      release();
      await expect(turn).resolves.toBe("delivered");
      expect(ran).toHaveBeenCalledExactlyOnceWith(false);
    });

    it("still cancels when its own abort signal fires while it waits", async () => {
      const release = blockBehindYieldingTurn("cancelled-queued-active");
      const dispatcherWork = new AsyncWorkScope();
      const cancel = new AbortController();
      const { turn, ran } = queueTurnIn(dispatcherWork, "cancelled-queued", cancel.signal);
      cancel.abort(new Error("user stopped the turn"));
      void dispatcherWork.drain();
      release();
      await expect(turn).rejects.toThrow();
      expect(ran).not.toHaveBeenCalled();
    });

    it("keeps an explicitly closed scope's reason", async () => {
      const release = blockBehindYieldingTurn("explicit-close-active");
      const dispatcherWork = new AsyncWorkScope();
      const { turn } = queueTurnIn(dispatcherWork, "explicit-close");
      const reason = new Error("Gateway is closing");
      dispatcherWork.beginClose(reason);
      release();
      await expect(turn).rejects.toBe(reason);
    });
  });

  describe("people before waiting results", () => {
    /** Queues one task per name behind a running turn and returns the order they ran in. */
    async function runOrder(names: string[], onRun?: (name: string, add: Add) => void) {
      const active = activeOperation("running-turn");
      const order: string[] = [];
      const pending: Promise<void>[] = [];
      const add: Add = (name) => {
        const input = reserveSource();
        input.fromPerson = name.startsWith("person");
        pending.push(
          claimSessionControllerTask(input, () => {
            order.push(name);
            onRun?.(name, add);
          }).then(async (claim) => {
            retireSessionControllerInput(input);
            await releaseClaim(claim);
          }),
        );
      };
      names.forEach(add);
      expect(order).toEqual([]);
      active.complete();
      // The list grows while tasks add more, and the loop follows it.
      for (const settled of pending) {
        await settled;
      }
      return order;
    }
    type Add = (name: string) => void;

    it("runs people's messages next, in the order they were sent", async () => {
      expect(await runOrder(["result 1", "result 2", "person 1", "result 3", "person 2"])).toEqual([
        "person 1",
        "person 2",
        "result 1",
        "result 2",
        "result 3",
      ]);
    });

    it("lets the oldest result run after five people's messages in a row", async () => {
      let sent = 1;
      const order = await runOrder(["result 1", "result 2", "person 1"], (name, add) => {
        // Someone keeps writing: another message is always waiting.
        if (name.startsWith("person") && sent < 12) {
          add(`person ${++sent}`);
        }
      });
      const people = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, index) => `person ${from + index}`);
      expect(order).toEqual([
        ...people(1, 5),
        "result 1",
        ...people(6, 10),
        "result 2",
        ...people(11, 12),
      ]);
    });

    it("runs an earlier sixth message before a later input that keeps its place", async () => {
      const people = [1, 2, 3, 4, 5, 6].map((index) => `person ${index}`);
      expect(await runOrder([...people, "own followup"])).toEqual([...people, "own followup"]);
    });

    function queueTask(
      order: string[],
      name: string,
      kind?: Parameters<typeof claimSessionControllerTask>[2],
    ) {
      const input = reserveSource();
      input.fromPerson = name.startsWith("person");
      const claimed = claimSessionControllerTask(input, () => order.push(name), kind);
      const done = claimed.then(async (claim) => {
        retireSessionControllerInput(input);
        await releaseClaim(claim);
      });
      return { input, done };
    }

    it("runs the older result while a person's message is on hold", async () => {
      const active = activeOperation("running-turn");
      const order: string[] = [];
      const result = queueTask(order, "result");
      const person = queueTask(order, "person");
      const release = holdSessionControllerSourceWithdrawal(person.input);
      active.complete();
      await result.done;
      expect(order).toEqual(["result"]);
      release();
      await person.done;
      expect(order).toEqual(["result", "person"]);
    });

    it("holds a queued message until the chat has its awaited result", async () => {
      const active = activeOperation("running-turn");
      let awaiting = true;
      const ran: string[] = [];
      const queued = source("queued message");
      const settings = { mode: "followup" as const, debounceMs: 0 };
      enqueueFollowupRun(key, queued, settings, "none", async (run) => {
        ran.push(run.prompt);
      });
      const person = queued.controllerInput!;
      person.fromPerson = true;
      person.chatAwaitsResult = () => awaiting;
      ownedInputs.push(person);
      const result = queueTask(ran, "result");
      active.complete();
      await result.done;
      person.mailbox.wake();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(ran).toEqual(["result"]);
      awaiting = false;
      person.mailbox.wake();
      await vi.waitFor(() => expect(ran).toEqual(["result", "queued message"]));
    });

    it("wakes every agent's chat that shares a name", () => {
      const wakes = ["main", "work"].map((agentId) => {
        const input = reserveSessionControllerSource("global", {
          policy: { mode: "followup" },
          target: captureSessionTarget({
            storeScope: `store-${agentId}`,
            sessionKey: "global",
            incarnation: `session-${agentId}`,
            agentId,
          }),
        });
        ownedInputs.push(input);
        return vi.spyOn(input.mailbox, "wake");
      });
      wakeSessionControllerMailboxes("global");
      for (const wake of wakes) {
        expect(wake).toHaveBeenCalled();
      }
    });

    it("lets results behind a held one run while people keep writing", async () => {
      const active = activeOperation("running-turn");
      const order: string[] = [];
      const held = queueTask(order, "held result");
      const release = holdSessionControllerSourceWithdrawal(held.input);
      const behind = queueTask(order, "result behind");
      const people = Array.from({ length: 7 }, (_, index) =>
        queueTask(order, `person ${index + 1}`),
      );
      active.complete();
      await Promise.all([behind.done, ...people.map((person) => person.done)]);
      expect(order.indexOf("result behind")).toBe(5);
      expect(order).not.toContain("held result");
      release();
      await held.done;
      expect(order.at(-1)).toBe("held result");
    });

    function finishPreparing(
      order: string[],
      input: ReturnType<typeof reserveSource>,
      name: string,
    ) {
      input.fromPerson = true;
      return claimSessionControllerTask(input, () => order.push(name)).then(async (claim) => {
        retireSessionControllerInput(input);
        await releaseClaim(claim);
      });
    }

    it.each([0, 5])(
      "keeps an attachment message before a later text after %i people's messages",
      async (earlier) => {
        const active = activeOperation("running-turn");
        const order: string[] = [];
        const people = Array.from({ length: earlier }, (_, index) =>
          queueTask(order, `person ${index + 1}`),
        );
        const held = queueTask(order, "held result");
        const release = holdSessionControllerSourceWithdrawal(held.input);
        const attachment = reserveSource();
        const text = queueTask(order, "person text");
        active.complete();
        await Promise.all(people.map((person) => person.done));
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        const sent = people.map((_, index) => `person ${index + 1}`);
        expect(order).toEqual(sent);
        const attachmentDone = finishPreparing(order, attachment, "person attachment");
        release();
        await Promise.all([held.done, attachmentDone, text.done]);
        expect(order.filter((name) => name !== "held result")).toEqual([
          ...sent,
          "person attachment",
          "person text",
        ]);
        expect(order).toHaveLength(earlier + 3);
      },
    );

    it("runs the text once an earlier attachment message is dropped", async () => {
      const active = activeOperation("running-turn");
      const order: string[] = [];
      const result = queueTask(order, "result");
      const attachment = reserveSource();
      const text = queueTask(order, "person text");
      active.complete();
      await result.done;
      expect(order).toEqual(["result"]);
      retireSessionControllerInput(attachment);
      await text.done;
      expect(order).toEqual(["result", "person text"]);
    });

    it("lets a person pass a waiting input that never got a sender mark", async () => {
      const active = activeOperation("running-turn");
      const order: string[] = [];
      const voice = queueTask(order, "voice wake");
      voice.input.fromPerson = undefined;
      const person = queueTask(order, "person");
      active.complete();
      await Promise.all([voice.done, person.done]);
      expect(order).toEqual(["person", "voice wake"]);
    });

    it("runs the older result while a barrier keeps a person's follow-up waiting", async () => {
      const active = activeOperation("running-turn");
      const barrier = createDeferredCore();
      registerFollowupAdmissionBarrier(active, barrier.promise);
      const order: string[] = [];
      const result = queueTask(order, "result");
      const person = queueTask(order, "person", "queued_followup");
      active.complete();
      try {
        await vi.waitFor(() => expect(order).toEqual(["result"]));
      } finally {
        barrier.resolve(undefined);
      }
      await Promise.all([result.done, person.done]);
      expect(order).toEqual(["result", "person"]);
    });

    it("picks a person's message after a stuck turn is retired", async () => {
      const stuck = reserveSource();
      const mailboxClaim = await claimSessionControllerTask(stuck, () => {});
      const operation = activeOperation("stuck-turn", { mailboxClaim });
      operation.registerTerminalProducerFence(async () => true);
      const order: string[] = [];
      const result = queueTask(order, "result");
      const person = queueTask(order, "person");
      expect(await operation.retireAdmissionAfterFencing()).toBe(true);
      await Promise.all([person.done, result.done]);
      expect(order).toEqual(["person", "result"]);
    });

    it("counts only the messages that something else waited behind", async () => {
      const order = await runOrder(
        ["person 1", "person 2", "person 3", "person 4", "person 5", "person 6"],
        (name, add) => {
          if (name === "person 4") {
            add("result 1");
          }
        },
      );
      expect(order.at(-1)).toBe("result 1");
    });

    it("does not count a turn that was put back before it started", async () => {
      const active = activeOperation("running-turn");
      const order: string[] = [];
      const result = queueTask(order, "result");
      const putBack = reserveSource();
      putBack.fromPerson = true;
      const first = claimSessionControllerTask(putBack, () => {});
      const people = [2, 3, 4, 5].map((index) => queueTask(order, `person ${index}`));
      active.complete();
      const claim = await first;
      expect(deferSessionControllerClaimBeforeExecution(claim)).toBe(true);
      // The turn asks again before the queue picks the next one, as a refused start does.
      const release = releaseClaim(claim);
      const again = claimSessionControllerTask(putBack, () => order.push("person 1")).then(
        async (retried) => {
          retireSessionControllerInput(putBack);
          await releaseClaim(retried);
        },
      );
      await Promise.all([release, again, result.done, ...people.map((person) => person.done)]);
      expect(order).toEqual(["person 1", "person 2", "person 3", "person 4", "person 5", "result"]);
    });

    it("lets an older result run when a person's turn keeps being put back", async () => {
      const active = activeOperation("running-turn");
      const order: string[] = [];
      const result = queueTask(order, "result");
      const person = reserveSource();
      person.fromPerson = true;
      const ask = () => claimSessionControllerTask(person, () => {});
      let next = ask();
      active.complete();
      for (let tries = 0; tries < 20 && !order.length; tries++) {
        const claim = await next;
        expect(deferSessionControllerClaimBeforeExecution(claim)).toBe(true);
        const release = releaseClaim(claim);
        next = ask();
        await release;
      }
      expect(order).toEqual(["result"]);
      await result.done;
      const last = await next;
      retireSessionControllerInput(person);
      await releaseClaim(last);
    });

    it("lets an older result run when a group that keeps being put back grows", async () => {
      const active = activeOperation("running-turn");
      const order: string[] = [];
      const result = queueTask(order, "result");
      let tries = 0;
      const dispatch = async (run: FollowupRun) => {
        if (order.length || tries >= 20) {
          return;
        }
        tries++;
        addPerson();
        rejectQueuePreparation(run, new FollowupRunDeferredError("busy"));
      };
      const addPerson = () => {
        const run = source(`person ${tries}`);
        const settings = { mode: "collect" as const, debounceMs: 0 };
        expect(enqueueFollowupRun(key, run, settings, "none", dispatch)).toBe(true);
        run.controllerInput!.fromPerson = true;
        ownedInputs.push(run.controllerInput!);
      };
      addPerson();
      active.complete();
      await result.done;
      expect(tries).toBeGreaterThan(1);
      expect(tries).toBeLessThan(20);
    });

    it.each(["result", "person"])(
      "holds a queued %s but not a live turn while a restart is pending",
      async (held) => {
        const active = activeOperation("running-turn");
        const order: string[] = [];
        const queued = source(held);
        const settings = { mode: "followup" as const, debounceMs: 0 };
        const dispatch = async (run: typeof queued) => {
          order.push(run.prompt);
        };
        const queueHeld = () => {
          expect(enqueueFollowupRun(key, queued, settings, "none", dispatch)).toBe(true);
          const input = queued.controllerInput!;
          input.fromPerson = held === "person";
          ownedInputs.push(input);
        };
        // The live turn is behind a queued result, or ahead of a queued message from a person.
        if (held === "result") {
          queueHeld();
        }
        const live = queueTask(order, held === "result" ? "person live" : "result live");
        if (held === "person") {
          queueHeld();
        }
        const restart = beginGatewayRestartSignalAdmission();
        assert(restart);
        try {
          active.complete();
          await live.done;
          await new Promise((resolve) => {
            setImmediate(resolve);
          });
          expect(order).toEqual([held === "result" ? "person live" : "result live"]);
        } finally {
          restart.rollback();
        }
        await vi.waitFor(() => expect(order.at(-1)).toBe(held));
        expect(order).toHaveLength(2);
      },
    );
  });

  it("keeps participating inputs separate from owner collect batches and steering", async () => {
    const active = activeOperation("participation-predecessor");
    const runs = [
      source("owner before"),
      source("guest first"),
      source("guest second"),
      source("owner after"),
    ];
    const ceiling = { kind: "send" as const, profileId: "guest", sessionKey: key };
    const authority = createTestOperatorAuthority({
      canonicalIdentity: null,
      profileId: "guest",
      scopes: [],
      participationCeiling: {
        ...ceiling,
        tools: ["read"],
        permission: "workspace",
        source: {
          agentId: "main",
          sessionId: "test",
          lifecycleRevision: null,
          creatorProfileId: "creator",
          root: "/synthetic",
        },
      },
    });
    runs[1]!.operatorAuthority = authority;
    runs[2]!.operatorAuthority = authority;
    const dispatched: typeof runs = [];
    const dispatch = async (run: ReturnType<typeof source>) => {
      dispatched.push(run);
    };
    const settings = { mode: "collect" as const, debounceMs: 0 };
    for (const run of runs) {
      expect(enqueueFollowupRun(key, run, settings, "none", dispatch)).toBe(true);
      ownedInputs.push(run.controllerInput!);
    }
    expect(runs[1]!.controllerInput!.policy.mode).toBe("followup");
    expect(await inject(runs[1]!.controllerInput!).admit()).toBe(false);
    active.complete();
    await runs.at(-1)!.controllerInput!.settlement.promise;
    await runs.at(-1)!.controllerInput!.claim?.settlement.promise;
    expect(dispatched).toEqual(runs);
    expect(dispatched.map((run) => run.prompt)).toEqual([
      "owner before",
      "guest first",
      "guest second",
      "owner after",
    ]);
  });
  it.each([-90_000, 90_000])(
    "preserves the debounce window after a %d ms wall-clock step",
    async (step) => {
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      const run = source("debounced follow-up");
      const dispatch = vi.fn(async () => {});
      enqueueFollowupRun(key, run, { mode: "followup", debounceMs: 500 }, "none", dispatch, false);
      ownedInputs.push(run.controllerInput!);

      vi.setSystemTime(Date.now() + step);
      scheduleFollowupDrain(key, dispatch);
      await vi.advanceTimersByTimeAsync(499);
      expect(dispatch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(dispatch).toHaveBeenCalledOnce();
    },
  );

  it("drains a re-enqueued incognito followup from its original owner", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:dashboard:incognito-recovery-mailbox";
    const sessionId = "incognito-recovery-session";
    const active = activeOperation(sessionId, {
      sessionKey,
      target: captureSessionTarget({
        storeScope: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main" }),
        sessionKey,
        agentId: "main",
        incarnation: sessionId,
      }),
    });
    const owner = getSessionControllerEntryForOperation(active);
    const retry = createQueueTestRun({ prompt: "Deliver the missing source reply." });
    retry.run = { ...retry.run, agentId: "main", sessionKey, sessionId };
    const delivered: string[] = [];
    const dispatch = vi.fn(async (run: typeof retry) => {
      delivered.push(run.prompt);
    });
    expect(
      enqueueFollowupRun(
        sessionKey,
        retry,
        { mode: "followup", debounceMs: 0 },
        "none",
        dispatch,
        false,
        { position: "front" },
      ),
    ).toBe(true);
    if (retry.controllerInput) {
      ownedInputs.push(retry.controllerInput);
    }
    scheduleFollowupDrain(sessionKey, dispatch, owner);
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual([]);
    active.complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual(["Deliver the missing source reply."]);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each(["ready", "task", "unbound-task"] as const)(
    "releases the consumed %s callback before a source retry",
    async (kind) => {
      const input = reserveSource();
      const run = source("retry after preflight refusal");
      if (kind !== "unbound-task") {
        bindSessionControllerSource(input, run);
      }
      const request = () =>
        kind === "ready"
          ? claimSessionControllerInput(run)
          : claimSessionControllerTask(input, () => {});
      const first = await request();
      expect(deferSessionControllerClaimBeforeExecution(first)).toBe(true);
      await releaseClaim(first);
      expect(input.mailbox.claim).toBeUndefined();
      const retried = await request();
      expect(retried).not.toBe(first);
      expect(retried.inputs).toContain(input);
    },
  );
  it.each(["run", "adapter"] as const)(
    "retains the exact queued input after its %s assertion refuses without revocation",
    async (owner) => {
      let failure: Error | undefined;
      const signal = new AbortController().signal;
      const authority = {
        canonicalIdentity: null,
        profileId: "queued-person",
        scopes: ["operator.write"],
        grant: decideTurnGrant(["operator.write"]),
        signal,
        assertCurrent() {
          if (failure) {
            throw failure;
          }
        },
      };
      const input = reserveSource(owner === "adapter" ? { adapter: { authority } } : {});
      const run = source("keep this queued message");
      if (owner === "run") {
        run.operatorAuthority = authority;
      }
      bindSessionControllerSource(input, run);
      for (const refusal of [
        new GatewayOperatorAccessUnavailableError(),
        new Error("internal SDK assertion failure"),
      ]) {
        const claim = await claimSessionControllerInput(run);
        failure = refusal;
        expect(() => authority.assertCurrent()).toThrow(refusal);
        expect(deferSessionControllerClaimBeforeExecution(claim)).toBe(true);
        await releaseClaim(claim);
        expect(input.phase).toBe("waiting");
        expect(input.custody.completed).not.toBe(true);
        expect(input.abortSignal.aborted).toBe(false);
        failure = undefined;
      }
      const recovered = await claimSessionControllerInput(run);
      expect(recovered.inputs).toContain(input);
      await releaseClaim(recovered);
      expect(input.phase).toBe("consumed");
    },
  );

  it("retires a queued injection before releasing its receipt when live authority rejects", async () => {
    const active = activeOperation("active");
    const authority = revocableAuthority("source authority revoked", () => active.complete());
    const input = reserveSource({
      policy: { mode: "followup", debounceMs: 0 },
      adapter: { authority: authority.authority },
    });
    const run = source("must not execute");
    bindSessionControllerSource(input, run);
    const dispatch = vi.fn(async () => {});
    const injection = reserveSteerCandidate(
      key,
      run,
      { mode: "followup", debounceMs: 0 },
      dispatch,
    );
    authority.revoke();
    await expect(injection?.admit()).resolves.toBe("cancelled");
    await captureSessionControllerSourceSettlement(input);
    expect(dispatch).not.toHaveBeenCalled();
    expect(findSessionControllerEntry(key)).toBeUndefined();
  });
  it("admits a waiting turn while an interrupt-priority source finishes its reply", async () => {
    const replying = interruptSource();
    const next = reserveSource();
    const claim = claimSessionControllerTask(next, () => {});
    try {
      releaseSessionControllerSourceTurn(replying);
      expect(next.claim).toBeDefined();
    } finally {
      retireSessionControllerInput(replying);
      releaseSessionControllerClaim(await claim);
    }
  });

  it("lets a newer message pass a paused interrupt until that one is resumed", async () => {
    const running = activeOperation("running");
    const paused = interruptSource();
    const pausedClaim = claimSessionControllerTask(paused, () => {});
    paused.paused = true;
    const newer = reserveSource();
    const newerClaim = claimSessionControllerTask(newer, () => {});
    running.complete();
    await vi.waitFor(() => expect(newer.claim).toBeDefined());
    expect(paused.claim).toBeUndefined();
    await releaseClaim(await newerClaim);
    expect(paused.claim).toBeUndefined();
    paused.paused = undefined;
    paused.mailbox.wake();
    await releaseClaim(await pausedClaim);
  });

  it("stops optional maintenance for the next message, not for a paused one", async () => {
    const maintenance = reserveSource({ adapter: { optionalMaintenance: true } });
    const claim = await claimSessionControllerTask(maintenance, () => {});
    const paused = reserveSource();
    paused.paused = true;
    const pausedClaim = claimSessionControllerTask(paused, () => {});
    expect(claim.abortController.signal.aborted).toBe(false);
    const nextClaim = claimSessionControllerTask(reserveSource(), () => {});
    expect(claim.abortController.signal.aborted).toBe(true);
    await releaseClaim(claim);
    await releaseClaim(await nextClaim);
    expect(paused.claim).toBeUndefined();
    paused.paused = undefined;
    paused.mailbox.wake();
    await releaseClaim(await pausedClaim);
  });

  it("reserves interrupt D before A settles, then keeps B,C in original order", async () => {
    const a = activeOperation("a");
    const order: string[] = [];
    const drained = createDeferredCore();
    const dispatch = async (run: ReturnType<typeof source>) => {
      order.push(run.prompt);
      if (run.prompt === "C") {
        drained.resolve();
      }
    };
    const queued = [source("B"), source("C")];
    for (const run of queued) {
      enqueueFollowupRun(key, run, { mode: "followup", debounceMs: 0 }, "none", dispatch);
    }
    const older = interruptSource("old");
    const d = interruptSource(" D ");
    retireSessionControllerInput(older);
    expect(getExistingSessionControllerMailbox(key)?.priority).toBe(d);
    a.complete();
    expect(order).toEqual([]);
    const run = source("D");
    bindSessionControllerSource(d, run);
    const claim = await claimSessionControllerInput(run);
    expect(claim.inputs).toEqual([d]);
    expect(order).toEqual([]);
    releaseSessionControllerClaim(claim);
    await drained.promise;
    expect(order).toEqual(["B", "C"]);
    await queued[1]!.controllerInput!.settlement.promise;
    await queued[1]!.controllerInput!.claim?.settlement.promise;
    expect(Boolean(findSessionControllerEntry(key))).toBe(false);
  });
  it("preserves exact protocol identities and withdrawal custody before payload exists", () => {
    const cancel = vi.fn();
    const input = reserveSource({
      protocolRunId: " id ",
      adapter: { cancel },
    });
    expect(input.protocolRunId).toBe(" id ");
    expect(getExistingSessionControllerMailbox(key)?.entries).toEqual([input]);
    const release = holdSessionControllerSourceWithdrawal(input);
    expect(abortSessionControllerInput(input, undefined)).toBe(false);
    release();
    release();
    expect(abortSessionControllerInput(input, undefined)).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(findSessionControllerEntry(key)).toBeUndefined();
  });
  it("collects followups across a pending cost reply that yielded its turn", async () => {
    const active = activeOperation("collect-cost-predecessor");
    const settings = { mode: "collect" as const, debounceMs: 0 };
    const trace = createDiagnosticTraceContext();
    const dispatched = vi.fn();
    const dispatch = async (run: ReturnType<typeof source>) => {
      dispatched(run.prompt, getActiveDiagnosticTraceContext());
    };
    const after = source("after cost");
    enqueueFollowupRun(key, source("before cost"), settings, "none", dispatch);
    releaseSessionControllerSourceTurn(reserveSource({ policy: settings }));
    runWithDiagnosticTraceContext(trace, () =>
      enqueueFollowupRun(key, after, settings, "none", dispatch),
    );
    active.complete();
    await after.controllerInput!.settlement.promise;
    await after.controllerInput!.claim?.settlement.promise;
    expect(dispatched).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/before cost.*after cost/s),
      trace,
    );
  });
  it("runs an explicit source task between collect-mode followups instead of collecting its payload", async () => {
    const active = activeOperation("collect-task-predecessor");
    const order: string[] = [];
    const dispatch = async (run: ReturnType<typeof source>) => {
      order.push(run.prompt);
    };
    const before = source("before task");
    const native = source("native task payload");
    const after = source("after task");
    const settings = { mode: "collect" as const, debounceMs: 0 };
    for (const run of [before, native, after]) {
      expect(enqueueFollowupRun(key, run, settings, "none", dispatch)).toBe(true);
      ownedInputs.push(run.controllerInput!);
    }
    const input = native.controllerInput!;
    const task = claimSessionControllerTask(input, () => {
      order.push("native task");
    });
    void task.catch(() => {});
    expect(order).toEqual([]);
    active.complete();
    const taskClaim = await task;
    expect(order).toEqual(["before task", "native task"]);
    await releaseClaim(taskClaim);
    await after.controllerInput!.settlement.promise;
    await after.controllerInput!.claim?.settlement.promise;
    expect(order).toEqual(["before task", "native task", "after task"]);
  });
  it("does not replay a selected input when asynchronous source adoption fails", async () => {
    const run = source("do once");
    const settled = createDeferredCore();
    run.turnAdoptionLifecycle = { onAdopted: () => {}, onSettled: () => settled.resolve() };
    const dispatched = vi.fn(async () => {
      throw new Error("custody failed after side effects");
    });
    enqueueFollowupRun(key, run, { mode: "followup", debounceMs: 0 }, "none", dispatched);
    await settled.promise;
    await captureSessionControllerSourceSettlement(run.controllerInput!);
    await run.controllerInput!.claim?.settlement.promise;
    expect(findSessionControllerEntry(key)).toBeUndefined();
    expect(dispatched).toHaveBeenCalledOnce();
  });
});

it("clearFollowupQueue retains delayed native injection and source adoption until actual cleanup", async () => {
  const run = source("delayed native input");
  const adopted = createDeferredCore();
  const settled = vi.fn();
  run.turnAdoptionLifecycle = { onAdopted: () => adopted.promise, onSettled: settled };
  const reservation = reserveSteerCandidate(
    key,
    run,
    { mode: "steer", debounceMs: 0 },
    async () => {},
  );
  assert(reservation, "Missing injection reservation");
  expect(await reservation.admit()).toBe("steer");
  const input = run.controllerInput;
  assert(input, "Missing source input");
  const injection = input.injection;
  const adoption = admitFollowupRunLifecycle(run);
  clearFollowupQueue(key, "reset");
  expect(input.mailbox.entries).toContain(input);
  expect(input.injection).toBe(injection);
  expect(settled).not.toHaveBeenCalled();
  reservation.accepted(true);
  reservation.consume("consumed");
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  expect(input.mailbox.entries).toContain(input);
  adopted.resolve();
  await adoption;
  await captureSessionControllerSourceSettlement(input);
  expect(settled).toHaveBeenCalledOnce();
  expect(input.mailbox.entries).not.toContain(input);
});

function earlySource(adapter?: Parameters<typeof reserveSessionControllerSource>[1]["adapter"]) {
  return reserveSource({
    protocolRunId: " exact source ",
    adapter,
  });
}

describe("early source injection custody", () => {
  it("lets a steer inject behind an older source committed to a later turn", async () => {
    const settings = { mode: "steer" as const, debounceMs: 0 };
    const older = source("queued for the next turn");
    const newer = source("steer the current turn");
    expect(enqueueFollowupRun(key, older, settings, "none", async () => {}, false)).toBe(true);
    const steer = reserveSteerCandidate(key, newer, settings, async () => {});
    expect(steer).toBeDefined();
    await expect(steer?.admit()).resolves.toBe("steer");
    steer?.fallback();
  });

  it.each([false, true])("preserves injection FIFO with interrupt=%s", async (withInterrupt) => {
    const first = earlySource();
    const interrupt = withInterrupt ? interruptSource(" interrupt ") : undefined;
    const last = earlySource();
    const c = inject(last);
    const { admitted, pending } = observeAdmission(c);
    const b = interrupt && inject(interrupt);
    const a = inject(first);
    if (b) {
      await expect(b.admit()).resolves.toBe(true);
      b.finish(false);
      await Promise.resolve();
      expect(admitted).not.toHaveBeenCalled();
    }
    await expect(a.admit()).resolves.toBe(true);
    expect(admitted).not.toHaveBeenCalled();
    a.finish(false);
    if (!b) {
      await expect(inject(first).admit()).resolves.toBe(false);
    }
    await expect(pending).resolves.toBe(true);
  });

  it("claims an earlier source while a later injection awaits its reservation", async () => {
    const first = earlySource();
    const second = earlySource();
    const injection = inject(second);
    const { admitted, pending } = observeAdmission(injection);
    expect(admitted).not.toHaveBeenCalled();
    const claim = tryClaimSessionControllerTask(first);
    expect(claim?.inputs).toEqual([first]);
    expect(first.mailbox.claim).toBe(claim);
    await expect(pending).resolves.toBe(true);
    expect(first.claim).toBe(claim);
    expect([first.phase, second.phase]).toEqual(["claimed", "injecting"]);
    expect(admitted).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("serializes exact attempts through outcome, without synthesizing FollowupRun", async () => {
    const first = earlySource();
    const second = earlySource();
    const a = inject(first);
    const b = inject(second);
    expect(await a.admit()).toBe(true);
    expect(first.source).toBeUndefined();
    expect(await a.admit()).toBe(false);
    expect(await inject(first).admit()).toBe(false);
    const { admitted, pending: next } = observeAdmission(b);
    a.accepted(true);
    a.accepted(false);
    await Promise.resolve();
    expect(admitted).not.toHaveBeenCalled();
    await expect(claimSessionControllerTask(first, () => {})).rejects.toThrow(/injection/);
    a.finish(true);
    expect(await next).toBe(true);
    expect([first.phase, second.phase]).toEqual(["consumed", "injecting"]);
    a.accepted(true);
    a.finish(true);
    expect(second.abortSignal.aborted).toBe(false);
    b.accepted(false);
    b.finish(false);
    const claim = await claimSessionControllerTask(second, () => {});
    expect(claim.inputs).toEqual([second]);
  });

  it("lets a later source go once the runtime has an earlier one it has not read", async () => {
    const first = earlySource();
    const second = earlySource();
    const a = inject(first);
    const b = inject(second);
    a.submitted();
    const { admitted, pending } = observeAdmission(b);
    await new Promise(setImmediate);
    expect(admitted).not.toHaveBeenCalled();
    expect(await a.admit()).toBe(true);
    a.submitted();
    expect(await pending).toBe(true);
    expect([first.phase, second.phase]).toEqual(["injecting", "injecting"]);

    b.finish(false);
    a.finish(false);
    const claim = await claimSessionControllerTask(first, () => {});
    expect(claim.inputs).toEqual([first]);
    expect(second.phase).toBe("preparing");
  });

  it("keeps uncertain cancelled native work until finish and joins source cleanup", async () => {
    const cleanup = createDeferredCore();
    const cancel = vi.fn();
    const settled = vi.fn(() => cleanup.promise);
    const input = earlySource({ cancel, onSettled: settled });
    const injection = inject(input);
    expect(await injection.admit()).toBe(true);
    const reason = createAgentRunRestartAbortError();
    expect(abortSessionControllerInput(input, reason)).toBe(true);
    expect(abortSessionControllerInput(input, reason)).toBe(false);
    injection.accepted(false);
    expect(input.phase).toBe("injecting");
    expect(settled).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    const receipt = captureSessionControllerSourceSettlement(input);
    const completed = vi.fn();
    void receipt.then(completed);
    injection.finish(true);
    expect(settled).toHaveBeenCalledOnce();
    expect(input.mailbox.entries).toContain(input);
    await Promise.resolve();
    expect(completed).not.toHaveBeenCalled();
    cleanup.resolve();
    await receipt;
    expect(input.mailbox.entries).not.toContain(input);
    expect(await inject(input).admit()).toBe(false);
  });

  it.each(["revoked", "cancelled"] as const)(
    "settles a %s waiting injection without consuming its predecessor",
    async (outcome) => {
      const first = earlySource();
      const authority = revocableAuthority("source revoked");
      const second = earlySource({ authority: authority.authority });
      if (outcome === "revoked") {
        const hold = holdSessionControllerSourceWithdrawal(second);
        expect(await inject(second).admit()).toBe(false);
        expect(second.phase).toBe("preparing");
        hold.release();
      }
      const a = inject(first);
      expect(await a.admit()).toBe(true);
      const b = inject(second);
      const admission = b.admit();
      if (outcome === "revoked") {
        const rejected = expect(admission).resolves.toBe(false);
        authority.revoke();
        a.finish(true);
        await rejected;
        expect(second.injection).toBeUndefined();
      } else {
        abortSessionControllerInput(second, "stop");
        expect(await admission).toBe(false);
      }
      await captureSessionControllerSourceSettlement(second);
      if (outcome === "revoked") {
        expect(second.phase).toBe("consumed");
        expect(await inject(second).admit()).toBe(false);
      } else {
        expect(first).toMatchObject({ phase: "injecting", abortSignal: { aborted: false } });
        a.finish(true);
      }
    },
  );
});

describe("committed source withdrawal", () => {
  it("releases a held input after its owner explicitly cancels it", async () => {
    const cancel = vi.fn();
    const input = earlySource({ cancel });
    const hold = holdSessionControllerSourceWithdrawal(input);
    const reason = new Error("input producer completed");
    expect(abortSessionControllerInput(input, reason, () => {}, true)).toBe(true);
    await captureSessionControllerSourceSettlement(input);
    expect(input.withdrawalHolds).toBe(0);
    expect(hold.commit(reason)).toBe(false);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    const bind = () => bindSessionControllerSource(input, source("late preparation"));
    await expect(Promise.resolve().then(bind)).rejects.toBe(reason);
  });

  it("commits after revocation and retirement without touching a same-ID successor", async () => {
    const authority = new AbortController();
    const cancel = vi.fn();
    const input = earlySource({
      authority: {
        signal: authority.signal,
        assertCurrent: () => authority.signal.throwIfAborted(),
      },
      cancel,
    });
    const hold = holdSessionControllerSourceWithdrawal(input);
    expect(() => holdSessionControllerSourceWithdrawal(input)).toThrow(/unavailable/);
    const selected = vi.fn();
    const queued = claimSessionControllerTask(input, selected);
    const revoked = new Error("execution authority revoked by committed publication");
    const rejected = expect(queued).rejects.toBe(revoked);
    authority.abort(revoked);
    retireSessionControllerInput(input);
    const successor = earlySource();
    const discarded = new Error("committed discard");
    cancel.mockImplementation(() => {
      expect(hold.commit(discarded)).toBe(false);
      hold.release();
      expect(selected).not.toHaveBeenCalled();
    });
    expect(input.mailbox.entries).toContain(input);
    expect(hold.commit(discarded)).toBe(true);
    expect(hold.commit(discarded)).toBe(false);
    await rejected;
    await captureSessionControllerSourceSettlement(input);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(discarded);
    expect(input.withdrawalHolds).toBe(0);
    expect(selected).not.toHaveBeenCalled();
    expect(successor).toMatchObject({ phase: "preparing", abortSignal: { aborted: false } });
  });

  it("releases a failed discard back to the same usable source", async () => {
    const input = earlySource();
    const hold = holdSessionControllerSourceWithdrawal(input);
    const selected = vi.fn();
    const pending = claimSessionControllerTask(input, selected);
    expect(selected).not.toHaveBeenCalled();
    expect(() =>
      hold.cancel(() => {
        throw new Error("DB precommit refused");
      }),
    ).toThrow(/refused/);
    hold();
    hold.release();
    const claim = await pending;
    expect(claim.inputs).toEqual([input]);
    expect(input.abortSignal.aborted).toBe(false);
    expect(hold.commit("late callback")).toBe(false);
    expect(selected).toHaveBeenCalledOnce();
  });
});

it("releases a settled mailbox claim and tool authority while the reply operation is still referenced", async () => {
  const ownerWork = createDeferredCore();
  const {
    operation: completedOperation,
    settledClaim,
    settledAuthority,
  } = await (async () => {
    const input = reserveSessionControllerSource(key, { policy: { mode: "followup" } });
    const claim = await claimSessionControllerTask(input, () => {});
    const operation = activeOperation("settled-claim", { mailboxClaim: claim });
    const authority = {
      requesterPrincipalKey: "requester",
      fingerprint: () => "fingerprint",
      fingerprintAsync: async () => "fingerprint",
      project: () => "fingerprint",
    };
    await operation.bindToolAuthoritySnapshotAsync(authority);
    operation.completeWithAfterClearBarrier(ownerWork.promise);
    await releaseClaim(claim);
    await input.settlement.promise;
    return {
      operation,
      settledClaim: new WeakRef(claim),
      settledAuthority: new WeakRef(authority),
    };
  })();

  try {
    expect(completedOperation.result?.kind).toBe("completed");
    await expectLiveObjects([settledAuthority], 1);
  } finally {
    ownerWork.resolve();
  }
  await completedOperation.ownerSettlement;
  await expectCollected(settledClaim, settledAuthority);
  expect(completedOperation.requesterPrincipalKey).toBe("requester");
});

describe("exact source cancellation authority", () => {
  it.for(["owner", "joining owner", "different reset", "failure", "cleanup", "stop"] as const)(
    "only treats the adopting operation’s own reset as expected cleanup (%s)",
    async (kind) => {
      const input = reserveSessionControllerSource(key, { policy: { mode: "followup" } });
      const run = source("waiting result");
      const reason = createAgentRunDirectAbortError(kind === "stop" ? "user-stop" : "reset");
      const expected = kind === "owner" || kind === "joining owner";
      const separate =
        kind === "stop"
          ? reason
          : kind === "different reset"
            ? createAgentRunDirectAbortError("reset")
            : new Error("independent failure");
      const failure = expected || kind === "cleanup" ? reason : separate;
      const claim = await claimSessionControllerTask(input, () => {});
      const operation = activeOperation("reset-adoption", {
        mailboxClaim: claim,
        upstreamAbortSignal: claim.abortController.signal,
      });
      const settled = vi.fn(() => {
        if (kind === "cleanup") {
          throw separate;
        }
      });
      run.turnAdoptionLifecycle = {
        async onAdopted() {
          operation.abort(reason);
          if (kind !== "owner") {
            completeFollowupRunLifecycle(run);
          }
          expect(settled).not.toHaveBeenCalled();
          throw failure;
        },
        onSettled: settled,
      };
      bindSessionControllerSource(input, run);
      attachSessionControllerInputOperation(run, operation);
      try {
        await expect(admitFollowupRunLifecycle(run)).rejects.toBe(failure);
        expect(operation.abortSignal.reason).toBe(reason);
      } finally {
        operation.complete();
        releaseSessionControllerClaim(claim);
      }
      const final = captureSessionControllerSourceSettlement(input);
      if (expected) {
        await expect(final).resolves.toBeUndefined();
        await expect(claim.settlement.promise).resolves.toBeUndefined();
      } else {
        await expect(final).rejects.toBe(separate);
        await expect(claim.settlement.promise).rejects.toMatchObject({ errors: [separate] });
      }
      expect(settled).toHaveBeenCalledOnce();
    },
  );
  it.each([
    ["restart", () => createAgentRunRestartAbortError()],
    ["timeout", () => new DOMException("execution deadline", "TimeoutError")],
    [
      "watchdog cause",
      () => new Error("stalled attempt", { cause: new Error("watchdog evidence") }),
    ],
    ["user", () => new Error("user stop")],
  ] as const)(
    "preserves %s and cancels operation/source exactly once under requester authority",
    async (_label, createReason) => {
      const authority = revocableAuthority("original operator revoked");
      const cancelSource = vi.fn();
      const input = earlySource({
        authority: authority.authority,
        cancel: cancelSource,
      });
      const claim = await claimSessionControllerTask(input, () => {});
      const operation = activeOperation("causal-operation", {
        mailboxClaim: claim,
        upstreamAbortSignal: claim.abortController.signal,
      });
      operation.setPhase("running");
      const cancelBackend = vi.fn(() => {
        expect(abortSessionControllerInput(input, "reentrant")).toBe(false);
      });
      operation.attachBackend({ kind: "embedded", cancel: cancelBackend });
      authority.revoke();
      const reason = createReason();
      expect(() =>
        abortSessionControllerInput(input, reason, () => {
          throw new Error("requester revoked");
        }),
      ).toThrow("requester revoked");
      expect(cancelBackend).not.toHaveBeenCalled();
      expect(abortSessionControllerInput(input, reason, () => {})).toBe(true);
      expect(operation.abortSignal.reason).toBe(reason);
      expect(input.abortSignal.reason).toBe(reason);
      expect(claim.abortController.signal.reason).toBe(reason);
      expect(cancelBackend).toHaveBeenCalledOnce();
      expect(cancelSource).toHaveBeenCalledExactlyOnceWith(reason);
      expect(abortSessionControllerInput(input, reason)).toBe(false);
      expect(input.mailbox.entries).toContain(input);
    },
  );

  it("refuses new abort effects for frozen operation outcomes", async () => {
    const cancel = vi.fn();
    const input = earlySource({ cancel });
    const claim = await claimSessionControllerTask(input, () => {});
    const operation = activeOperation("finishing", { mailboxClaim: claim });
    operation.freezeAbort();
    expect(abortSessionControllerInput(input, "stop")).toBe(false);
    expect(input.abortSignal.aborted).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });
});
