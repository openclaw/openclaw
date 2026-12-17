import path from "node:path";
import { expect, it, vi } from "vitest";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { resolveSqliteTranscriptScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import {
  costRefreshLane,
  rotateDatabaseWorkers,
} from "../config/sessions/session-transcript-worker-resources.js";
import { CURRENT_SESSION_VERSION } from "../config/sessions/version.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { refreshCostUsageCacheForAgent } from "./session-cost-usage-aggregation.js";
import { createUsageTranscriptEntry } from "./session-cost-usage-fixtures.test-support.js";
import { observeUsageWorkerReads } from "./session-cost-usage-worker-io.test-support.js";
import { loadSessionCostSummariesFromCache } from "./session-cost-usage.js";

it("scans each SQLite history once across aliases and worker restarts", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const probe = await observeUsageWorkerReads(state.stateDir, []);
    await probe.run(async () => {
      const agentId = "main";
      const database = openOpenClawAgentDatabase({ agentId });
      const store = path.join(state.stateDir, "agents", agentId, "sessions", "sessions.json");
      const seed = (sessionId: string, tokens: number) => {
        const scope = resolveSqliteTranscriptScope({
          agentId,
          sessionId,
          sessionKey: `agent:main:${sessionId}`,
          storePath: database.path,
        });
        runOpenClawAgentWriteTransaction(
          (owner) => {
            writeSessionEntry(owner, scope.sessionKey, { sessionId, updatedAt: 1 });
            appendTranscriptEventsInTransaction(
              owner,
              scope,
              [
                { type: "session", version: CURRENT_SESSION_VERSION, id: sessionId },
                { ...createUsageTranscriptEntry(tokens), id: "first", parentId: null },
              ],
              { scheduleProjectionReconcile: false },
            );
          },
          { agentId, path: database.path },
        );
        return {
          file: formatSqliteSessionFileMarker({ agentId, sessionId, storePath: database.path }),
          alias: formatSqliteSessionFileMarker({ agentId, sessionId, storePath: store }),
        };
      };
      const control = seed("control", 1);
      const left = seed("left", 3);
      const right = seed("right", 7);
      const refresh = async (sessionFiles: string[]) => {
        await probe.clear();
        const onMissingTranscripts = vi.fn();
        const result = await refreshCostUsageCacheForAgent({
          agentId,
          sessionFiles,
          onMissingTranscripts,
        });
        expect(result).toBe("refreshed");
        expect(onMissingTranscripts).not.toHaveBeenCalled();
        return (await probe.read()).filter(
          (read) => read.kind === "transcript-stats" && read.bounded,
        ).length;
      };

      const single = await refresh([control.file]);
      expect(single).toBeGreaterThan(0);
      expect(await refresh([left.alias, right.file, left.file])).toBe(2 * single);
      await rotateDatabaseWorkers(costRefreshLane);
      expect(await refresh([control.file, left.alias, right.file])).toBe(0);
      const cached = await loadSessionCostSummariesFromCache({
        agentId,
        sessions: [
          { sessionFile: control.file },
          { sessionFile: left.file },
          { sessionFile: right.file },
        ],
        requestRefresh: false,
      });
      expect(cached.summaries).toMatchObject([
        { totalTokens: 1 },
        { totalTokens: 3 },
        { totalTokens: 7 },
      ]);
    });
  });
}, 30_000);
