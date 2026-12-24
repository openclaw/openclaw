import path from "node:path";
import { afterAll, afterEach, assert, beforeAll, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { attachReplyDispatchUndeliveredFallback } from "../../auto-reply/reply/reply-dispatcher.js";
import type { ReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.types.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { PlatformMessageNotDispatchedError } from "../../plugin-sdk/error-runtime.js";
import { createReplyDispatcher, settleReplyDispatcher } from "../../plugin-sdk/reply-runtime.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createRuntimeChannel } from "../../plugins/runtime/runtime-channel.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createCtx, expectDispatched } from "./run-channel-turn.delivery.test-helpers.js";
import type { ChannelTurnDeliveryAdapter } from "./types.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-channel-delivery-property-");

afterEach(resetGlobalHookRunner);

describe("runtime.channel.inbound.dispatch", () => {
  let store: string;
  beforeAll(() => {
    store = path.join(sessionDirs.make(), "sessions.json");
  });
  it.for(deliveryMatrix(["prepare-veto", "hook-veto", "alpha", "beta"]))(
    "settles deferred siblings and preserves vetoes (%j, prepared=%s, reverse=%s)",
    async ([replies, prepared, reverseSettlement], { signal }) => {
      const sessionKey = "agent:main:telegram:direct:delivery-test";
      const finalizations = {
        alpha: createDeferred<ReturnType<typeof acceptedReply>>(),
        beta: createDeferred<ReturnType<typeof acceptedReply>>(),
      };
      const bothSending = createDeferred();
      const started: string[] = [];
      const deliver = async ({ text }: ReplyPayload) => {
        if (text !== "alpha" && text !== "beta") {
          throw new Error(`Vetoed reply reached transport: ${text}`);
        }
        started.push(text);
        if (started.length === 2) {
          bothSending.resolve();
        }
        return { visibleReplySent: false, finalization: finalizations[text].promise };
      };
      const replyPayloadSending = vi.fn<(event: unknown) => void>();
      const messageSending = vi.fn((event: unknown) =>
        (event as { content: string }).content === "hook-veto" ? { cancel: true } : undefined,
      );
      const settlementTrace: Array<{
        stage: "message_sent" | "onDelivered";
        messageId: string | undefined;
      }> = [];
      const messageSent = vi.fn((event: unknown) => {
        settlementTrace.push({
          stage: "message_sent",
          messageId: (event as { messageId?: string }).messageId,
        });
      });
      const onDelivered = vi.fn<NonNullable<ChannelTurnDeliveryAdapter["onDelivered"]>>(
        (_payload, _info, outcome) => {
          if (outcome?.visibleReplySent === true) {
            settlementTrace.push({ stage: "onDelivered", messageId: outcome.messageIds?.[0] });
          }
        },
      );
      initializeGlobalHookRunner(
        createMockPluginRegistry([
          { hookName: "reply_payload_sending", handler: replyPayloadSending },
          { hookName: "message_sending", handler: messageSending },
          { hookName: "message_sent", handler: messageSent },
        ]),
      );
      const runtime = createRuntimeChannel({
        dispatchReplyFromConfig: async ({ dispatcher }) => {
          for (const text of replies) {
            enqueueFinal(dispatcher, { text }, prepared);
          }
          return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
        },
      });
      const turn = runtime.inbound.dispatch({
        cfg: { session: { store } },
        channel: "telegram",
        route: { agentId: "main", sessionKey },
        ctxPayload: createCtx({
          Provider: "telegram",
          Surface: "telegram",
          SessionKey: sessionKey,
          OriginatingTo: "delivery-test",
        }),
        record: { createIfMissing: false },
        delivery: {
          preparePayload: (payload) => (payload.text === "prepare-veto" ? null : payload),
          deliver,
          deliverPrepared: (plan) => deliver(plan.payload),
          observeMessageSent: true,
          onDelivered,
        },
      });
      const settleOrder = reverseSettlement
        ? (["beta", "alpha"] as const)
        : (["alpha", "beta"] as const);
      try {
        await withinTest(
          awaitGateBeforeSettlement(bothSending.promise, turn, "Turn settled before both sends"),
          signal,
        );
        expect(messageSent).not.toHaveBeenCalled();
        expect(onDelivered.mock.calls.every((call) => call[2]?.visibleReplySent === false)).toBe(
          true,
        );
      } finally {
        for (const text of settleOrder) {
          finalizations[text].resolve(acceptedReply(text));
        }
        await Promise.allSettled([turn]);
      }
      const result = await turn;
      expectDispatched(result);
      const visible = replies.filter((text) => text === "alpha" || text === "beta");
      expect(started).toEqual(visible);
      expect(replyPayloadSending.mock.calls.map(([event]) => event)).toMatchObject(
        replies.map((text) => ({ payload: { text } })),
      );
      expect(messageSending.mock.calls.map(([event]) => event)).toMatchObject(
        replies.filter((text) => text !== "prepare-veto").map((content) => ({ content })),
      );
      expect(messageSent.mock.calls.map(([event]) => event)).toMatchObject(
        visible.map((text) => ({
          content: `final ${text}`,
          messageId: `sent-${text}`,
          success: true,
        })),
      );
      expect(
        onDelivered.mock.calls
          .slice(0, 2)
          .map(([payload, , outcome]) => [payload.text, outcome?.suppression?.reason]),
      ).toEqual(
        replies
          .filter((text) => text.endsWith("-veto"))
          .map((text) => [
            text,
            text === "prepare-veto" ? "no_visible_payload" : "cancelled_by_message_sending_hook",
          ]),
      );
      expect(
        onDelivered.mock.calls.slice(2).map(([payload, , outcome]) => [payload.text, outcome]),
      ).toEqual(visible.map((text) => [text, acceptedReply(text)]));
      for (const text of visible) {
        const messageId = `sent-${text}`;
        expect(
          settlementTrace
            .filter((entry) => entry.messageId === messageId)
            .map(({ stage }) => stage),
          `settlement order for ${messageId}`,
        ).toEqual(["message_sent", "onDelivered"]);
      }
      expect(result.dispatchResult.settledReceipt?.counts.final).toMatchObject({
        delivered: 2,
        deliveredNotVisible: 2,
      });
    },
  );
});

describe("SDK reply dispatcher settlement", () => {
  it.each(deliveryMatrix(["unconfirmed", "identityless", "unsent"]))(
    "sends an alternative only for the proven unsent reply (%j, prepared=%s, deferred=%s)",
    async (replies, prepared, deferred) => {
      const attempts: string[] = [];
      const deliver = async ({ text }: ReplyPayload) => {
        assert(text);
        attempts.push(text);
        const settle = () => {
          switch (text) {
            case "unconfirmed":
              return { visibleReplySent: true, ambiguous: true };
            case "identityless":
              return {
                visibleReplySent: false,
                suppression: { reason: "adapter_returned_no_identity" },
              };
            case "unsent":
              throw new PlatformMessageNotDispatchedError("Connection refused before sending", {
                cause: undefined,
              });
            default:
              return acceptedReply(text);
          }
        };
        return deferred ? { finalization: Promise.resolve().then(settle) } : settle();
      };
      const dispatcher = createReplyDispatcher({
        deliver,
        deliverPrepared: (plan) => deliver(plan.payload),
      });
      for (const text of replies) {
        enqueueFinal(dispatcher, { text }, prepared, { text: `alternative for ${text}` });
      }
      const receipt = await settleReplyDispatcher({ dispatcher });
      expect(attempts.filter((text) => text.startsWith("alternative"))).toEqual([
        "alternative for unsent",
      ]);
      expect(attempts.filter((text) => !text.startsWith("alternative"))).toEqual(replies);
      expect(receipt).toMatchObject({
        hasPendingDelivery: true,
        counts: { final: { delivered: 1, deliveredNotVisible: 1, failedAfterSend: 1 } },
      });
    },
  );
});

function deliveryMatrix(replies: string[]): [string[], boolean, boolean][] {
  return permutations(replies).flatMap((order) =>
    [false, true].flatMap((prepared) =>
      [false, true].map((variant): [string[], boolean, boolean] => [order, prepared, variant]),
    ),
  );
}

function permutations<T>(items: T[]): T[][] {
  if (items.length === 0) {
    return [[]];
  }
  return items.flatMap((item, index) =>
    permutations(items.toSpliced(index, 1)).map((rest) => [item].concat(rest)),
  );
}

function acceptedReply(text: string) {
  return { visibleReplySent: true, content: `final ${text}`, messageIds: [`sent-${text}`] };
}

function enqueueFinal(
  dispatcher: ReplyDispatcher,
  payload: ReplyPayload,
  prepared: boolean,
  fallback?: ReplyPayload,
) {
  if (prepared) {
    const [plan] = createStructuredOutboundPayloadPlan([payload]);
    assert(plan);
    assert(dispatcher.sendPreparedReply);
    if (fallback) {
      attachReplyDispatchUndeliveredFallback(plan.payload, fallback);
    }
    expect(dispatcher.sendPreparedReply("final", plan)).toBe(true);
  } else {
    if (fallback) {
      attachReplyDispatchUndeliveredFallback(payload, fallback);
    }
    expect(dispatcher.sendFinalReply(payload)).toBe(true);
  }
}
