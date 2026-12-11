// Drains outlive their enqueue request. Inheriting its closed AsyncWorkScope
// would reject tracked work and silently retry the queued turn forever.
import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import {
  appendCurrentInboundContext,
  attachSteeringRuntimeContext,
  getSteeringRuntimeContext,
} from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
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
import { buildInboundUserContext, refreshActiveGoalContext } from "./inbound-meta.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "./queue.js";
import {
  createQueueTestRun as createRun,
  installQueueRuntimeErrorSilencer,
} from "./queue.test-helpers.js";
import { collectRuntimeMetadata, consumeCollectedGroupHistory } from "./queue/delivery-context.js";
import { handoffCompletedSourceReply } from "./queue/drain.js";
import { queuedSteeringContext } from "./queue/group-history.js";
import { clearFollowupQueue } from "./queue/state.js";
import { bindQueuedGroupHistory } from "./queue/types.js";

installQueueRuntimeErrorSilencer();

function withHistory(run: FollowupRun, body?: () => string) {
  bindQueuedGroupHistory(run, {
    owner: Symbol("history"),
    key: "history",
    includesSender: () => true,
    own: body ? [{ senderIds: ["Alice"], renderLine: body }] : [],
    ownText: body?.(),
    carried: [],
    spare: 0,
  });
  return run;
}

it("carries visible quiet rows across speakers without replacing the queued reply note", async () => {
  const key = "agent:main:whatsapp:group:pending-group-history";
  const owner = Symbol("test-group-history");
  const makeRequest = (senderId: string, bodies: string[], limit: number) => {
    const entries = bodies.map((_, index) => ({
      sender: "Room",
      get body() {
        return bodies[index]!;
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
      { agentId: "main", sessionKey: key, senderId, sourceReplyDeliveryMode: "message_tool_only" },
    );
    bindQueuedGroupHistory(run, pendingGroupHistory);
    return run;
  };
  const older = ["too-old", "quiet draft", "hidden"];
  const newer = ["newest draft"];
  const evicted = makeRequest("Alice", older, 3);
  const survivor = makeRequest("Bob", newer, 2);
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
    older[1] = "quiet corrected";
    newer[0] = "newest corrected";
    const calls: FollowupRun[] = [];
    scheduleFollowupDrain(key, async (run) => {
      calls.push(run);
    });
    operation.complete();
    await survivor.controllerInput!.settlement.promise;
    expect(calls.map((run) => run.prompt)).toEqual(["ask-Bob"]);
    const context = calls[0]!.currentInboundContext!;
    expect(context.text).toMatch(
      /messages omitted[\s\S]*Room: quiet corrected[\s\S]*Room: newest corrected/,
    );
    expect(context.text).not.toContain("draft");
    expect(context.text).toContain("preceding turn already delivered");
    expect(context.text).toContain("quote-Bob");
    expect(context.text).not.toMatch(/too-old|hidden|quote-Alice|ask-Alice/);
    expect(context.fragments?.[0]).toMatchObject({
      kind: "conversation-data",
      text: expect.stringContaining("Room: quiet"),
    });
  } finally {
    operation.complete();
    clearFollowupQueue(key, "reset");
  }
});

it("freezes each collected input in its own slot after goal and participation preparation", () => {
  const bodies = ["Thursday", "Thursday"];
  const sources = bodies.map((_, index) => {
    const fragment = { kind: "conversation-data" as const, text: "Thursday" };
    return withHistory(
      createRun({
        prompt: "Which day?",
        currentInboundContext: {
          text: "Thursday\n\nold goal",
          resumableText: "Thursday",
          fragments: [fragment],
          participationAssessed: { text: "Thursday\n\nold goal", fragments: [fragment] },
          injectedGoalContexts: ["old goal"],
        },
      }),
      () => bodies[index]!,
    );
  });
  const aggregate = refreshActiveGoalContext(
    collectRuntimeMetadata(sources).currentInboundContext,
    undefined,
  )!;
  const { participationAssessed, ...rest } = aggregate;
  const prepared = { ...rest, ...participationAssessed };
  bodies[1] = "Friday";
  const consumed = consumeCollectedGroupHistory(prepared, sources)!;
  bodies.fill("Saturday");
  expect(consumed.text).toBe("Queued #1 context:\nThursday\n\nQueued #2 context:\nFriday");
  expect(consumed.resumableText).toBe(consumed.text);
  expect(
    consumed.fragments?.filter((f) => f.kind === "conversation-data").map((f) => f.text),
  ).toEqual(["Thursday", "Friday"]);
  expect(sources.map((s) => s.currentInboundContext?.text)).toEqual([
    "Thursday\n\nold goal",
    "Friday\n\nold goal",
  ]);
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

it("reads only this steer's live rows and freezes the submitted input", () => {
  const shared = { kind: "runtime-instruction" as const, text: "Shared instructions" };
  let day = "Thursday",
    other = "Unrelated";
  const make = (read: () => string) =>
    withHistory(
      createRun({
        prompt: "Which day?",
        currentInboundContext: appendCurrentInboundContext({ text: read() }, [shared]),
      }),
      read,
    );
  const a = make(() => day),
    b = make(() => other);
  const context = queuedSteeringContext(a)!;
  const otherContext = queuedSteeringContext(b)!;
  const message = { role: "user" as const, content: "Which day?", timestamp: 0 };
  attachSteeringRuntimeContext(message, context);
  expect(context.text).toContain("Thursday");
  day = "Friday";
  expect(context.text).toBe("Friday\n\nShared instructions");
  expect(otherContext.text).toBe("Unrelated\n\nShared instructions");
  const submitted = getSteeringRuntimeContext(message)!;
  day = "Saturday";
  other = "Still separate";
  expect(submitted.content).toContain("Friday");
  expect(getSteeringRuntimeContext(message)).toBe(submitted);
  expect(context.text).toBe("Friday\n\nShared instructions");
  expect(otherContext.text).toContain("Still separate");
});
