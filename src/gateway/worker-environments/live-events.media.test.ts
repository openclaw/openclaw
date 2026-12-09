import { expect, it, vi } from "vitest";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { ID, msg, useWorkerLiveReceiver } from "./live-events.test-support.js";
import * as turnCapabilities from "./placement-turn-claim-events.js";

const receiver = useWorkerLiveReceiver("media");
const deltas = () => receiver.events.map((event) => event.data.delta);
const apply = receiver.apply;

it.each([false, true])(
  "prepares buffered reply media before publishing and fences revoked readers (%s)",
  async (revoke) => {
    const mediaUrl = "/managed/reply.txt";
    const reply = { text: "ready", mediaUrl, mediaUrls: [mediaUrl] };
    const started = createDeferredCore();
    const prepared = createDeferredCore<ReplyPayload>();
    using reader = vi
      .spyOn(turnCapabilities, "captureWorkerReplyMedia")
      .mockReturnValue(async () => {
        started.resolve();
        return prepared.promise;
      });
    await expect(
      apply({
        ...msg(2),
        event: {
          kind: "assistant",
          payload: { text: "MEDIA:./reply.txt", delta: "", mediaUrls: ["./reply.txt"] },
        },
      }),
    ).resolves.toEqual({ ok: true, result: { ackedSeq: 0 } });
    // Buffered publication retains its original reader across later capability changes.
    reader.mockReturnValue(undefined);
    const applying = apply(msg(1, "first"));
    await started.promise;
    expect(deltas()).toEqual(["first"]);
    if (revoke) {
      receiver.rx.clearEnvironment(ID.environmentId);
    }
    prepared.resolve(reply);
    const result = await applying;
    if (revoke) {
      expect(result.ok).toBe(false);
      expect(deltas()).toEqual(["first"]);
    } else {
      expect(result).toEqual({ ok: true, result: { ackedSeq: 2 } });
      expect(receiver.events.at(-1)?.data).toMatchObject({
        text: reply.text,
        delta: reply.text,
        replace: true,
        mediaUrls: reply.mediaUrls,
      });
    }
  },
);
