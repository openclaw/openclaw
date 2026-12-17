import type { vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";

type ViLike = Pick<typeof vi, "fn">;

export function createExportCommandSessionMocks(viInstance: ViLike) {
  return {
    resolveDefaultSessionStorePathMock: viInstance.fn(() => "/tmp/target-store/sessions.json"),
    loadSessionStoreMock: viInstance.fn((_storePath?: string): Record<string, SessionEntry> => ({
      "agent:target:session": {
        sessionId: "session-1",
        updatedAt: 1,
      },
    })),
  };
}
