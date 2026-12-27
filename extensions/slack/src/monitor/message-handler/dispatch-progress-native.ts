import type { AnyChunk } from "@slack/types";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { appendSlackStream } from "../../streaming.js";
import type { SlackDispatchSetup } from "./dispatch-setup.js";
import type { SlackStreamingDeliveryRuntime } from "./dispatch-streaming.js";

export function createSlackNativeProgressTransport(params: {
  setup: Pick<SlackDispatchSetup, "replyPlan">;
  delivery: SlackStreamingDeliveryRuntime;
}) {
  const { replyPlan } = params.setup;
  const { delivery } = params;

  const markDelivered = (threadTs?: string) => {
    const session = delivery.streamSession;
    if (!session?.delivered) {
      return false;
    }
    delivery.observedReplyDelivery = true;
    if (threadTs) {
      delivery.rememberDeliveredThreadTs("block", threadTs);
    }
    return true;
  };

  const waitForStart = async (): Promise<boolean> => {
    if (delivery.streamSession || !delivery.nativeProgressStreamStartPromise) {
      return true;
    }
    try {
      await delivery.nativeProgressStreamStartPromise;
    } catch {
      delivery.streamFailed = true;
      return false;
    }
    return !delivery.streamFailed;
  };

  const start = async (
    update: { text?: string; chunks?: AnyChunk[] },
    retainedThreadTs?: string,
  ): Promise<boolean> => {
    const streamThreadTs = retainedThreadTs ?? replyPlan.nextThreadTs();
    if (!streamThreadTs) {
      logVerbose(
        "slack-stream: no reply thread target for native progress stream start, falling back",
      );
      delivery.streamFailed = true;
      return false;
    }
    delivery.nativeProgressStreamThreadTs = streamThreadTs;
    const startPromise = delivery.startStream({
      threadTs: streamThreadTs,
      ...(update.text ? { text: update.text } : {}),
      ...(update.chunks ? { chunks: update.chunks } : {}),
      taskDisplayMode: "plan",
    });
    delivery.nativeProgressStreamStartPromise = startPromise;
    try {
      await startPromise;
      const delivered = markDelivered(streamThreadTs);
      return update.chunks ? delivered : true;
    } finally {
      delivery.nativeProgressStreamStartPromise = null;
    }
  };

  const append = async (update: {
    text?: string;
    chunks?: AnyChunk[];
  }): Promise<boolean | "rotated"> => {
    if (await delivery.rotateInterruptedStream()) {
      return "rotated";
    }
    const session = delivery.streamSession;
    if (!session) {
      return false;
    }
    delivery.streamLedger.record(update);
    const result = await appendSlackStream({
      session,
      ...(update.text ? { text: update.text } : {}),
      ...(update.chunks?.length ? { chunks: update.chunks } : {}),
    });
    // session.delivered can refer to an earlier update. Keep rejected tasks out of the snapshot.
    if (result === "stopped") {
      return false;
    }
    const delivered = markDelivered(delivery.nativeProgressStreamThreadTs);
    return update.chunks?.length ? delivered : true;
  };

  return { append, start, waitForStart };
}
