import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import {
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import {
  getCurrentSessionControllerOwner,
  withSessionControllerOwner,
} from "../../sessions/session-controller.context.js";
import {
  beginSessionControllerSourceInjection,
  reserveSessionControllerSource,
  retireSessionControllerInput,
  submitSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { AsyncWorkScope, captureAsyncWorkTracker } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { runActiveReplySteer } from "./agent-runner-steer-adoption.js";
import { createSteerParams } from "./agent-runner-steer-adoption.test-support.js";
import { buildInboundUserContext } from "./inbound-meta.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { enqueueFollowupRun, reserveSteerCandidate, scheduleFollowupDrain } from "./queue.js";
import {
  createQueueTestRun as createRun,
  installQueueRuntimeErrorSilencer,
} from "./queue.test-helpers.js";
import { consumePendingGroupHistory } from "./queue/ambient-context.js";
import { handoffCompletedSourceReply } from "./queue/drain.js";
import { clearFollowupQueue } from "./queue/state.js";
import { bindQueuedGroupHistory } from "./queue/types.js";

installQueueRuntimeErrorSilencer();

it.each(["static", "editable", "waiting"])("hands off bounded rows (%s)", async (mode) => {
  const editable = mode !== "static";
  const key = "agent:main:whatsapp:group:pending-group-history";
  const owner = Symbol("test-group-history");
  const changes = new Map<string, string>();
  const makeRequest = (senderId: string, bodies: string[], limit: number) => {
    const entries = bodies.map((captured) => ({
      sender: "Room",
      get body() {
        return changes.get(captured) ?? captured;
      },
    }));
    const { text, pendingGroupHistory } = buildInboundUserContext(
      { ChatType: "group", ReplyToBody: "quote-" + senderId, InboundHistory: entries },
      undefined,
      undefined,
      {
        owner,
        key,
        rowCount: entries.length,
        senders: new WeakMap(entries.map((e) => [e, [e.body]])),
        limit,
        includesSender: (ids) => senderId === "Alice" || !ids.includes("hidden"),
        ...((senderId === "Alice" || editable) && {
          retainQueuedRows: () => (entry: { body: string }) => {
            if (entry.body === "captured") {
              throw new Error("live read failed");
            }
            return entry.body;
          },
        }),
      },
    );
    const run = createRun(
      {
        prompt: "ask-" + senderId,
        originatingChannel: "whatsapp",
        originatingTo: "group",
        originatingChatType: "group",
        currentInboundContext: { text },
      },
      {
        agentId: "main",
        sessionKey: key,
        senderId,
        sourceReplyDeliveryMode: "message_tool_only",
      },
    );
    bindQueuedGroupHistory(run, pendingGroupHistory);
    return run;
  };
  const evicted = makeRequest("Alice", ["too-old", "captured", "quiet", "expired", "hidden"], 5);
  const waiting = mode === "waiting";
  const survivor = makeRequest("Bob", waiting ? ["stale", "newest"] : ["newest"], 3);
  const later = waiting ? makeRequest("Carol", [], 2) : undefined;
  const disposition = vi.fn();
  evicted.onQueueDisposition = disposition;
  const operation = createReplyOperation({
    agentId: "main",
    sessionKey: key,
    sessionId: evicted.run.sessionId,
    resetTriggered: false,
  });
  const settings = {
    mode: "followup",
    cap: waiting ? 2 : 1,
    dropPolicy: "old",
    debounceMs: 0,
  } as const;
  try {
    expect(enqueueFollowupRun(key, evicted, settings)).toBe(true);
    const input = evicted.controllerInput!;
    handoffCompletedSourceReply(operation, evicted);
    changes.set("expired", "");
    expect(enqueueFollowupRun(key, survivor, settings)).toBe(true);
    if (later) {
      changes.set("stale", "");
      expect(enqueueFollowupRun(key, later, settings)).toBe(true);
    }
    expect(survivor.controllerInput!.mailbox).toBe(input.mailbox);
    expect(disposition).toHaveBeenCalledWith("queue-cap-old");
    await input.settlement.promise;
    handoffCompletedSourceReply(operation, survivor);
    changes.set("quiet", "changed A");
    changes.set("newest", "changed B");
    const calls: FollowupRun[] = [];
    scheduleFollowupDrain(key, async (run) => {
      run.currentInboundContext = consumePendingGroupHistory(run);
      calls.push(run);
    });
    operation.complete();
    await survivor.controllerInput!.settlement.promise;
    if (later) {
      await later.controllerInput!.settlement.promise;
    }
    expect(calls.map((run) => run.prompt)).toEqual(
      waiting ? ["ask-Bob", "ask-Carol"] : ["ask-Bob"],
    );
    const context = calls[0]!.currentInboundContext!;
    expect(context.text).toMatch(
      editable
        ? /messages omitted[\s\S]*Room: captured[\s\S]*Room: changed A[\s\S]*Room: changed B/
        : /messages omitted[\s\S]*Room: captured[\s\S]*Room: quiet[\s\S]*Room: newest/,
    );
    expect(context.text).toContain("preceding turn already delivered");
    expect(context.text).toContain("quote-Bob");
    expect(context.text).not.toMatch(/too-old|expired|stale|hidden|quote-Alice|ask-Alice/);
    expect(context.fragments?.[0]).toMatchObject({
      kind: "conversation-data",
      text: expect.stringContaining(
        editable ? "Room: captured\nRoom: changed A" : "Room: captured\nRoom: quiet",
      ),
    });
  } finally {
    operation.complete();
    clearFollowupQueue(key, "reset");
  }
});

it.each([
  {},
  { originatingChannel: "discord" },
  { originatingTo: "channel:other" },
  { originatingAccountId: "other" },
  { originatingThreadId: "other" },
  { originatingReplyToId: "other" },
  { currentInboundEventKind: "room_event" as const },
])("keeps completed-reply context scoped to the next matching queued input: %j", async (route) => {
  const key = "completed-reply-route";
  const source = createRun(
    {
      prompt: "answered request",
      originatingChannel: "slack",
      originatingTo: "channel:A",
      originatingThreadId: "thread",
    },
    { sessionKey: key, sourceReplyDeliveryMode: "message_tool_only" },
  );
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId: source.run.sessionId,
    resetTriggered: false,
  });
  const next = createRun({ ...source, prompt: "fresh request", ...route }, source.run);
  const later = createRun({ ...source, prompt: "later request" }, source.run);
  const contexts: Array<string | undefined> = [];
  const settings: QueueSettings = { mode: "followup", debounceMs: 0, cap: 10 };
  try {
    enqueueFollowupRun(key, next, settings);
    enqueueFollowupRun(key, later, settings);
    handoffCompletedSourceReply(operation, source);
    scheduleFollowupDrain(key, async (run) => {
      contexts.push(run.currentInboundContext?.text);
    });
    operation.complete();
    await next.controllerInput!.settlement.promise;
    await later.controllerInput!.settlement.promise;
    expect(contexts).toEqual([
      Object.keys(route).length === 0
        ? expect.stringContaining("preceding turn already delivered")
        : undefined,
      undefined,
    ]);
  } finally {
    operation.complete();
    clearFollowupQueue(key, "reset");
  }
});

it.each([
  ["S1", true, "S2"],
  ["unrelated", true, undefined],
  ["unrelated", false, undefined],
] as const)(
  "drains session %s with source registration %s and admission session %s",
  async (sessionId, registered, admissionSessionId) => {
    const key = `source-runner-rebind-${sessionId}`;
    const outcome = createDeferredCore<{ runner: string; run: FollowupRun }>();
    const source = createRun({ prompt: "queued source" });
    const settings = { mode: "followup", debounceMs: 0, cap: 10 } as const;
    const record = (runner: string) => async (run: FollowupRun) => outcome.resolve({ runner, run });
    const callback = registered ? record("source") : undefined;
    source.run.sessionId = sessionId;
    try {
      enqueueFollowupRun(key, source, settings, "none", callback, false);
      scheduleFollowupDrain(key, record("wake"), undefined, { from: "S1", to: "S2" });
      const executed = await outcome.promise;
      expect(executed.runner).toBe(registered ? "source" : "wake");
      expect(executed.run.admissionSessionId).toBe(admissionSessionId);
      expect(source.admissionSessionId).toBeUndefined();
      await source.controllerInput?.claim?.settlement.promise;
    } finally {
      clearFollowupQueue(key, "reset");
    }
  },
);

it("drained followup turn keeps tracked work accepted after the triggering scope closes", async () => {
  resetGatewayWorkAdmission();
  const key = `test-drain-scope-close-${Date.now()}`;
  const settings: QueueSettings = { mode: "followup", debounceMs: 0, cap: 50 };
  const requestScope = new AsyncWorkScope();
  const requestRoot = tryBeginGatewayRootWorkAdmission("test:request");
  if (!requestRoot) {
    throw new Error("expected request root work admission");
  }
  const scopeClosed = createDeferredCore();
  const runFollowupSettled = createDeferredCore();
  let trackedOutcome: Promise<string> | undefined;

  try {
    await requestScope.run(() =>
      requestRoot.run(async () => {
        enqueueFollowupRun(key, createRun({ prompt: "queued while request admitted" }), settings);
        scheduleFollowupDrain(key, async () => {
          await scopeClosed.promise;
          const trackOwner = captureAsyncWorkTracker();
          const work = new AsyncWorkScope();
          const context = work.run(() => AsyncLocalStorage.snapshot());
          const result = createDeferredCore<string>();
          trackedOutcome = result.promise;
          void trackOwner(async () => {
            result.resolve(await work.track(async () => "turn-complete"));
          }).catch((error: unknown) => result.reject(error));
          try {
            await result.promise;
          } finally {
            await AsyncWorkScope.runWhenAllIdle(
              () => [work],
              () => context(() => work.drain()),
            );
            runFollowupSettled.resolve();
          }
        });
      }),
    );

    requestRoot.release();
    await requestScope.drain();
    scopeClosed.resolve();
    await runFollowupSettled.promise;

    await expect(trackedOutcome!).resolves.toBe("turn-complete");
  } finally {
    scopeClosed.resolve();
    requestRoot.release();
    clearFollowupQueue(key, "reset");
    resetGatewayWorkAdmission();
  }
});

it("admits a queued successor without borrowing the retiring turn that wakes its mailbox", async () => {
  const key = "agent:main:retiring-drain-owner";
  const sessionId = "retiring-drain-owner-session";
  const previous = createReplyOperation({ sessionKey: key, sessionId, resetTriggered: false });
  const outcome = createDeferredCore<string>();
  const queued = createRun({ prompt: "successor" });
  queued.run.sessionId = sessionId;
  queued.run.sessionKey = key;
  try {
    withSessionControllerOwner(previous, () => {
      enqueueFollowupRun(key, queued, { mode: "followup", debounceMs: 0, cap: 10 });
      scheduleFollowupDrain(key, async () => {
        try {
          expect(getCurrentSessionControllerOwner()).toBeUndefined();
          const successor = createReplyOperation({
            sessionKey: key,
            sessionId,
            resetTriggered: false,
            mailboxClaim: queued.controllerInput!.claim!,
          });
          try {
            outcome.resolve(
              await withSessionControllerOwner(successor, () =>
                withSessionTurn({ sessionKey: key, sessionId }, async (operation) => {
                  expect(operation).toBe(successor);
                  return "successor completed";
                }),
              ),
            );
          } finally {
            successor.complete();
          }
        } catch (error) {
          outcome.reject(error);
        }
      });
      previous.complete();
    });
    await expect(outcome.promise).resolves.toBe("successor completed");
  } finally {
    previous.complete();
    clearFollowupQueue(key, "reset");
  }
});

it.each([
  { cap: 1, steer: false },
  { cap: 2, steer: false },
  { cap: 2, steer: true },
  { cap: 2, steer: "decline" },
])(
  "exposes the retained target before the source drop settles (cap=$cap, steer=$steer)",
  async ({ cap, steer }) => {
    const key = `agent:main:whatsapp:group:handoff-${cap}-${steer}`;
    const owner = Symbol("history");
    const note = { sender: "Alice", body: "Delivery: Thursday" };
    const gate = createDeferredCore();
    const views = new Map<string, () => readonly { body: string }[]>();
    const register = vi.fn();
    const onSettled = vi.fn();
    const atDrop: unknown[] = [];
    const makeRun = (prompt: string) => {
      const entries = prompt === "A" ? [note] : [];
      const { text, pendingGroupHistory } = buildInboundUserContext(
        { ChatType: "group", InboundHistory: entries },
        undefined,
        undefined,
        {
          owner,
          key,
          rowCount: entries.length,
          limit: 5,
          senders: new WeakMap(entries.map((entry) => [entry, ["alice"]])),
          includesSender: () => true,
          retainQueuedRows: (read) => {
            views.set(prompt, read);
            register(prompt);
            return (entry) => entry.body;
          },
        },
      );
      const run = createRun({ prompt, currentInboundContext: { text } });
      if (prompt === "A") {
        run.turnAdoptionLifecycle = {
          onAdopted: vi.fn(),
          onDropped: (reason) => {
            atDrop.push([reason, views.get("A")?.(), views.get("B")?.()]);
            return gate.promise;
          },
          onSettled,
        };
      }
      bindQueuedGroupHistory(run, pendingGroupHistory);
      return run;
    };
    const original = makeRun("A");
    const settings = { mode: "followup", dropPolicy: "old", cap, debounceMs: 0 } as const;
    try {
      if (steer === "decline") {
        const entered = createDeferredCore();
        const active = createRun({ prompt: "active" });
        const deliver = async () => {
          entered.resolve();
          await gate.promise;
        };
        expect(enqueueFollowupRun(key, active, settings, "message-id", deliver)).toBe(true);
        await entered.promise;
      }
      expect(enqueueFollowupRun(key, original, settings)).toBe(true);
      const input = original.controllerInput!;
      if (steer) {
        const reservation = reserveSteerCandidate(key, makeRun("B"), settings, async () => {});
        await expect(reservation?.admit()).resolves.toBe("steer");
        const later = makeRun("C");
        if (steer === "decline") {
          const source = submitSessionControllerInput(key, later, settings);
          const direct = beginSessionControllerSourceInjection(source, {
            keepOrderOnDecline: true,
          });
          const admission = direct.admit();
          reservation!.fallback();
          await expect(admission).resolves.toBe(true);
          direct.finish(false);
          expect(enqueueFollowupRun(key, later, settings)).toBe(true);
        } else {
          expect(enqueueFollowupRun(key, later, settings)).toBe(true);
          reservation!.fallback();
        }
      } else {
        expect(enqueueFollowupRun(key, makeRun("B"), settings)).toBe(true);
        if (cap === 2) {
          expect(enqueueFollowupRun(key, makeRun("C"), settings)).toBe(true);
        }
      }
      expect(atDrop).toEqual([["queue-cap-old", [], [note]]]);
      expect(register.mock.calls.filter(([id]) => id === "B")).toHaveLength(1);
      expect(onSettled).not.toHaveBeenCalled();
      gate.resolve();
      await input.settlement.promise;
      expect(onSettled).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      clearFollowupQueue(key, "reset");
    }
  },
);

it.each([
  { cap: 1, overlap: "none" },
  { cap: 2, overlap: "none" },
  { cap: 1, overlap: "steer" },
  { cap: 2, overlap: "steer" },
  { cap: 1, overlap: "consumed" },
  { cap: 2, overlap: "consumed" },
  { cap: 2, overlap: "declined" },
])(
  "retains steering fallback history only when the queue admits it (cap=$cap, overlap=$overlap)",
  async ({ cap, overlap }) => {
    const key = `agent:main:whatsapp:group:steer-history-${cap}-${overlap}`;
    const settings = { mode: "steer", cap, dropPolicy: "new", debounceMs: 0 } as const;
    const first = createRun({ prompt: "protected", messageId: "first" });
    const disposition = vi.fn();
    const deferred = vi.fn();
    const checkpoint = vi.fn();
    const fallback = createRun({
      turnAdoptionLifecycle: { onAdopted: vi.fn(), onDeferred: deferred },
      prompt: "fallback",
      messageId: "next",
      onQueueDisposition: disposition,
    });
    bindQueuedGroupHistory(fallback, {
      key,
      owner: Symbol("history"),
      includesSender: () => true,
      own: [{ line: "Delivery: Thursday", senderIds: ["alice"] }],
      carried: [],
      spare: 0,
      retainQueuedRows: () => {
        if (deferred.mock.calls.length) {
          checkpoint();
        }
        return (entry) => entry.body;
      },
    });
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const deliver = async () => {
      entered.resolve();
      await release.promise;
    };
    try {
      const active = createRun({ prompt: "active", messageId: "active" });
      expect(enqueueFollowupRun(key, active, settings, "message-id", deliver)).toBe(true);
      await entered.promise;
      expect(
        enqueueFollowupRun(key, first, settings, "message-id", deliver, false, {
          position: "front",
        }),
      ).toBe(true);
      const steering = runActiveReplySteer(
        createSteerParams(key, fallback, undefined, {
          resolvedQueue: settings,
          runFollowup: deliver,
        }),
      );
      if (overlap === "steer") {
        const next = reserveSteerCandidate(key, createRun({ prompt: "later" }), settings, deliver)!;
        const admitted = next.admit();
        await steering;
        await expect(admitted).resolves.toBe("steer");
        expect(checkpoint).not.toHaveBeenCalled();
        next.accepted(true);
        next.consume("consumed");
      } else if (overlap === "none") {
        await steering;
      } else {
        const source = reserveSessionControllerSource(key, {
          target: fallback.controllerInput!.mailbox.owner.target,
          policy: settings,
        });
        const next = beginSessionControllerSourceInjection(source, { keepOrderOnDecline: true });
        const settled = source.injection!.settled;
        const admitted = next.admit();
        await steering;
        await expect(admitted).resolves.toBe(true);
        expect(checkpoint).not.toHaveBeenCalled();
        next.finish(overlap !== "declined");
        await settled;
        if (overlap === "declined") {
          retireSessionControllerInput(source);
        }
      }
      expect(deferred).toHaveBeenCalledOnce();
      expect(first.controllerInput!.mailbox.inFlight.has(active)).toBe(true);
      const refused = cap === 1;
      expect(disposition.mock.calls).toEqual(refused ? [["queue-cap"]] : []);
      expect(checkpoint).toHaveBeenCalledTimes(refused ? 0 : 1);
    } finally {
      release.resolve();
      clearFollowupQueue(key, "reset");
    }
  },
);

it.each([
  { consumed: true, waiting: false },
  { consumed: false, waiting: false },
  { consumed: false, waiting: true },
])(
  "reads the latest edit on immediate delivery after direct input (consumed=$consumed, waiting=$waiting)",
  async ({ consumed, waiting }) => {
    const key = `agent:main:whatsapp:group:direct-history-${consumed}-${waiting}`;
    const policy = { mode: "steer", cap: 1, dropPolicy: "new", debounceMs: 0 } as const;
    const note = { sender: "Alice", body: "Delivery: Thursday" };
    let body = note.body;
    const retain = vi.fn(() => () => body);
    const { text, pendingGroupHistory } = buildInboundUserContext(
      { ChatType: "group", InboundHistory: [note] },
      undefined,
      undefined,
      {
        key,
        owner: Symbol("history"),
        rowCount: 1,
        limit: 1,
        senders: new WeakMap([[note, ["alice"]]]),
        includesSender: () => true,
        retainQueuedRows: retain,
      },
    );
    const run = createRun({ prompt: "ask", currentInboundContext: { text } });
    bindQueuedGroupHistory(run, pendingGroupHistory);
    const delivered = createDeferredCore<string | undefined>();
    try {
      const reservation = reserveSteerCandidate(key, run, policy, async (turn) => {
        const context = consumePendingGroupHistory(turn) ?? turn.currentInboundContext;
        delivered.resolve(context?.text);
      })!;
      await expect(reservation.admit()).resolves.toBe("steer");
      const options = { target: run.controllerInput!.mailbox.owner.target, policy };
      const direct = reserveSessionControllerSource(key, options);
      const injection = beginSessionControllerSourceInjection(direct, { keepOrderOnDecline: true });
      const admission = injection.admit();
      reservation.fallback();
      await expect(admission).resolves.toBe(true);
      const later = waiting
        ? beginSessionControllerSourceInjection(reserveSessionControllerSource(key, options))
        : undefined;
      const admitted = later?.admit();
      body = "Delivery: Friday";
      injection.finish(consumed);
      const result = await delivered.promise;
      if (!consumed) {
        retireSessionControllerInput(direct);
      }
      if (later) {
        await expect(admitted).resolves.toBe(true);
        later.finish(true);
      }
      expect(result).toContain("Delivery: Friday");
      expect(result).not.toContain("Thursday");
      expect(retain).toHaveBeenCalledOnce();
    } finally {
      clearFollowupQueue(key, "reset");
    }
  },
);
