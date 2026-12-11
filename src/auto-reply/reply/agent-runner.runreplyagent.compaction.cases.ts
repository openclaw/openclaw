import { describe, expect, it, type Mock } from "vitest";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { ReplyPayload } from "../types.js";
import { registerAccessProgramNoticeCases } from "./agent-runner.runreplyagent.access-notice.cases.js";
import type { FollowupRun } from "./queue.js";

type CompactionFixture = {
  createMinimalRun: (params?: {
    sessionEntry: SessionEntry;
    sessionStore: Record<string, SessionEntry>;
    storePath: string;
    runOverrides: Partial<FollowupRun["run"]>;
  }) => { run: () => Promise<ReplyPayload | ReplyPayload[] | undefined> };
  makeSessionFixture: (overrides: Partial<SessionEntry>) => Promise<{
    sessionEntry: SessionEntry;
    sessionStore: Record<string, SessionEntry>;
    storePath: string;
  }>;
  tempDirs: { make: (prefix: string) => string };
  state: {
    compactEmbeddedAgentSessionMock: Mock;
    runEmbeddedAgentMock: Mock;
  };
};

export function registerReplyCompactionCases({
  createMinimalRun,
  makeSessionFixture,
  state,
}: CompactionFixture): void {
  // Shares this fixture: Access notices ride the same final-payload path as compaction notices.
  registerAccessProgramNoticeCases({ createMinimalRun, makeSessionFixture, state });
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
      expect(payload.text).toContain("Auto-compaction could not recover this turn");
      expect(payload.text).toContain("Switch to a model with a larger context window");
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
      expect(payload.text).toContain("Auto-compaction could not recover this turn");
      expect(payload.text).toContain("Switch to a model with a larger context window");
      expect(payload.text).not.toMatch(/\/(?:compact|new)/);
    });
  });
}
