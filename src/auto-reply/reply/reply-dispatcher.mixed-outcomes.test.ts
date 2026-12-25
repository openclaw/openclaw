import * as fc from "fast-check";
import { assert, describe, expect, it } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { PlatformMessageNotDispatchedError } from "../../plugin-sdk/error-runtime.js";
import { createReplyDispatcher, settleReplyDispatcher } from "../../plugin-sdk/reply-runtime.js";
import type { ReplyPayload } from "../reply-payload.js";
import {
  attachReplyDispatchUndeliveredFallback,
  captureReplyDispatchDeliveryOutcome,
} from "./reply-dispatcher.js";

const outcomes = ["success", "suppressed", "unsent", "ambiguous"] as const;
type Outcome = (typeof outcomes)[number];
const mixedBatch = fc
  .array(fc.record({ outcome: fc.constantFrom(...outcomes), completionRank: fc.nat() }), {
    minLength: 2,
    maxLength: 6,
  })
  .filter((batch) => new Set(batch.map(({ outcome }) => outcome)).size > 1);

const examples: [Array<{ outcome: Outcome; completionRank: number }>][] = [
  [
    [
      { outcome: "success", completionRank: 3 },
      { outcome: "suppressed", completionRank: 2 },
      { outcome: "unsent", completionRank: 1 },
      { outcome: "ambiguous", completionRank: 0 },
    ],
  ],
  [
    [
      { outcome: "ambiguous", completionRank: 5 },
      { outcome: "unsent", completionRank: 0 },
      { outcome: "success", completionRank: 4 },
      { outcome: "ambiguous", completionRank: 1 },
      { outcome: "unsent", completionRank: 3 },
      { outcome: "suppressed", completionRank: 2 },
    ],
  ],
];

describe("SDK reply dispatcher mixed settlement", () => {
  it("preserves each sibling and sends only the alternatives whose primaries were proven unsent", async ({
    signal,
  }) => {
    await fc.assert(
      fc.asyncProperty(mixedBatch, async (batch) => {
        const allStarted = createDeferred();
        const attempts: string[] = [];
        const replies = batch.map(({ outcome, completionRank }, index) => {
          const payload = { text: `reply ${index}` };
          return {
            outcome,
            completionRank,
            payload,
            alternative: `alternative ${index}`,
            complete: createDeferred(),
            settlement: captureReplyDispatchDeliveryOutcome(payload),
          };
        });
        const byText = new Map(replies.map((reply) => [reply.payload.text, reply]));
        const dispatcher = createReplyDispatcher({
          deliver: async ({ text }: ReplyPayload) => {
            assert(text);
            attempts.push(text);
            const primary = byText.get(text);
            if (!primary) {
              return { visibleReplySent: true };
            }
            if (attempts.length === replies.length) {
              allStarted.resolve();
            }
            return {
              finalization: primary.complete.promise.then(() => providerResult(primary.outcome)),
            };
          },
        });
        const primaryTexts = replies.map(({ payload }) => payload.text);
        for (const { payload, alternative } of replies) {
          attachReplyDispatchUndeliveredFallback(payload, { text: alternative });
          expect(dispatcher.sendFinalReply(payload)).toBe(true);
        }
        const settled = settleReplyDispatcher({ dispatcher });
        try {
          await withinTest(
            awaitGateBeforeSettlement(
              allStarted.promise,
              settled,
              "Settled before all replies started",
            ),
            signal,
          );
          expect(attempts).toEqual(primaryTexts);
        } finally {
          for (const reply of replies.toSorted((a, b) => a.completionRank - b.completionRank)) {
            reply.complete.resolve();
          }
          await Promise.allSettled([settled]);
        }

        const alternatives = replies
          .filter(({ outcome }) => outcome === "unsent")
          .map(({ alternative }) => alternative);
        expect(attempts).toEqual([...primaryTexts, ...alternatives]);
        const receipt = await settled;
        expect(receipt?.counts.final).toEqual({
          delivered:
            replies.filter(({ outcome }) => outcome === "success").length + alternatives.length,
          deliveredNotVisible: replies.filter(({ outcome }) => outcome === "suppressed").length,
          failedAfterSend: replies.filter(({ outcome }) => outcome === "ambiguous").length,
          failedBeforeSend: 0,
          cancelled: 0,
        });
        for (const { outcome, payload, alternative, settlement } of replies) {
          expect(settlement.getDeliveredPayload()?.text).toBe(
            outcome === "success" ? payload.text : outcome === "unsent" ? alternative : undefined,
          );
        }
      }),
      {
        numRuns: 1_000 + examples.length,
        examples,
      },
    );
  });
});

function providerResult(outcome: Outcome) {
  if (outcome === "unsent") {
    throw new PlatformMessageNotDispatchedError("Connection refused before sending", {
      cause: undefined,
    });
  }
  return {
    success: { visibleReplySent: true },
    suppressed: { visibleReplySent: false, suppression: { reason: "channel_transform" } },
    ambiguous: { visibleReplySent: true, ambiguous: true },
  }[outcome];
}
