import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeOpenClawAgentDatabaseByPath,
  openOpenClawAgentDatabase,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { resolveWorkerVisibleHistoryProjection } from "./session-accessor.sqlite-history-projection.worker.js";
import type { CurrentTranscriptProjection } from "./session-accessor.sqlite-projection-read.js";

function createProjection(
  database: OpenClawAgentDatabase,
  sessionId: string,
): CurrentTranscriptProjection {
  return {
    database,
    generation: "gen-1",
    version: {
      generation: "gen-1",
      rawSeq: 4,
      updatedAt: 1,
    },
    hasUnindexedPrefix: false,
    resolved: {
      agentId: "main",
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
    },
    state: {
      activeEventCount: 4,
      activeMessageCount: 4,
      indexedSeq: 4,
      leafEventId: "evt-4",
      needsRebuild: false,
    },
  };
}

describe("resolveWorkerVisibleHistoryProjection", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function openTempAgentDb(): OpenClawAgentDatabase {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-history-proj-lru-"));
    const database = openOpenClawAgentDatabase({
      agentId: "main",
      env: { ...process.env, OPENCLAW_STATE_DIR: dir },
    });
    cleanups.push(() => {
      closeOpenClawAgentDatabaseByPath(database.path);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return database;
  }

  it("retains more than 16 active sessions without evicting hot projections", () => {
    const database = openTempAgentDb();

    const first = resolveWorkerVisibleHistoryProjection(createProjection(database, "session-0"));
    for (let i = 1; i <= 64; i += 1) {
      resolveWorkerVisibleHistoryProjection(createProjection(database, `session-${i}`));
    }

    const reused = resolveWorkerVisibleHistoryProjection(createProjection(database, "session-0"));
    expect(reused).toBe(first);
  });

  it("refreshes LRU recency on exact cache hits before pruning at capacity", () => {
    const database = openTempAgentDb();

    const hotProjection = createProjection(database, "session-hot");
    const coldProjection = createProjection(database, "session-cold");
    const hotFirst = resolveWorkerVisibleHistoryProjection(hotProjection);
    const coldFirst = resolveWorkerVisibleHistoryProjection(coldProjection);

    for (let i = 0; i < 400; i += 1) {
      resolveWorkerVisibleHistoryProjection(createProjection(database, `sweep-a-${i}`));
    }
    expect(resolveWorkerVisibleHistoryProjection(hotProjection)).toBe(hotFirst);

    for (let i = 0; i < 200; i += 1) {
      resolveWorkerVisibleHistoryProjection(createProjection(database, `sweep-b-${i}`));
    }

    expect(resolveWorkerVisibleHistoryProjection(hotProjection)).toBe(hotFirst);
    expect(resolveWorkerVisibleHistoryProjection(coldProjection)).not.toBe(coldFirst);
  });
});
