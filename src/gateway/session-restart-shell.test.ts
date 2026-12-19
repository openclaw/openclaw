import { expect, it, vi } from "vitest";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { GatewayLifecycleRuntime } from "./server-instance-runtime.types.js";
import { registerGatewayLifecycleRuntime } from "./server-lifecycle-runtime-context.js";
import { pauseInterruptedShellTurn } from "./session-restart-shell.js";

it.each(["deliver", "requester-facts", "replace-marker", "transcript-only"] as const)(
  "guards the original channel, thread and reply before handoff (%s)",
  async (mode) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const db = openOpenClawAgentDatabase({ agentId: "main" });
      const target = { agentId: "main", sessionKey: "agent:main:original", storePath: db.path };
      const requester = { channelId: "telegram", accountId: "fixture", senderId: "2222" };
      const runId = "interrupted",
        marker =
          mode === "requester-facts"
            ? {
                sourceRunId: runId,
                operatorSource: {
                  kind: "channel-owner" as const,
                  sender: requester,
                  senderAliases: ["alias:2222"],
                  conversationId: "2222",
                },
              }
            : { sourceRunId: runId };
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
      // The shell call saves who its turn ran for, without what the marker adds about them.
      const savedNotice =
        mode === "requester-facts"
          ? { ...route, operatorSource: { kind: "channel-owner" as const, sender: requester } }
          : route;
      const entry = await applySessionEntryOperation(target, {
        kind: "shell-call",
        runId,
        call: {
          callId:
            mode === "deliver" || mode === "requester-facts"
              ? "child"
              : `call_123__thought__${"YWJj".repeat(7_500)}`,
          key: "private-receipt",
        },
        notice: savedNotice,
      });
      expect(entry?.delivery).toMatchObject({
        kind: "external",
        context: { to: "different-chat" },
      });
      expect(entry?.pendingShellCalls?.notice).toEqual(savedNotice);
      const handedOff: string[] = [];
      const sendNotice: GatewayLifecycleRuntime["sendNotice"] = async (notice) => {
        expect(notice).toMatchObject(route);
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
        const paused = pauseInterruptedShellTurn({
          target,
          marker,
          entry: entry!,
          assertCurrent() {},
          transcriptOnly: mode === "transcript-only",
        });
        if (mode !== "replace-marker") {
          await expect(paused).resolves.toBe(1);
          expect(handedOff).toEqual(
            mode === "deliver" || mode === "requester-facts" ? ["original-chat"] : [],
          );
          const recovered = await readSessionEntryReadOnlyInWorker(target);
          expect(recovered?.resumeAfterRestart).toBeUndefined();
          expect(recovered?.pendingShellCalls).toBeUndefined();
        } else {
          await expect(paused).rejects.toThrow();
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
