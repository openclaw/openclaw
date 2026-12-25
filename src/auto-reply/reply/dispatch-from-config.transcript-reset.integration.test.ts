import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { createChannelIngressDrain } from "../../channels/message/ingress-drain.js";
import {
  createTestIngressQueue,
  type IngressDrainTestPayload,
  withTempState,
} from "../../channels/message/ingress-drain.test-helpers.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
  resetSessionEntryLifecycle,
} from "../../config/sessions/session-accessor.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createRuntimeChannel } from "../../plugins/runtime/runtime-channel.js";
import { runSessionMutation } from "../../sessions/session-controller.lifecycle.js";
import { withReplyDispatcher } from "../dispatch-dispatcher.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { dispatchReplyFromConfig } from "./dispatch-from-config.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";

const sessionKey = "agent:main:proof-delivery-reset";
const sessionId = "proof-original-session";
const text = "Accepted reply must survive its reset boundary.";
const resetCases = [false, true, "plugin"] as const;

describe("accepted dispatch reply transcript custody", () => {
  const fixture = useTempSessionsFixture("dispatch-transcript-reset-");

  it.for(resetCases)("records the accepted reply before reset=%s", async (reset, { signal }) => {
    const storePath = fixture.storePath();
    const target = { agentId: "main", sessionKey, sessionId, storePath };
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: { main: {} },
        defaults: { workspace: path.dirname(storePath) },
      },
      session: { store: storePath },
      plugins: { enabled: false },
      messages: { visibleReplies: "automatic" },
    };
    await replaceSessionEntry(target, {
      sessionId,
      updatedAt: Date.now(),
      lifecycleRevision: "before-reset",
      activeWriterRunId: "proof-run",
    });
    const accepted = createTestCheckpoint();
    const releaseReceipt = createDeferred();
    const mutationPrepared = createTestCheckpoint();
    const requests: string[] = [];
    const order: string[] = [];
    const dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        requests.push(payload.text ?? "");
        order.push("transport-accepted");
        accepted.resolve();
        await releaseReceipt.promise;
        order.push("transport-receipt");
        return { visibleReplySent: true };
      },
    });
    const settle: typeof withReplyDispatcher =
      reset === "plugin" ? ({ run }) => run() : withReplyDispatcher;
    const dispatchReply =
      reset === "plugin"
        ? createRuntimeChannel().reply.dispatchReplyFromConfig
        : dispatchReplyFromConfig;
    const dispatch = settle({
      dispatcher,
      run: () =>
        dispatchReply({
          cfg,
          dispatcher,
          ctx: {
            AgentId: "main",
            Body: "Return the accepted reply.",
            CommandAuthorized: true,
            Provider: "webchat",
            Surface: "webchat",
            ChatType: "direct",
            From: "proof-user",
            To: "proof-user",
            SessionKey: sessionKey,
            MessageSid: `proof-input-${reset}`,
            InboundAccessAuthorized: true,
          },
          replyOptions: { runId: "proof-run", abortSignal: signal },
          replyResolver: async () => {
            return setReplyPayloadMetadata(
              { text },
              {
                sourceReplyTranscriptMirror: {
                  agentId: target.agentId,
                  sessionKey,
                  expectedSessionId: sessionId,
                  idempotencyKey: "proof-accepted-reply",
                  text,
                },
              },
            );
          },
        }),
    });
    let mutation: Promise<unknown> | undefined;
    try {
      await accepted.waitBefore(dispatch, "Dispatch completed before transport acceptance", signal);
      if (reset) {
        mutation = runSessionMutation({
          scope: storePath,
          agentId: "main",
          identities: [sessionKey, sessionId],
          kind: "reset",
          policy: "preempt",
          signal,
          preempt: { cause: "reset", activeRun: "abort", waitingInputs: "cancel" },
          prepare: async () => {
            mutationPrepared.resolve();
          },
          run: async () => {
            order.push("reset-entered");
            await resetSessionEntryLifecycle({
              ...target,
              target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
              resetBoundary: { context: "clear", reason: "new", cwd: path.dirname(storePath) },
              archivePreviousTranscript: false,
              buildNextEntry: () => ({
                sessionId,
                updatedAt: Date.now(),
                lifecycleRevision: "after-reset",
              }),
            });
            order.push("reset-committed");
          },
        });
        await mutationPrepared.waitBefore(mutation, "Reset completed before preparation", signal);
      }
      releaseReceipt.resolve();
      await dispatch;
      await mutation;
      const events = await loadTranscriptEvents(target);
      const replies = events.filter((event) => JSON.stringify(event).includes(text));
      expect(requests).toEqual([text]);
      expect(replies).toHaveLength(1);
      if (reset) {
        const replyIndex = events.indexOf(replies[0]);
        const resetIndex = events.findIndex((event) => isRecord(event) && event.type === "reset");
        expect(resetIndex).toBeGreaterThan(replyIndex);
        expect(loadSessionEntry(target)).toMatchObject({
          sessionId,
          lifecycleRevision: "after-reset",
        });
        expect(order).toEqual([
          "transport-accepted",
          "transport-receipt",
          "reset-entered",
          "reset-committed",
        ]);
      }
    } finally {
      releaseReceipt.resolve();
      await Promise.allSettled([dispatch, mutation]);
    }
  });

  it.each(["/new", "/reset"] as const)(
    "protects standalone %s SQLite rollover via onAdoptionFinalizing and adopts before reply notice",
    async (commandText) => {
      const storePath = fixture.storePath();
      const resetSessionKey = `agent:main:reset-lifecycle-${commandText.slice(1)}`;
      const oldStartedAt = Date.now() - 60_000;
      const target = {
        agentId: "main",
        sessionKey: resetSessionKey,
        sessionId: `before-${commandText.slice(1)}`,
        storePath,
      };
      const cfg: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          entries: { main: {} },
          defaults: { workspace: path.dirname(storePath) },
        },
        session: { store: storePath },
        plugins: { enabled: false },
        messages: { visibleReplies: "automatic" },
      };
      await replaceSessionEntry(target, {
        sessionId: target.sessionId,
        updatedAt: oldStartedAt,
        sessionStartedAt: oldStartedAt,
      });

      await withTempState(async (stateDir) => {
        const queue = createTestIngressQueue(stateDir);
        await queue.enqueue("201", { text: commandText }, { laneKey: "topic:42" });
        const order: string[] = [];
        const delivered: string[] = [];
        let finalizingTrigger = false;
        let resetSignal: AbortSignal | undefined;

        const drain = createChannelIngressDrain<IngressDrainTestPayload>({
          queue,
          orderBy: "id",
          shouldSupersedePending: async (candidate) => candidate.id === "202",
          dispatchClaimedEvent: async (event, lifecycle) => {
            if (event.id !== "201") {
              await lifecycle.onAdopted();
              return { kind: "completed" };
            }
            resetSignal = lifecycle.abortSignal;
            const dispatcher = createReplyDispatcher({
              deliver: async (payload) => {
                if (payload.text) {
                  delivered.push(payload.text);
                }
                order.push("delivered");
                return { visibleReplySent: true };
              },
            });
            await withReplyDispatcher({
              dispatcher,
              run: () =>
                dispatchReplyFromConfig({
                  cfg,
                  dispatcher,
                  ctx: {
                    AgentId: "main",
                    Body: commandText,
                    CommandBody: commandText,
                    RawBody: commandText,
                    CommandAuthorized: true,
                    Provider: "telegram",
                    Surface: "telegram",
                    ChatType: "group",
                    From: "user-1",
                    To: "telegram:-1001:topic:42",
                    SessionKey: resetSessionKey,
                    MessageSid: `msg-${commandText.slice(1)}`,
                    InboundAccessAuthorized: true,
                  },
                  replyOptions: {
                    turnAdoptionLifecycle: {
                      admission: "exclusive",
                      abortSignal: lifecycle.abortSignal,
                      onAdoptionFinalizing: () => {
                        order.push("onAdoptionFinalizing");
                        lifecycle.onAdoptionFinalizing();
                        if (!finalizingTrigger) {
                          finalizingTrigger = true;
                          void queue
                            .enqueue("202", { text: "/stop" }, { laneKey: "topic:42" })
                            .then(() => drain.drainOnce());
                        }
                      },
                      onAdopted: async () => {
                        order.push("onAdopted");
                        await lifecycle.onAdopted();
                      },
                      onDeferred: () => lifecycle.onDeferred(),
                      onAbandoned: () => lifecycle.onAbandoned(),
                    },
                  },
                }),
            });
            return { kind: "completed" };
          },
        });

        try {
          await drain.drainOnce();
          await drain.waitForIdle();
          await vi.waitFor(async () => {
            expect((await queue.enqueue("201", { text: commandText })).kind).toBe("completed");
          });
          expect(resetSignal?.aborted).toBe(false);
          expect(order[0]).toBe("onAdoptionFinalizing");
          const adoptedIdx = order.indexOf("onAdopted");
          const deliveredIdx = order.indexOf("delivered");
          expect(adoptedIdx).toBeGreaterThan(0);
          expect(deliveredIdx).toBeGreaterThan(adoptedIdx);
          expect(delivered).toEqual([
            commandText === "/reset" ? "✅ Session reset." : "✅ New session started.",
          ]);
          const updated = loadSessionEntry(target);
          expect(updated?.sessionStartedAt).toBeGreaterThan(oldStartedAt);
        } finally {
          drain.dispose();
        }
      });
    },
  );
});
