import { randomUUID } from "node:crypto";
import { replaceSessionEntryInDatabase } from "../../src/config/sessions/session-accessor.sqlite-entry-mutation.js";
import { replaceSqliteTranscriptEventsInTransaction } from "../../src/config/sessions/session-accessor.sqlite-transcript-store.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../src/state/openclaw-agent-db.js";
import { withEnvAsync } from "../../src/test-utils/env.js";
import { requireNativeSqliteDatabase } from "../../src/test-utils/native-sqlite.js";
import { applyTranscriptPlanStatistics } from "../../test/helpers/transcript-plan-stats.ts";

export async function seedTurnStoreReplay(
  env: NodeJS.ProcessEnv,
  sessionKey: string,
  count: number,
  value: string,
) {
  const sessionId = randomUUID();
  const target = { agentId: "main", sessionId, sessionKey, env };
  const timestamp = "2026-01-01T00:00:00.000Z";
  const content = "synthetic context ".repeat(120);
  const entries = Array.from({ length: count }, (_, i) => {
    const link = { id: `event-${i}`, parentId: i ? `event-${i - 1}` : null, timestamp };
    if (i % 4 !== 0) {
      return {
        ...link,
        type: "message",
        message: { role: "user", timestamp: i, content, excludeFromContext: true },
      };
    }
    if (i !== 0 && i + 4 < count) {
      return { ...link, type: "custom", customType: "synthetic.other", data: { content } };
    }
    return {
      ...link,
      type: "custom",
      customType: "openclaw.code-mode-store",
      data: { set: { key: i ? value : "previous" }, delete: [], networkContent: { key: false } },
    };
  });
  await withEnvAsync(env, async () => {
    try {
      runOpenClawAgentWriteTransaction((database) => {
        replaceSessionEntryInDatabase(database, sessionKey, { sessionId, updatedAt: Date.now() });
        replaceSqliteTranscriptEventsInTransaction(
          database,
          target,
          [
            { type: "session", id: sessionId, version: 3, timestamp, cwd: "/synthetic" },
            ...entries,
          ],
          { rebuildProjectionSynchronously: true, scheduleProjectionReconcile: false },
        );
        applyTranscriptPlanStatistics(requireNativeSqliteDatabase(database.db), "team");
      }, target);
    } finally {
      await closeOpenClawAgentDatabasesAsync(env.OPENCLAW_STATE_DIR);
    }
  });
}
