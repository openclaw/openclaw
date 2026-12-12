import { expect, it } from "vitest";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { loadTranscriptEventsSync } from "../config/sessions/session-accessor.js";
import { withForkGateway } from "./gateway-plugin-forked-turn.test-support.js";

it(
  "bounds an opted-in fork before its first provider request without rewriting the parent",
  { timeout: 150_000 },
  async () => {
    await withForkGateway(
      (config) => config,
      async (fixture) => {
        const turn = await fixture.dashboardTurn(
          "agent:main:dashboard:direct:history-budget-proof",
        );
        const manager = await SessionManager.openAsync({
          ...turn.scope,
          sessionId: turn.sessionId,
        });
        const reply = manager
          .getBranch()
          .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
        if (reply?.type !== "message" || reply.message.role !== "assistant") {
          throw new Error("Missing foreground assistant message");
        }
        // Synthetic raw history has no local compaction, as after provider-side compaction.
        for (let index = 0; index < 8; index++) {
          await manager.appendMessageAsync({
            role: "user",
            content: "older-review-evidence ".repeat(12_000),
            timestamp: index + 1,
          });
          await manager.appendMessageAsync({
            ...reply.message,
            content: [{ type: "text", text: "Earlier work completed." }],
          });
        }
        await manager.appendMessageAsync({
          role: "user",
          content: "recent-review-evidence",
          timestamp: 100,
        });
        const { anchor } = await manager.appendMessageWithTranscriptAnchorAsync({
          ...reply.message,
          content: [{ type: "text", text: "reviewed-completed-entry" }],
        });
        expect(anchor).toBeDefined();
        const transcript = () =>
          JSON.stringify(loadTranscriptEventsSync({ ...turn.scope, sessionId: turn.sessionId }));
        const before = transcript();
        await expect(
          fixture.fork({ ...turn, entryId: anchor!.entryId }, { trimHistory: true }),
        ).resolves.toMatchObject({ ok: true, result: { status: "settled" } });
        expect(fixture.proof.settled).toEqual([
          expect.objectContaining({ ok: true, text: "FORK_DONE" }),
        ]);
        const firstRequest = JSON.stringify(fixture.forkRequests[0]);
        expect(firstRequest).toContain("recent-review-evidence");
        expect(firstRequest).toContain("reviewed-completed-entry");
        expect(firstRequest.length / 4).toBeLessThan(128_000);
        expect(firstRequest).toContain("Earlier conversation was omitted");
        expect(transcript()).toBe(before);
      },
    );
  },
);
