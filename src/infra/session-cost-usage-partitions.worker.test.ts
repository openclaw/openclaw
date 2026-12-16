import path from "node:path";
import { expect, it } from "vitest";
import {
  deleteSessionEntryLifecycle,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { usageMessage } from "../gateway/server-methods/usage.test-support.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { refreshCostUsageCacheForAgent as refreshUsage } from "./session-cost-usage-aggregation.js";
import { discoverAllSessions, loadSessionCostSummary } from "./session-cost-usage.js";

const SOURCE_FACTS = `SELECT s.session_id, s.applied_seq, s.agent_id, s.created_actor_type,
    s.created_actor_id, s.private, s.family_key,
    (SELECT max(seq) FROM transcript_events e WHERE e.session_id = s.session_id) AS max_seq
  FROM session_usage_sources s ORDER BY s.session_id`;

it("keeps each usage source's applied seq and session facts, and fills stores written before them", async () => {
  await withOpenClawTestState({ label: "usage-source-facts" }, async (state) => {
    const agentId = "main";
    const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
    const now = Date.now() - 60_000;
    const sessions: Array<[string, Partial<SessionEntry>]> = [
      ["by-agent", { createdActor: { type: "agent", id: "main" }, usageFamilyKey: "family-1" }],
      ["by-human", { createdActor: { type: "human", source: "profile", id: "p1" } }],
      ["draft", { visibility: "draft" }],
    ];
    const write = async (sessionId: string, entry: Partial<SessionEntry>, turns: number) => {
      const scope = {
        agentId,
        sessionKey: `agent:main:dashboard:${sessionId}`,
        sessionId,
        storePath,
      };
      await upsertSessionEntryCore(scope, { sessionId, updatedAt: now, ...entry });
      await persistSessionTranscriptTurn(scope, {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: Array.from({ length: turns }, (_, turn) => ({
          message: usageMessage(10 + turn, now - turn * 1000, 0.01, 2),
          now: now - turn * 1000,
        })),
      });
    };
    const refresh = async () => {
      for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId })) {
        await loadSessionCostSummary({ agentId, sessionId, sessionFile, config: {} });
      }
    };
    for (const [index, [sessionId, entry]] of sessions.entries()) {
      await write(sessionId, entry, index + 1);
    }
    await refresh();
    const { db } = openOpenClawAgentDatabase({ agentId });
    const facts = () => db.prepare(SOURCE_FACTS).all();
    const expected = [
      {
        session_id: "by-agent",
        agent_id: "main",
        created_actor_type: "agent",
        created_actor_id: "main",
        private: 0,
        family_key: "family-1",
      },
      {
        session_id: "by-human",
        agent_id: "main",
        created_actor_type: "human",
        created_actor_id: "p1",
        private: 0,
        family_key: "agent:main:dashboard:by-human",
      },
      {
        session_id: "draft",
        agent_id: "main",
        created_actor_type: null,
        created_actor_id: null,
        private: 1,
        family_key: "agent:main:dashboard:draft",
      },
    ];
    const rows = facts();
    expect(rows).toMatchObject(expected);
    for (const row of rows) {
      expect(row.applied_seq).toBe(row.max_seq);
    }

    await upsertSessionEntryCore(
      { agentId, sessionKey: "agent:main:dashboard:by-agent", storePath },
      { sessionId: "by-agent", updatedAt: now + 1, visibility: "draft" },
    );
    expect(facts()[0]).toMatchObject({ session_id: "by-agent", private: 1 });

    db.exec(
      ["applied_seq", "agent_id", "created_actor_type", "created_actor_id", "private", "family_key"]
        .map((column) => `ALTER TABLE session_usage_sources DROP COLUMN ${column};`)
        .join(" "),
    );
    await deleteSessionEntryLifecycle({
      agentId,
      storePath,
      target: {
        canonicalKey: "agent:main:dashboard:draft",
        storeKeys: ["agent:main:dashboard:draft"],
      },
      archiveTranscript: false,
    });
    await write("later", {}, 1);
    await refresh();
    const filled = facts();
    expect(filled).toMatchObject([
      { ...expected[0], private: 1 },
      expected[1],
      {
        session_id: "draft",
        agent_id: null,
        created_actor_type: null,
        created_actor_id: null,
        private: null,
        family_key: null,
      },
      { session_id: "later", agent_id: "main", private: 0 },
    ]);
    for (const row of filled) {
      expect(row.applied_seq).toBe(row.max_seq);
    }
  });
});
