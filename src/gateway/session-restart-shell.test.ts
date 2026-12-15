import { expect, it, vi } from "vitest";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { ackDelivery } from "../infra/outbound/delivery-queue-ack.js";
import {
  claimDeliveryPlatformSendAttempt,
  enqueueDeliveryOnce,
} from "../infra/outbound/delivery-queue-storage.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { GatewayLifecycleRuntime } from "./server-instance-runtime.types.js";
import { registerGatewayLifecycleRuntime } from "./server-lifecycle-runtime-context.js";
import { pauseInterruptedShellTurn } from "./session-restart-shell.js";

it.each(["deliver", "replace-marker", "transcript-only", "completed", "pending"] as const)(
  "guards the original channel, thread and reply before handoff (%s)",
  async (mode) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const db = openOpenClawAgentDatabase({ agentId: "main" });
      const target = { agentId: "main", sessionKey: "agent:main:original", storePath: db.path };
      const runId = "interrupted",
        marker = { sourceRunId: runId };
      writeSessionEntry(db, target.sessionKey, {
        sessionId: "window",
        updatedAt: 1,
        activeWriterRunId: runId,
      });
      await applySessionEntryOperation(target, {
        kind: "fields",
        patch: {
          resumeAfterRestart: marker,
          delivery: {
            kind: "external",
            context: { channel: "telegram", accountId: "fixture", to: "different-chat" },
            route: {
              channel: "telegram",
              accountId: "fixture",
              target: { to: "different-chat", chatType: "direct" },
            },
            origin: { provider: "telegram", accountId: "fixture", to: "different-chat" },
          },
        },
      });
      const route = {
        channel: "telegram",
        to: "original-chat",
        threadId: 7,
        accountId: "fixture",
        replyToId: "original-message",
      };
      const entry = await applySessionEntryOperation(target, {
        kind: "shell-call",
        runId,
        call: {
          callId: mode === "deliver" ? "child" : `call_123__thought__${"YWJj".repeat(7_500)}`,
          key: "private-receipt",
        },
        notice: route,
      });
      expect(entry?.delivery).toMatchObject({
        kind: "external",
        context: { to: "different-chat" },
      });
      expect(entry?.pendingShellCalls?.notice).toEqual(route);
      const handedOff: string[] = [];
      const sendNotice: GatewayLifecycleRuntime["sendNotice"] = async (notice) => {
        expect(notice).toMatchObject(route);
        if (mode === "completed" || mode === "pending") {
          if (handedOff.length) {
            throw new Error("Channel telegram is disabled");
          }
          notice.isCurrent?.({});
          const id = notice.idempotencyKey;
          await enqueueDeliveryOnce(
            {
              ...route,
              payloads: [{ text: notice.text }],
              completionRetention: "permanent",
            },
            id,
          );
          handedOff.push(notice.to);
          if (mode === "completed") {
            const claim = await claimDeliveryPlatformSendAttempt(id);
            if (!claim) {
              throw new Error("Expected a delivery claim");
            }
            await ackDelivery(id, undefined, { expectedPlatformSendAttemptId: claim });
          }
          throw new Error("Interrupted before session acknowledgement");
        }
        if (mode === "replace-marker") {
          await applySessionEntryOperation(target, {
            kind: "fields",
            patch: { resumeAfterRestart: { sourceRunId: "another-run" } },
          });
        }
        notice.isCurrent?.({});
        handedOff.push(notice.to);
        return { suppressed: false };
      };
      const unexpected = vi.fn(async () => {
        throw new Error("Unexpected model dispatch");
      });
      const release = registerGatewayLifecycleRuntime({
        dispatchSessionMethod: unexpected,
        dispatchAgent: unexpected,
        waitForAgent: unexpected,
        sendNotice,
      });
      try {
        const pause = () =>
          pauseInterruptedShellTurn({
            target,
            marker,
            entry: entry!,
            assertCurrent() {},
            transcriptOnly: mode === "transcript-only",
          });
        if (mode === "completed" || mode === "pending") {
          await expect(pause()).rejects.toThrow("Interrupted before session acknowledgement");
          expect((await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart).toEqual(
            marker,
          );
        }
        if (mode === "pending") {
          await expect(pause()).rejects.toThrow("Channel telegram is disabled");
          const recovered = await readSessionEntryReadOnlyInWorker(target);
          expect(recovered?.resumeAfterRestart).toEqual(marker);
          expect(recovered?.pendingShellCalls).toEqual(entry?.pendingShellCalls);
        } else if (mode !== "replace-marker") {
          await expect(pause()).resolves.toBe(true);
          expect(handedOff).toEqual(mode === "transcript-only" ? [] : ["original-chat"]);
          const recovered = await readSessionEntryReadOnlyInWorker(target);
          expect(recovered?.resumeAfterRestart).toBeUndefined();
          expect(recovered?.pendingShellCalls).toBeUndefined();
        } else {
          await expect(pause()).rejects.toThrow();
          expect(handedOff).toEqual([]);
          const recovered = await readSessionEntryReadOnlyInWorker(target);
          expect(recovered?.resumeAfterRestart?.sourceRunId).toBe("another-run");
          expect(recovered?.pendingShellCalls).toEqual(entry?.pendingShellCalls);
        }
        expect(unexpected).not.toHaveBeenCalled();
      } finally {
        release();
      }
    }),
);
