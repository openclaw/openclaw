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
import { deferSessionControllerClaimBeforeExecution } from "../../sessions/session-controller.mailbox-claim.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { AsyncWorkScope, captureAsyncWorkTracker } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "../../state/agent-database-admission-error.js";
import { dispatchInboundMessageWithBufferedDispatcher } from "../dispatch.js";
import type { PendingGroupHistoryEdit } from "../get-reply-options.types.js";
import type { HistoryEntry } from "./history.types.js";
import { buildInboundUserContext } from "./inbound-meta.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "./queue.js";
import {
  createQueueTestRun as createRun,
  installQueueRuntimeErrorSilencer,
} from "./queue.test-helpers.js";
import { handoffCompletedSourceReply } from "./queue/drain.js";
import { admitFollowupRunLifecycle } from "./queue/lifecycle.js";
import { clearFollowupQueue } from "./queue/state.js";
import { bindQueuedGroupHistory } from "./queue/types.js";

installQueueRuntimeErrorSilencer();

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
        currentInboundContext: {
          text,
          resumableText: text,
          fragments: [{ kind: "conversation-data", text }],
          participationAssessed: { text, fragments: [{ kind: "conversation-data", text }] },
        },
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
  const limitedBodies = ["earlier own context", "latest draft"];
  const limited = makeRequest("Cara", limitedBodies, 1);
  const disposition = vi.fn();
  evicted.onQueueDisposition = disposition;
  const operation = createReplyOperation({
    agentId: "main",
    sessionKey: key,
    sessionId: evicted.run.sessionId,
    resetTriggered: false,
  });
  const settings = { mode: "followup", cap: 2, dropPolicy: "old", debounceMs: 0 } as const;
  try {
    expect(enqueueFollowupRun(key, evicted, settings)).toBe(true);
    const input = evicted.controllerInput!;
    handoffCompletedSourceReply(operation, evicted); // replaces the source context before eviction
    expect(enqueueFollowupRun(key, survivor, settings)).toBe(true);
    expect(survivor.controllerInput!.mailbox).toBe(input.mailbox);
    expect(enqueueFollowupRun(key, limited, settings)).toBe(true);
    expect(disposition).toHaveBeenCalledWith("queue-cap-old");
    await input.settlement.promise;
    handoffCompletedSourceReply(operation, survivor); // replaces the recipient context before drain
    older[1] = "quiet corrected";
    newer[0] = "newest corrected";
    limitedBodies[1] = "latest corrected";
    const calls: FollowupRun[] = [];
    scheduleFollowupDrain(key, async (run) => {
      calls.push(run);
    });
    operation.complete();
    await survivor.controllerInput!.settlement.promise;
    await limited.controllerInput!.settlement.promise;
    expect(calls.map((run) => run.prompt)).toEqual(["ask-Bob", "ask-Cara"]);
    expect(calls[1]!.currentInboundContext?.text).toMatch(
      /Room: earlier own context[\s\S]*Room: latest corrected/,
    );
    expect(calls[1]!.currentInboundContext?.text).not.toContain("draft");
    const context = calls[0]!.currentInboundContext!;
    for (const rendered of [
      context.text,
      context.resumableText,
      context.fragments?.map(({ text }) => text).join("\n"),
      context.participationAssessed?.text,
      context.participationAssessed?.fragments.map(({ text }) => text).join("\n"),
    ]) {
      expect(rendered).toMatch(
        /messages omitted[\s\S]*Room: quiet corrected[\s\S]*Room: newest corrected/,
      );
      expect(rendered).not.toContain("draft");
    }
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

it("retains successful history reads and matched edits when later reads fail", () => {
  const entry = { sender: "Alice", messageId: "delivery", body: "Thursday" };
  let body = entry.body;
  let matchedBody: string | undefined;
  let readFailure: "missing" | "throw" | undefined;
  const context = buildInboundUserContext(
    { ChatType: "group", InboundHistory: [entry] },
    undefined,
    undefined,
    {
      owner: Symbol("history-fallback"),
      key: "history-fallback",
      limit: 20,
      rowCount: 1,
      senders: new WeakMap([[entry, ["alice"]]]),
      includesSender: () => true,
      resolveBody: (candidate, edit) => {
        if (
          candidate !== entry ||
          (edit && (edit.messageId !== entry.messageId || !edit.senderIds.includes("alice")))
        ) {
          return undefined;
        }
        if (edit) {
          if (edit.body === "throw edit") {
            throw new Error("edit failure");
          }
          body = matchedBody ?? edit.body;
          return body;
        }
        if (readFailure === "throw") {
          throw new Error("read unavailable");
        }
        return readFailure === "missing" ? undefined : body;
      },
    },
  );
  const row = context.pendingGroupHistory!.own[0]!;
  const applyEdit = (messageId: string, sender: string, next: string) =>
    row.edit?.({ messageId, senderIds: [sender], body: next });
  body = "Friday";
  expect(row.renderLine()).toContain("Friday");
  for (const failure of ["missing", "throw"] as const) {
    readFailure = failure;
    expect(row.renderLine()).toContain("Friday");
    expect(row.renderLine()).not.toContain("Thursday");
  }
  expect(applyEdit("other", "alice", "wrong message")).toBe(false);
  expect(applyEdit("delivery", "mallory", "wrong sender")).toBe(false);
  expect(row.renderLine()).toContain("Friday");
  readFailure = undefined;
  body = "";
  const emptyRead = row.renderLine();
  expect(emptyRead).not.toMatch(/Thursday|Friday/);
  readFailure = "throw";
  expect(row.renderLine()).toBe(emptyRead);
  readFailure = undefined;
  body = "Friday";
  expect(row.renderLine()).toContain("Friday");
  readFailure = "throw";
  expect(applyEdit("delivery", "alice", "")).toBe(true);
  const empty = row.renderLine();
  expect(empty).not.toMatch(/Thursday|Friday/);
  readFailure = "missing";
  expect(row.renderLine()).toBe(empty);
  matchedBody = "Unchanged batch item\nSaturday";
  expect(applyEdit("delivery", "alice", "Saturday")).toBe(true);
  readFailure = "throw";
  expect(row.renderLine()).toContain("Unchanged batch item");
  expect(row.renderLine()).toContain("Saturday");
  expect(() => applyEdit("delivery", "alice", "throw edit")).toThrow("edit failure");
  expect(row.renderLine()).toContain("Saturday");
});

it("applies quiet corrections across preparation deferral without changing consumed history", async () => {
  const key = "agent:main:whatsapp:group:quiet-correction-dispatch";
  const owner = Symbol("quiet-history");
  const entry = { sender: "Alice", messageId: "delivery", body: "The delivery is Thursday." };
  const history = {
    owner,
    key,
    limit: 20,
    rowCount: 1,
    senders: new WeakMap([[entry, ["alice"]]]),
    includesSender: () => true,
    resolveBody: (candidate: HistoryEntry, edit?: PendingGroupHistoryEdit) => {
      if (
        candidate !== entry ||
        (edit && (edit.messageId !== entry.messageId || !edit.senderIds.includes("alice")))
      ) {
        return undefined;
      }
      if (edit) {
        entry.body = edit.body;
      }
      return entry.body;
    },
  };
  const context = buildInboundUserContext(
    { ChatType: "group", InboundHistory: [entry] },
    undefined,
    undefined,
    history,
  );
  const queued = createRun(
    { prompt: "Which day is the delivery?", currentInboundContext: { text: context.text } },
    { sessionKey: key },
  );
  bindQueuedGroupHistory(queued, context.pendingGroupHistory);
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId: queued.run.sessionId,
    resetTriggered: false,
  });
  const dispatch = vi.fn(async () => {
    throw new Error("Quiet corrections cannot enter reply execution");
  });
  const deliver = vi.fn(async () => {});
  const correct = (sender: string, body: string) =>
    dispatchInboundMessageWithBufferedDispatcher({
      cfg: queued.run.config,
      ctx: {
        Body: body,
        RawBody: body,
        Provider: "whatsapp",
        ChatType: "group",
        SessionKey: key,
        MessageSid: entry.messageId,
        ProviderUpdateKind: "edited_message",
        WasMentioned: false,
        SenderId: sender,
      },
      replyOptions: { pendingGroupHistory: history },
      dispatchReplyFromConfig: dispatch,
      dispatcherOptions: { deliver },
    });
  try {
    enqueueFollowupRun(key, queued, { mode: "followup", debounceMs: 0, cap: 20 });
    const input = queued.controllerInput!;
    await correct("mallory", "The delivery is Friday.");
    expect(queued.currentInboundContext?.text).toContain("Thursday");
    expect(await correct("alice", "The delivery is Friday.")).toMatchObject({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    });
    expect(queued.currentInboundContext?.text).toContain("Friday");
    expect(queued.currentInboundContext?.text).not.toContain("Thursday");
    expect(input.mailbox.items).toEqual([queued]);
    const deferred = createDeferredCore<NonNullable<typeof input.claim>>();
    const finishPreparation = createDeferredCore();
    scheduleFollowupDrain(key, async (run) => {
      const claim = run.controllerInput?.claim;
      if (!claim) {
        throw new Error("Queued preparation has no claim");
      }
      expect(deferSessionControllerClaimBeforeExecution(claim)).toBe(true);
      deferred.resolve(claim);
      await finishPreparation.promise;
      throw new AgentDatabaseExecutionAdmissionClosedError("Preparation temporarily unavailable");
    });
    operation.complete();
    const claim = await deferred.promise;
    expect(input.mailbox.claim).toBe(claim);
    expect(claim.retryBeforeExecution).toBe(true);
    expect(claim.released).toBe(false);
    try {
      await correct("alice", "The delivery is Saturday.");
      expect(queued.currentInboundContext?.text).toContain("Saturday");
      expect(queued.currentInboundContext?.text).not.toContain("Friday");
    } finally {
      finishPreparation.resolve();
    }
    await claim.settlement.promise;
    expect(input.mailbox.items).toEqual([queued]);
    scheduleFollowupDrain(key, async (run) => {
      expect(run.currentInboundContext?.text).toContain("Saturday");
      await admitFollowupRunLifecycle(run);
      const adopted = run.currentInboundContext?.text;
      await correct("alice", "The delivery is Sunday.");
      expect(run.currentInboundContext?.text).toBe(adopted);
      expect(entry.body).toBe("The delivery is Saturday.");
    });
    await input.settlement.promise;
    const consumed = queued.currentInboundContext?.text;
    await correct("alice", "The delivery is Sunday.");
    expect(queued.currentInboundContext?.text).toBe(consumed);
    expect(entry.body).toBe("The delivery is Saturday.");
    expect(dispatch).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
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
