import { describe, expect, it, type Mock } from "vitest";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { ReplyPayload } from "../types.js";
import type { FollowupRun } from "./queue.js";

type CompactionFixture = {
  createMinimalRun: (params?: {
    sessionEntry: SessionEntry;
    sessionStore: Record<string, SessionEntry>;
    storePath: string;
    runOverrides: Partial<FollowupRun["run"]>;
  }) => { run: () => Promise<ReplyPayload | ReplyPayload[] | undefined> };
  tempDirs: { make: (prefix: string) => string };
  state: {
    compactEmbeddedAgentSessionMock: Mock;
    runEmbeddedAgentMock: Mock;
  };
};

export function registerReplyCompactionCases({ createMinimalRun, state }: CompactionFixture): void {
  registerAgentSessionLoopTestLifecycle();
  describe("runReplyAgent compaction ownership", () => {
    it("surfaces overflow fallback when embedded run returns empty payloads", async () => {
      state.runEmbeddedAgentMock.mockImplementationOnce(async () => ({
        payloads: [],
        meta: {
          durationMs: 1,
          error: {
            kind: "context_overflow",
            message: 'Context overflow: Summarization failed: 400 {"message":"prompt is too long"}',
          },
        },
      }));

      const { run } = createMinimalRun();
      const res = await run();
      const payload = Array.isArray(res) ? res[0] : res;
      if (!payload) {
        throw new Error("expected payload");
      }
      expect(payload.text).toContain("OpenClaw couldn’t shorten this chat enough to continue");
      expect(payload.text).toContain("Switch to a model that can handle more chat history");
      expect(payload.text).not.toMatch(/\/(?:compact|new)/);
    });

    it("surfaces overflow fallback when embedded payload text is whitespace-only", async () => {
      state.runEmbeddedAgentMock.mockImplementationOnce(async () => ({
        payloads: [{ text: "   \n\t  ", isError: true }],
        meta: {
          durationMs: 1,
          error: {
            kind: "context_overflow",
            message: 'Context overflow: Summarization failed: 400 {"message":"prompt is too long"}',
          },
        },
      }));

      const { run } = createMinimalRun();
      const res = await run();
      const payload = Array.isArray(res) ? res[0] : res;
      if (!payload) {
        throw new Error("expected payload");
      }
      expect(payload.text).toContain("OpenClaw couldn’t shorten this chat enough to continue");
      expect(payload.text).toContain("Switch to a model that can handle more chat history");
      expect(payload.text).not.toMatch(/\/(?:compact|new)/);
    });
  });
}
