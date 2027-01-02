import path from "node:path";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { chatRef } from "../../sessions/chat-ref.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { shouldRetryReplyDispatch } from "./reply-dispatch-outcome.js";
import { captureReplyDispatchDeliveryOutcome, createReplyDispatcher } from "./reply-dispatcher.js";
import { createTestReplyOperation } from "./reply-run-registry.test-helpers.js";
import { installRouteReplyFixture } from "./route-reply.fixture.test-support.js";
import { routePreparedReply, routeReply } from "./route-reply.js";
import { createSessionEventReplyDelivery } from "./session-event-delivery.js";
import { prepareSourceReplyContinuation } from "./source-reply-continuation.js";
import {
  adoptSteeredReplyCompletion,
  recordSteeredReplyCompletion,
} from "./steered-reply-completion.js";

const destination = {
  cfg: {},
  channel: "matrix",
  to: "!room:example.invalid",
  replyKind: "final",
  mirror: false,
} as const;
function prepare(payload: ReplyPayload) {
  const plan = createStructuredOutboundPayloadPlan([payload])[0];
  assert(plan, "Expected a renderable prepared reply");
  return plan;
}

describe("prepared reply routing", () => {
  const fixtures = installRouteReplyFixture();
  let visible: ReplyPayload[];
  let beforeDelivery: (() => Promise<void>) | undefined;

  beforeEach(() => {
    visible = [];
    beforeDelivery = undefined;
    const outbound: ChannelOutboundAdapter = {
      deliveryMode: "direct",
      sendText: async ({ text }) => {
        visible.push({ text });
        return { channel: "matrix", messageId: "text-sent" };
      },
      sendMedia: async ({ text, mediaUrl, audioAsVoice, replyToId, onPlatformSendDispatch }) => {
        await beforeDelivery?.();
        await onPlatformSendDispatch?.();
        visible.push({ text, mediaUrl, audioAsVoice, replyToId: replyToId ?? undefined });
        return { channel: "matrix", messageId: "media-sent" };
      },
    };
    fixtures.register(outbound, {
      messaging: {
        transformReplyPayload: ({ payload }) => ({
          ...payload,
          text: `${payload.text} transformed`,
        }),
      },
      threading: { resolveReplyTransport: () => ({ replyToId: "routed-target", threadId: null }) },
    });
  });

  it.each(["raw", "prepared"] as const)(
    "preserves the %s directive contract through channel transformation and durable delivery",
    async (operation) => {
      const payload = {
        text: "[[reply_to:literal]] [[audio_as_voice]] caption",
        mediaUrl: "https://example.invalid/clip.ogg",
      };
      const params = {
        ...destination,
        cfg: { messages: { responsePrefix: "[prefix]" } },
        replyKind: "block" as const,
      };
      const result =
        operation === "prepared"
          ? await routePreparedReply({ ...params, plan: prepare(payload) })
          : await routeReply({ ...params, payload });

      expect(result).toMatchObject({ ok: true, delivered: true, messageId: "media-sent" });
      expect(visible).toEqual([
        {
          text:
            operation === "prepared"
              ? "[prefix] [[reply_to:literal]] [[audio_as_voice]] caption transformed"
              : "[prefix] caption transformed",
          mediaUrl: "https://example.invalid/clip.ogg",
          audioAsVoice: operation === "raw" ? true : undefined,
          replyToId: "routed-target",
        },
      ]);
    },
  );

  it("delivers admitted final reasoning through the prepared transport", async () => {
    const result = await routePreparedReply({
      ...destination,
      plan: prepare({ text: "Reasoning for the report.", isReasoning: true }),
    });
    expect(result).toMatchObject({ ok: true, delivered: true, messageId: "text-sent" });
    expect(visible).toEqual([{ text: "Reasoning for the report. transformed" }]);
  });

  it("sends a restart continuation as a reply to its original message in the saved thread", async () => {
    const route = {
      channel: destination.channel,
      to: destination.to,
      accountId: "fixture",
      threadId: "thread",
    };
    const scope = { agentId: "main", sessionKey: "agent:main:restart-reply" };
    const sendText = vi.fn<NonNullable<ChannelOutboundAdapter["sendText"]>>(async () => ({
      channel: "matrix",
      messageId: "sent",
    }));
    fixtures.register(
      { deliveryMode: "direct", sendText },
      {
        threading: {
          resolveReplyTransport: ({ replyToIsExplicit, replyToId }) => ({
            replyToId: replyToIsExplicit ? replyToId : null,
          }),
        },
      },
    );
    setRuntimeConfigSnapshot({});
    try {
      const delivery = createSessionEventReplyDelivery({
        ...scope,
        options: {
          ...scope,
          source: "restart",
          deliveryContext: route,
          restartReplyToId: "original-message",
        },
        signal: new AbortController().signal,
        target: () => undefined,
        route: () => route,
        prepareCurrent: async () => {},
        assertCurrent: () => {},
        assertEffectCurrent: () => {},
        shouldSuppressFinal: () => false,
      });
      await delivery.deliver(
        { text: "Checked the result", replyToId: "not-the-original" },
        "final",
      );
      expect(delivery.delivered).toBe(true);
      expect(sendText).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          to: route.to,
          accountId: route.accountId,
          threadId: route.threadId,
          text: "Checked the result",
          replyToId: "original-message",
        }),
      );
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  it.for([
    "stored",
    "rejected",
    "declined",
    "successive",
    "shared",
    "stale",
    "report-rejected",
  ] as const)(
    "preserves source replies and confirms only stored task answers: %s",
    async (writeOutcome, { signal }) => {
      const scope = { agentId: "main", sessionKey: "agent:main:joined-event" };
      const route = { channel: "matrix", to: "!room:example.invalid", accountId: "default" };
      const writeStarted = createDeferred();
      const writeGate = createDeferred();
      const buffered = createDeferred();
      const taskWrites: Array<{ id: string; texts: string[] }> = [];
      const stale = writeOutcome === "stale";
      const reportRejected = writeOutcome === "report-rejected";
      const scheduled = stale || reportRejected;
      const successive = writeOutcome === "successive";
      const shared = writeOutcome === "shared";
      const stored = writeOutcome !== "rejected" && writeOutcome !== "declined";
      fixtures.register({
        deliveryMode: "direct",
        sendText: async ({ text }) => {
          if (reportRejected) {
            throw new Error("report rejected");
          }
          visible.push({ text });
          return { channel: "matrix", messageId: "earlier-answer" };
        },
      });
      setRuntimeConfigSnapshot({});
      const taskDelivery = (id: string) =>
        Object.assign(
          async (
            batch: QueuedFollowupReplyBatch,
            reportDelivery?: (receipt: { visibleReplySent: boolean }) => void,
          ) => {
            writeStarted.resolve();
            await writeGate.promise;
            if (writeOutcome === "rejected") {
              throw new Error("task write rejected");
            }
            if (writeOutcome === "declined") {
              reportDelivery?.({ visibleReplySent: false });
              return;
            }
            taskWrites.push({ id, texts: batch.payloads.map((payload) => payload.text ?? "") });
          },
          { ownsCompletion: (channel: string | undefined) => channel === "matrix" },
        );
      const deliver = taskDelivery("first");
      const joined = createQueueTestRun(
        {
          prompt: "joined question",
          originatingChannel: route.channel,
          originatingTo: route.to,
          originatingAccountId: route.accountId,
          queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver },
        },
        { ...scope, agentDir: fixtures.tmpDir(), workspaceDir: fixtures.tmpDir() },
      );
      const operation = createTestReplyOperation({ sessionKey: scope.sessionKey });
      const event = {
        ...joined,
        queuedFollowupReplyDisposition: undefined,
        run: {
          ...joined.run,
          internalEventExecution: { onStarted: () => {}, onTerminal: async () => {} },
        },
      };
      const continuation = prepareSourceReplyContinuation(
        {
          followupRun: event,
          sessionKey: scope.sessionKey,
          replyOperation: operation,
          opts: undefined,
        },
        "event-run",
      );
      adoptSteeredReplyCompletion(
        operation,
        joined,
        { Provider: "matrix", From: route.to },
        "first",
      );
      if (successive || shared) {
        adoptSteeredReplyCompletion(
          operation,
          {
            ...joined,
            queuedFollowupReplyDisposition: {
              kind: "deliver",
              sendPolicy: "allow",
              deliver: taskDelivery("second"),
            },
          },
          { Provider: "matrix", From: route.to },
          "second",
        );
      }
      recordSteeredReplyCompletion(operation, { kind: "completed" });
      const delivery = createSessionEventReplyDelivery({
        ...scope,
        options: {
          ...scope,
          source: scheduled ? "session" : "exec",
          deliveryContext: route,
          ...(scheduled
            ? {
                scheduledAutomation: {
                  ...TEST_SCHEDULED_TURN,
                  job: makeCronJob({
                    state: { nextRunAtMs: 1, runningAtMs: stale ? 14_400_001 : 1 },
                  }),
                },
              }
            : {}),
        },
        signal: operation.abortSignal,
        target: () => undefined,
        route: () => route,
        prepareCurrent: async () => {},
        assertCurrent: () => {},
        assertEffectCurrent: () => {},
        shouldSuppressFinal: () => false,
        joinedReplyOwed: () => true,
        operation: () => operation,
      });
      const dispatcher = createReplyDispatcher({
        deliver: async (payload, info) => {
          const result = await delivery.deliver(payload, info.kind);
          if (payload.text === "joined answer") {
            buffered.resolve();
          }
          return result;
        },
      });
      const block = { text: "joined block" };
      const blockOutcome = captureReplyDispatchDeliveryOutcome(block);
      dispatcher.sendBlockReply(
        setReplyPayloadMetadata(
          { text: "earlier block" },
          { precedingInputAnswer: true, ...(scheduled ? { beforeFirstInput: true as const } : {}) },
        ),
      );
      dispatcher.sendBlockReply(block);
      const answer = { text: "joined answer" };
      const outcome = captureReplyDispatchDeliveryOutcome(answer);
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata(
          { text: "earlier answer" },
          { precedingInputAnswer: true, ...(scheduled ? { beforeFirstInput: true as const } : {}) },
        ),
      );
      if (successive) {
        dispatcher.sendFinalReply(
          setReplyPayloadMetadata(
            { text: "first task answer" },
            {
              precedingInputAnswer: true,
              assistantTranscriptSource: { consumedSteeringInputIds: ["first"] },
            },
          ),
        );
      }
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata(answer, {
          assistantTranscriptSource: {
            consumedSteeringInputIds: successive
              ? ["second"]
              : shared
                ? ["first", "second"]
                : ["first"],
          },
        }),
      );
      dispatcher.markComplete();
      const settled = dispatcher.waitForIdle();
      try {
        await withinTest(buffered.promise, signal);
        await dispatcher.waitForDelivery?.();
        expect(shouldRetryReplyDispatch(await withinTest(blockOutcome.promise, signal))).toBe(true);
        expect(blockOutcome.hasPendingDelivery()).toBe(false);
        operation.complete();
        await withinTest(writeStarted.promise, signal);
        expect(visible).toEqual(
          scheduled ? [] : [{ text: "earlier block" }, { text: "earlier answer" }],
        );
        expect(taskWrites).toEqual([]);
        expect(outcome.getDeliveredPayload()).toBeUndefined();
        writeGate.resolve();
        const receipt = await withinTest(settled, signal);
        assert(receipt, "Expected the final dispatcher receipt");
        expect(receipt.counts.final).toMatchObject({
          delivered: successive ? 3 : stored ? 2 : 1,
          failedAfterSend: writeOutcome === "rejected" ? 1 : 0,
        });
        if (writeOutcome === "declined") {
          expect(outcome.hasPendingDelivery()).toBe(false);
          expect(await withinTest(outcome.promise, signal)).toBe("delivered-not-visible");
        }
        expect(taskWrites).toEqual(
          stored
            ? [
                { id: "first", texts: [successive ? "first task answer" : "joined answer"] },
                ...(successive || shared ? [{ id: "second", texts: ["joined answer"] }] : []),
              ]
            : [],
        );
        expect(outcome.getDeliveredPayload()?.text).toBe(stored ? "joined answer" : undefined);
        if (scheduled) {
          expect(delivery.delivered).toBe(false);
          expect(delivery.deliveryError).toContain(stale ? "started 240m late" : "report rejected");
        }
      } finally {
        operation.complete();
        writeGate.resolve();
        await settled;
        continuation?.close();
        clearRuntimeConfigSnapshot();
      }
    },
  );

  it("takes a session job's summary from the reply behind a status notice", async () => {
    const scope = { agentId: "main", sessionKey: "agent:main:notice-first" };
    const delivery = createSessionEventReplyDelivery({
      ...scope,
      options: { ...scope, source: "session", deliver: false },
      signal: new AbortController().signal,
      target: () => undefined,
      route: () => undefined,
      prepareCurrent: async () => {},
      assertCurrent: () => {},
      assertEffectCurrent: () => {},
      shouldSuppressFinal: () => false,
    });
    await delivery.deliver({ text: "Workspace conflict", isStatusNotice: true }, "final");
    expect(delivery.summary).toBeUndefined();
    await delivery.deliver({ text: "Report sent." }, "final");
    expect(delivery.summary).toBe("Report sent.");
  });

  it.each([
    ["generation", "raw"],
    ["generation", "prepared"],
    ["writer", "prepared"],
  ] as const)("rejects a replaced %s after awaited %s channel work", async (owner, operation) => {
    const { replaceSessionEntry } = await import("../../config/sessions/session-accessor.js");
    const session = {
      agentId: "main",
      storePath: path.join(fixtures.tmpDir(), "sessions.json"),
      sessionKey: "agent:main:route-authority",
    };
    const entry = { sessionId: "original-session", updatedAt: 1 };
    const authority =
      owner === "generation"
        ? { lifecycleRevision: "original-generation" }
        : { activeWriterRunId: "original-writer" };
    await replaceSessionEntry(session, { ...entry, ...authority });
    beforeDelivery = async () => {
      await replaceSessionEntry(session, {
        ...entry,
        ...(owner === "generation"
          ? { lifecycleRevision: "reset" }
          : { activeWriterRunId: "replacement-writer" }),
      });
    };
    const payload = { text: "old answer", mediaUrl: "https://example.invalid/clip.ogg" };
    if (owner === "writer") {
      setReplyPayloadMetadata(payload, {
        sessionWriterDeliveryAuthority: {
          ...session,
          expectedSessionId: entry.sessionId,
          expectedWriterRunId: "original-writer",
        },
      });
    }
    const params = {
      ...destination,
      cfg: { session: { store: session.storePath } },
      sessionKey: session.sessionKey,
      ...(owner === "generation"
        ? {
            sessionGeneration: chatRef(session),
          }
        : {}),
    };
    const result =
      operation === "prepared"
        ? await routePreparedReply({ ...params, plan: prepare(payload) })
        : await routeReply({ ...params, payload });
    expect(result).toMatchObject({ ok: false, delivered: false });
    expect(result.error).toContain(
      owner === "generation"
        ? "original session generation no longer accepts"
        : "Session writer changed before final reply delivery",
    );
    expect(visible).toEqual([]);
  });

  it("rejects a producer retired during its final delivery preparation", async () => {
    let current = true;
    const beforeDeliver = vi.fn(async () => {
      current = false;
    });
    const result = await routeReply({
      ...destination,
      payload: { text: "event update", mediaUrl: "https://example.invalid/clip.ogg" },
      beforeDeliver,
      assertCurrent: () => {
        if (!current) {
          throw new Error("event producer retired");
        }
      },
    });
    expect(result).toMatchObject({ ok: false, delivered: false });
    expect(result.error).toContain("event producer retired");
    expect(visible).toEqual([]);
  });
});
