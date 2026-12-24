import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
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
import { waitForReplyDispatcherSettlement, withReplyDispatcher } from "../dispatch-dispatcher.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { dispatchReplyFromConfig } from "./dispatch-from-config.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";

const sessionKey = "agent:main:proof-delivery-reset";
const sessionId = "proof-original-session";
const text = "Accepted reply must survive its reset boundary.";

describe("accepted dispatch reply transcript custody", () => {
  const fixture = useTempSessionsFixture("dispatch-transcript-reset-");

  it.for([
    { owner: "core", reset: false },
    { owner: "core", reset: true },
    { owner: "plugin", reset: false },
    { owner: "plugin", reset: true },
    { owner: "settling plugin", reset: true },
  ])(
    "records the accepted $owner reply before reset=$reset",
    async ({ owner, reset }, { signal }) => {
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
      const dispatchReply =
        owner === "core"
          ? dispatchReplyFromConfig
          : createRuntimeChannel().reply.dispatchReplyFromConfig;
      const run = () =>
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
            MessageSid: `proof-input-${owner}-${reset}`,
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
        });
      const dispatch =
        owner === "plugin"
          ? run().then(() => waitForReplyDispatcherSettlement(dispatcher))
          : withReplyDispatcher({ dispatcher, run });
      let mutation: Promise<unknown> | undefined;
      try {
        await accepted.waitBefore(
          dispatch,
          "Dispatch completed before transport acceptance",
          signal,
        );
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
    },
  );
});
