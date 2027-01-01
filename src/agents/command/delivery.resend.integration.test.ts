import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import { withAdminIngress } from "../../channels/message-access/operator-authority.test-support.js";
import { readAgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { deliverCommittedAgentReply } from "../../gateway/agent-turn/agent-committed-delivery.js";
import {
  createAgentReplyDeliveryId,
  resolveAgentReplyDeliveryIds,
} from "../../infra/outbound/agent-reply-delivery.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import {
  deliverFinal,
  matrixPlugin,
  persistMarker,
  runtime,
  textReceipt,
} from "./delivery.test-support.js";

afterEach(resetPluginRuntimeStateForTest);

const queueWriteFault = useSqliteWorkerFault([
  {
    name: "reject_reply_enqueue",
    match: /^insert into delivery_queue_entries /,
    sql: "CREATE TEMP TRIGGER reject_reply_enqueue BEFORE INSERT ON delivery_queue_entries WHEN NEW.queue_name = 'outbound-prepared-v1' BEGIN SELECT RAISE(ABORT, 'reply queue write rejected'); END",
  },
]);

it.each([
  { first: "stopped before the send", sent: 1, status: "sent" },
  { first: "stopped again during the resend", sent: 1, status: "sent" },
  { first: "sent", sent: 1, status: "sent" },
  { first: "already sent by the message tool", sent: 0, status: "failed" },
  { first: "from before a reset", sent: 0, status: "failed" },
  { first: "not recorded", sent: 0, status: "failed" },
])("resends a saved reply at most once when it was $first", async ({ first, sent, status }) => {
  await withAdminIngress(async ({ state, cfg }) => {
    const target = {
      agentId: "main",
      sessionKey: "agent:main:matrix:direct:owner",
      storePath: path.join(state.sessionsDir(), "sessions.json"),
    };
    const entry = { sessionId: "resend", lifecycleRevision: "one", updatedAt: Date.now() };
    await replaceSessionEntry(target, entry);
    const source = { ...target, sessionId: entry.sessionId, runId: "run-1" };
    const writes: string[] = [];
    const plugin = matrixPlugin(async ({ text, onPlatformSendDispatch }) => {
      await onPlatformSendDispatch?.();
      writes.push(text);
      return textReceipt("reply");
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
    const opts = {
      message: "hi",
      deliver: true,
      replyChannel: "matrix",
      replyTo: "!owner:example",
      sessionKey: target.sessionKey,
      runId: "run-1",
      allowModelOverride: false,
    };
    const result = () => ({
      payloads: [{ text: "mine", mediaUrl: null }],
      meta: { durationMs: 0 },
    });
    if (first !== "not recorded") {
      const payloads = [{ text: "mine" }];
      const marker = await persistMarker(target, entry, payloads, {
        sourceRunId: "run-1",
        deliveryId:
          first === "stopped again during the resend"
            ? resolveAgentReplyDeliveryIds(source).resend
            : createAgentReplyDeliveryId(
                first === "from before a reset" ? { ...source, sessionId: "older" } : source,
                payloads,
                first === "already sent by the message tool"
                  ? { messagingToolSentTexts: ["mine"] }
                  : {},
              ),
      });
      if (first === "sent") {
        await deliverFinal(target, {
          cfg,
          opts,
          sessionEntry: marker.sessionEntry,
          result: { meta: { durationMs: 0 } },
          payloads,
        });
      }
    }
    const resend = () =>
      deliverCommittedAgentReply({
        saved: { result: result(), runId: "run-1", complete: true },
        identity: { ...target, sessionId: entry.sessionId },
        opts,
        context: { deps: {}, getRuntimeConfig: () => cfg } as never,
        runtime,
        signal: new AbortController().signal,
        assertCurrent: () => {},
      });

    for (const attempt of [await resend(), await resend()]) {
      expect(attempt?.payloads?.[0]?.text).toBe("mine");
      expect(attempt?.deliveryStatus?.status).toBe(status);
      expect(readAgentRunTerminalOutcome(attempt)).toBe(status === "failed" ? "failed" : undefined);
    }
    expect(writes).toEqual(Array.from({ length: sent }, () => "mine"));
    expect(loadSessionEntry(target)?.pendingFinalDelivery?.deliveries?.[0]?.state).toBe(
      first === "sent" ? "delivered" : sent || first === "not recorded" ? undefined : "prepared",
    );
  });
});

it.each([{ bestEffortDeliver: true }, { bestEffortDeliver: false }])(
  "sends nothing when the queue record cannot be saved, then resends once: %o",
  async ({ bestEffortDeliver }) => {
    await withAdminIngress(async ({ state, cfg }) => {
      const target = {
        agentId: "main",
        sessionKey: "agent:main:matrix:direct:owner",
        storePath: path.join(state.sessionsDir(), "sessions.json"),
      };
      const entry = { sessionId: "resend", lifecycleRevision: "one", updatedAt: Date.now() };
      await replaceSessionEntry(target, entry);
      const source = { ...target, sessionId: entry.sessionId, runId: "run-1" };
      const writes: string[] = [];
      const plugin = matrixPlugin(async ({ text, onPlatformSendDispatch }) => {
        await onPlatformSendDispatch?.();
        writes.push(text);
        return textReceipt("reply");
      });
      setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
      const opts = {
        message: "hi",
        deliver: true,
        bestEffortDeliver,
        replyChannel: "matrix",
        replyTo: "!owner:example",
        sessionKey: target.sessionKey,
        runId: "run-1",
        allowModelOverride: false,
      };
      const payloads = [{ text: "mine" }];
      const marker = await persistMarker(target, entry, payloads, {
        sourceRunId: "run-1",
        deliveryId: createAgentReplyDeliveryId(source, payloads, {}),
      });
      const resend = () =>
        deliverCommittedAgentReply({
          saved: {
            result: { payloads: [{ text: "mine", mediaUrl: null }], meta: { durationMs: 0 } },
            runId: "run-1",
            complete: true,
          },
          identity: { ...target, sessionId: entry.sessionId },
          opts,
          context: { deps: {}, getRuntimeConfig: () => cfg } as never,
          runtime,
          signal: new AbortController().signal,
          assertCurrent: () => {},
        });

      queueWriteFault.enable();
      const first = deliverFinal(target, {
        cfg,
        opts,
        sessionEntry: marker.sessionEntry,
        result: { meta: { durationMs: 0 } },
        payloads,
      });
      if (bestEffortDeliver) {
        expect((await first)?.deliveryStatus).toMatchObject({
          status: "failed",
          errorMessage: expect.stringContaining("reply queue write rejected"),
        });
      } else {
        await expect(first).rejects.toThrow("Delivery queue admission rejected before publication");
      }
      expect(writes).toEqual([]);

      queueWriteFault.disable();
      for (const attempt of [await resend(), await resend()]) {
        expect(attempt?.deliveryStatus?.status).toBe("sent");
      }
      expect(writes).toEqual(["mine"]);
    });
  },
);
