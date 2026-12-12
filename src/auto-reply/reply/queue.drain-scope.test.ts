// Drains outlive their enqueue request. Inheriting its closed AsyncWorkScope
// would reject tracked work and silently retry the queued turn forever.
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
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { AsyncWorkScope, captureAsyncWorkTracker } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { buildInboundUserContext } from "./inbound-meta.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "./queue.js";
import {
  createQueueTestRun as createRun,
  installQueueRuntimeErrorSilencer,
} from "./queue.test-helpers.js";
import { consumePendingGroupHistory } from "./queue/ambient-context.js";
import { handoffCompletedSourceReply } from "./queue/drain.js";
import { clearFollowupQueue } from "./queue/state.js";
import { bindQueuedGroupHistory } from "./queue/types.js";

installQueueRuntimeErrorSilencer();

it.each([false, true])("hands off bounded rows (editable=%s)", async (editable) => {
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
          retainQueuedRows: () => (entry: { body: string }) => entry.body,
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
  const evicted = makeRequest("Alice", ["too-old", "quiet", "hidden"], 3);
  const survivor = makeRequest("Bob", ["newest"], 2);
  const disposition = vi.fn();
  evicted.onQueueDisposition = disposition;
  const operation = createReplyOperation({
    agentId: "main",
    sessionKey: key,
    sessionId: evicted.run.sessionId,
    resetTriggered: false,
  });
  const settings = { mode: "followup", cap: 1, dropPolicy: "old", debounceMs: 0 } as const;
  try {
    expect(enqueueFollowupRun(key, evicted, settings)).toBe(true);
    const input = evicted.controllerInput!;
    handoffCompletedSourceReply(operation, evicted); // replaces the source context before eviction
    expect(enqueueFollowupRun(key, survivor, settings)).toBe(true);
    expect(survivor.controllerInput!.mailbox).toBe(input.mailbox);
    expect(disposition).toHaveBeenCalledWith("queue-cap-old");
    await input.settlement.promise;
    handoffCompletedSourceReply(operation, survivor); // replaces the recipient context before drain
    changes.set("quiet", "changed A");
    changes.set("newest", "changed B");
    const calls: FollowupRun[] = [];
    scheduleFollowupDrain(key, async (run) => {
      consumePendingGroupHistory(run);
      calls.push(run);
    });
    operation.complete();
    await survivor.controllerInput!.settlement.promise;
    expect(calls.map((run) => run.prompt)).toEqual(["ask-Bob"]);
    const context = calls[0]!.currentInboundContext!;
    expect(context.text).toMatch(
      editable
        ? /messages omitted[\s\S]*Room: changed A[\s\S]*Room: changed B/
        : /messages omitted[\s\S]*Room: quiet[\s\S]*Room: newest/,
    );
    expect(context.text).toContain("preceding turn already delivered");
    expect(context.text).toContain("quote-Bob");
    expect(context.text).not.toMatch(/too-old|hidden|quote-Alice|ask-Alice/);
    expect(context.fragments?.[0]).toMatchObject({
      kind: "conversation-data",
      text: expect.stringContaining(editable ? "Room: changed A" : "Room: quiet"),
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
          // Model the runner's ambient tracker after the enqueue scope closes.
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

    // The enqueue request returns and its owner closes the request scope while the
    // detached drain is still pending behind its debounce.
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
        // Backend admission must acquire new custody, not stale ambient ownership.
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

it("notifies surviving followup via onCarried when an older queued run is evicted under cap", () => {
  const key = "agent:main:whatsapp:group:carried-on-eviction";
  const owner = Symbol("test-carry-owner");
  const carried: unknown[][] = [];
  const firstEntry = { sender: "Alice", body: "Delivery: Thursday" };
  const firstSource = { sender: "Alice", body: "Delivery: Thursday", id: "m1" };
  const makeQueuedRun = (prompt: string, entries: (typeof firstEntry)[]) => {
    const senders = new WeakMap(entries.map((entry) => [entry, ["alice"] as const]));
    const sourceEntries = new WeakMap<object, unknown>(
      entries.map((entry) => [entry, firstSource]),
    );
    const { text, pendingGroupHistory } = buildInboundUserContext(
      { ChatType: "group", InboundHistory: entries },
      undefined,
      undefined,
      {
        owner,
        key: "group-1",
        limit: 5,
        rowCount: entries.length,
        senders,
        entries: sourceEntries,
        includesSender: () => true,
        onCarried: (rows) => {
          carried.push([...rows]);
        },
      },
    );
    const run = createRun({ prompt });
    run.currentInboundContext = { text };
    bindQueuedGroupHistory(run, pendingGroupHistory);
    return run;
  };
  clearFollowupQueue(key, "reset");
  try {
    enqueueFollowupRun(key, makeQueuedRun("Question A?", [firstEntry]), {
      mode: "followup",
      cap: 1,
      dropPolicy: "old",
      debounceMs: 0,
    });
    enqueueFollowupRun(key, makeQueuedRun("Question B?", []), {
      mode: "followup",
      cap: 1,
      dropPolicy: "old",
      debounceMs: 0,
    });
    expect(carried).toEqual([[firstSource]]);
  } finally {
    clearFollowupQueue(key, "reset");
  }
});

it.each([
  ["resolves", false],
  ["rejects", true],
] as const)(
  "waits for async onCarried checkpoint settlement before dropping the evicted run (%s)",
  async (_label, shouldReject) => {
    const key = `agent:main:whatsapp:group:carried-settle-${shouldReject}`;
    const owner = Symbol("test-carry-settle-owner");
    const firstEntry = { sender: "Alice", body: "Delivery: Thursday" };
    const firstSource = { sender: "Alice", body: "Delivery: Thursday", id: "m1" };
    const checkpoint = createDeferredCore<void>();
    const onDropped = vi.fn();
    const makeQueuedRun = (
      prompt: string,
      entries: (typeof firstEntry)[],
      withDrop = false,
      withAsyncCarry = false,
    ) => {
      const senders = new WeakMap(entries.map((entry) => [entry, ["alice"] as const]));
      const sourceEntries = new WeakMap<object, unknown>(
        entries.map((entry) => [entry, firstSource]),
      );
      const { text, pendingGroupHistory } = buildInboundUserContext(
        { ChatType: "group", InboundHistory: entries },
        undefined,
        undefined,
        {
          owner,
          key: "group-1",
          limit: 5,
          rowCount: entries.length,
          senders,
          entries: sourceEntries,
          includesSender: () => true,
          ...(withAsyncCarry ? { onCarried: () => checkpoint.promise } : {}),
        },
      );
      const run = createRun({ prompt });
      run.currentInboundContext = { text };
      if (withDrop) {
        run.turnAdoptionLifecycle = { onAdopted: vi.fn(), onDropped };
      }
      bindQueuedGroupHistory(run, pendingGroupHistory);
      return run;
    };
    clearFollowupQueue(key, "reset");
    try {
      enqueueFollowupRun(key, makeQueuedRun("Question A?", [firstEntry], true, false), {
        mode: "followup",
        cap: 1,
        dropPolicy: "old",
        debounceMs: 0,
      });
      enqueueFollowupRun(key, makeQueuedRun("Question B?", [], false, true), {
        mode: "followup",
        cap: 1,
        dropPolicy: "old",
        debounceMs: 0,
      });
      expect(onDropped).not.toHaveBeenCalled();
      if (shouldReject) {
        checkpoint.reject(new Error("sqlite busy"));
      } else {
        checkpoint.resolve();
      }
      await vi.waitFor(() => expect(onDropped).toHaveBeenCalledWith("queue-cap-old"));
    } finally {
      clearFollowupQueue(key, "reset");
    }
  },
);
