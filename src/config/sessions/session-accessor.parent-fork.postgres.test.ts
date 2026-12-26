import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import {
  forkSessionEntryFromParentTargetWithPatch,
  prepareSessionForkTranscript,
} from "./session-accessor.sqlite-parent-session.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL model context copies", () => {
  useMixedAgentPair("postgres", "postgres");

  it.each(["indexed", "unindexed"])("copies a saved NUL from %s history", async (kind) => {
    const sessionId = `nul-${kind}`;
    const sessionKey = `agent:main:${sessionId}`;
    const saved = {
      type: "custom",
      id: "saved",
      parentId: "model",
      customType: "openclaw.code-mode-store",
      data: { set: { text: "before\u0000after" }, delete: [], networkContent: {} },
    };
    const message = (id: string, parentId: string) => ({
      type: "message",
      id,
      parentId,
      message: { role: "user", content: id, timestamp: 1 },
    });
    const storePath = admit(() =>
      runOpenClawAgentWriteTransaction(
        (writer) => {
          const target = { agentId: "main", sessionKey, sessionId, storePath: writer.path };
          writeSessionEntry(writer, sessionKey, { sessionId, updatedAt: 1 });
          appendTranscriptEventsInTransaction(writer, target, [
            { type: "session", version: 3, id: sessionId, cwd: "/synthetic" },
            {
              type: "model_change",
              id: "model",
              parentId: null,
              provider: "openai",
              modelId: "synthetic",
            },
            saved,
            message("retired", "saved"),
            message("kept", "retired"),
            {
              type: "compaction",
              id: "cut",
              parentId: "kept",
              firstKeptEntryId: "kept",
              summary: "Earlier",
              tokensBefore: 100,
            },
          ]);
          if (kind === "unindexed") {
            executeSqliteQuerySync(
              writer.db,
              getSessionKysely(writer.db)
                .deleteFrom("transcript_event_identities")
                .where("session_id", "=", sessionId)
                .where("seq", "<=", 3),
            );
          }
          return writer.path;
        },
        { agentId: "main" },
      ),
    );
    const fork = await prepareSessionForkTranscript({
      agentId: "main",
      parentEntry: { sessionId, updatedAt: 1 },
      parentSessionKey: sessionKey,
      sessionKey: `${sessionKey}-child`,
      storePath,
      contextOnly: true,
    });
    assert(fork.status === "prepared");
    const copied = [{ id: "model" }, saved, { id: "kept" }, { id: "cut" }];
    expect(fork.events.slice(1)).toMatchObject(copied);
    const childKey = `${sessionKey}-helper`;
    const helper = await forkSessionEntryFromParentTargetWithPatch({
      agentId: "main",
      contextOnly: true,
      storePath,
      parentTarget: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
      sessionTarget: { canonicalKey: childKey, storeKeys: [childKey] },
      fallbackEntry: { sessionId: "", updatedAt: 1 },
    });
    assert(helper.status === "forked");
    const events = admit(() =>
      runOpenClawAgentWriteTransaction(
        (writer) => loadTranscriptEventsFromDatabase(writer, helper.fork.sessionId),
        { agentId: "main" },
      ),
    );
    expect(events.slice(1)).toMatchObject(copied);
  });
});
