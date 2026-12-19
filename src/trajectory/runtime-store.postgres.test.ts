import { describe, expect, it } from "vitest";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../infra/database-engine/mixed-agent.conformance.test-support.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { loadSqliteTrajectoryRuntimeEventRowsSync } from "./runtime-store.sqlite.js";
import {
  appendSqliteTrajectoryRuntimeEvents,
  createTrajectoryEvent,
  trajectoryEventBytes,
} from "./runtime-store.test-support.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL trajectory runtime store", () => {
  useMixedAgentPair("postgres", "postgres");

  function session(sessionId: string) {
    const storePath = openOpenClawAgentDatabase({ agentId: "main" }).path;
    replaceSessionEntrySync(
      { storePath, agentId: "main", sessionKey: `agent:main:${sessionId}` },
      { sessionId, updatedAt: 1 },
    );
    const events = (count: number, offset: number, payloadSize = 120) =>
      Array.from({ length: count }, (_, index) =>
        createTrajectoryEvent({ sessionId, type: "step", seq: offset + index, payloadSize }),
      );
    const seqs = () =>
      loadSqliteTrajectoryRuntimeEventRowsSync({ sessionId, storePath }).map((row) => row.seq);
    return { scope: { sessionId, storePath }, events, seqs };
  }

  it("keeps earlier events when an append still fits under the runtime cap", () =>
    withEngineStoreAdmission(() => {
      const { scope, events, seqs } = session("under-cap");
      // About 60 KB stored plus 20 KB appended, far below the default 10 MiB cap. Added as
      // text instead of numbers, the two byte counts would read as ~60,000,020,000.
      const batches = [events(3, 0, 20_000), events(2, 3, 10_000), events(2, 5, 10_000)];
      for (const batch of batches) {
        appendSqliteTrajectoryRuntimeEvents(scope, batch);
      }

      expect(seqs()).toEqual([0, 1, 2, 3, 4, 5, 6]);
      expect(trajectoryEventBytes(batches.flat())).toBeLessThan(10 * 1024 * 1024);
    }));

  it("still trims the oldest events once the runtime cap is exceeded", () =>
    withEngineStoreAdmission(() => {
      const { scope, events, seqs } = session("over-cap");
      const first = events(4, 0);
      const second = events(2, 4);
      // Room for the second batch plus exactly two of the first: the two oldest rows go.
      const maxRuntimeBytes = trajectoryEventBytes([...first.slice(2), ...second]);
      appendSqliteTrajectoryRuntimeEvents({ ...scope, maxRuntimeBytes }, first);
      appendSqliteTrajectoryRuntimeEvents({ ...scope, maxRuntimeBytes }, second);

      expect(seqs()).toEqual([2, 3, 4, 5]);
    }));
});
