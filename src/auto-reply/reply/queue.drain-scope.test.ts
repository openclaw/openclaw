import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, expect, it, vi } from "vitest";
import { filterAnsweredChannelHistory } from "../../channels/inbound-event/session-transcript-context.runtime.js";
import {
  persistSessionTranscriptTurn,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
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
import {
  createSqliteTranscriptTarget,
  persistUserTurnTranscript,
} from "../../sessions/user-turn-transcript.test-support.js";
import { AsyncWorkScope, captureAsyncWorkTracker } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import type { HistoryEntry } from "./history.types.js";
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

const sessionDirs = useSessionStoreTempDirs(afterAll, "answered-quote-");

it.each([false, true])(
  "omits empty history rows that are not the pending reply target (target metadata=%s)",
  (withOtherTarget) => {
    const entry = { messageId: "900", sender: "Ada", body: " \n " };
    const context = buildInboundUserContext(
      {
        Provider: withOtherTarget ? "discord" : "whatsapp",
        ChatType: "group",
        InboundHistory: [entry],
        ...(withOtherTarget && { ReplyToId: "900", ReplyToSender: "Ada", ReplyToBody: "Thursday" }),
      },
      undefined,
      undefined,
      {
        owner: Symbol("empty-history"),
        key: "empty-history",
        limit: 1,
        rowCount: 1,
        senders: new WeakMap([[entry, [entry.sender]]]),
        includesSender: () => false,
        retainQueuedRows: () => (row) => row.body,
        ...(withOtherTarget && {
          replyTarget: { entry: { ...entry }, readNewerCaption: () => undefined },
        }),
      },
    );
    expect(context.hasHistory).toBe(false);
    expect(context.text).not.toContain("#900");
    expect(context.pendingGroupHistory?.own).toEqual([]);
  },
);

it.each([
  "rendered",
  "answered",
  "unchanged",
  "multiline",
  "max caption",
  "captionless",
  "restored quote",
  "cleared after selection",
  "cleared before formatting",
  "different row",
  "over history limit",
  "omitted from submission",
] as const)("preserves the native reply target when its editable caption is %s", async (kind) => {
  const key = `agent:main:discord:channel:quoted-history-${kind.replaceAll(" ", "-")}`;
  const cleared = kind === "cleared after selection" || kind === "cleared before formatting";
  const target = {
    messageId: "900",
    body:
      kind === "cleared before formatting"
        ? ""
        : kind === "captionless"
          ? "<media:image>"
          : "Thursday",
    sender: "Ada",
    media:
      cleared || kind === "answered"
        ? undefined
        : [{ path: "/fixture/schedule.png", contentType: "image/png" }],
  };
  const rich = kind === "multiline" || kind === "max caption" || kind === "captionless";
  const edited =
    kind === "unchanged"
      ? undefined
      : cleared
        ? ""
        : kind === "multiline" || kind === "captionless"
          ? ["Friday", "after noon"].join(String.fromCharCode(10))
          : kind === "max caption"
            ? ["Friday", "A".repeat(1988), "TAIL"].join(String.fromCharCode(10))
            : "Friday";
  let history: HistoryEntry[] =
    kind === "different row"
      ? [{ ...target, sender: "Other sender", body: "Other message" }]
      : kind === "over history limit"
        ? [target, { messageId: "901", sender: "Ada", body: "More recent" }]
        : [target];
  if (kind === "answered") {
    const scope = createSqliteTranscriptTarget({ dir: sessionDirs.make(), sessionKey: key });
    const sessionEntry = { sessionId: scope.sessionId, updatedAt: Date.now() };
    await replaceSessionEntry(scope, sessionEntry);
    await persistUserTurnTranscript({
      ...scope,
      sessionEntry,
      input: { text: target.body, transport: { channel: "discord", messageId: target.messageId } },
    });
    await persistSessionTranscriptTurn(scope, {
      updateMode: "none",
      messages: [{ message: { role: "assistant", content: "Noted.", stopReason: "stop" } }],
    });
    history = await filterAnsweredChannelHistory({ ...scope, history });
    expect(history).toEqual([]);
  }
  const { text, pendingGroupHistory } = buildInboundUserContext(
    {
      Provider: "discord",
      ChatType: "channel",
      InboundHistory: history,
      SessionTranscriptContext: { historyKind: "recent", historyLimit: 1 },
      ReplyToId: target.messageId,
      ReplyToSender: target.sender,
      ReplyToBody:
        kind === "captionless"
          ? undefined
          : kind === "restored quote"
            ? "Friday"
            : kind === "cleared before formatting"
              ? "Thursday"
              : target.body,
      ReplyToStructuredContext: [
        { label: "Quoted card", source: "fixture", type: "contact", payload: { name: "Rae Card" } },
      ],
      ChannelStructuredContext: [
        {
          label: "Current card",
          source: "fixture",
          type: "contact",
          payload: { name: "Current Card" },
        },
      ],
    },
    undefined,
    undefined,
    {
      owner: Symbol("discord-quote-history"),
      key,
      limit: 1,
      rowCount: history.length,
      senders: new WeakMap(history.map((entry) => [entry, [entry.sender]])),
      includesSender: () => false,
      replyTarget: {
        entry: target,
        readNewerCaption: () =>
          edited === undefined
            ? undefined
            : { body: edited, historyWithoutCaption: cleared ? "" : "<media:image>" },
      },
      retainQueuedRows: () => (entry) =>
        entry === target && edited !== undefined
          ? cleared
            ? edited
            : [edited, "<media:image>"].join(String.fromCharCode(10))
          : entry.body,
    },
  );
  if (kind === "answered") {
    expect(text).toContain('"body":"Friday"');
    expect(text).not.toContain("Thursday");
  }
  const projected =
    kind === "omitted from submission"
      ? text.replace(pendingGroupHistory?.ownBlock ?? "", "")
      : text;
  const run = createRun(
    {
      prompt: "Which day?",
      originatingChannel: "discord",
      currentInboundContext: { text: projected },
    },
    { agentId: "main", sessionKey: key },
  );
  bindQueuedGroupHistory(run, pendingGroupHistory);
  try {
    expect(
      enqueueFollowupRun(key, run, { mode: "followup", debounceMs: 0 }, "none", undefined, false),
    ).toBe(true);
    const rendered = consumePendingGroupHistory(run)?.text;
    expect(rendered).toContain('"message_id":"900","sender_label":"Ada"');
    expect(rendered).toContain("Current Card");
    expect(rendered?.match(/Thursday|Friday/g)).toEqual(
      cleared ? null : kind === "unchanged" ? ["Thursday", "Thursday"] : ["Friday"],
    );
    if (kind === "unchanged") {
      expect(rendered).toContain("Rae Card");
    }
    if (cleared) {
      expect(rendered).toContain("#900 [reply target] Ada");
      expect(rendered).not.toContain("Rae Card");
    }
    if (rich) {
      expect(rendered).toContain(JSON.stringify(edited));
      expect(rendered).toContain("#900 [reply target] Ada: <media:image> [image/png]");
      expect(rendered?.split("[image/png]")).toHaveLength(2);
    }
  } finally {
    clearFollowupQueue(key, "reset");
  }
});

it.each([false, true])("hands off bounded rows (editable=%s)", async (editable) => {
  const key = "agent:main:whatsapp:group:pending-group-history";
  const owner = Symbol("test-group-history");
  const changes = new Map<string, string>();
  let checkpoint: string[] | undefined;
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
        capture: async ({ entries: rows }) => {
          if (senderId === "Bob") {
            checkpoint = rows.flatMap((row) => row.parts.map((part) => part.body));
          }
        },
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
    handoffCompletedSourceReply(operation, evicted);
    expect(enqueueFollowupRun(key, survivor, settings)).toBe(true);
    expect(survivor.controllerInput!.mailbox).toBe(input.mailbox);
    expect(checkpoint).toEqual(["quiet", "newest"]);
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
