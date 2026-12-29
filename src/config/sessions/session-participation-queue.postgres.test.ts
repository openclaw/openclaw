import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { appendSessionResetBoundary } from "./session-accessor.sqlite-reset-boundary.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL reset with waiting results", () => {
  useMixedAgentPair("postgres", "postgres");

  it("closes only this chat's waiting results, in the reset's own commit", () => {
    const options = { agentId: "main", env: process.env };
    const { path } = admit(() => openOpenClawAgentDatabase(options));
    const chats = ["reset", "other"].map((name) => ({
      sessionKey: `agent:main:${name}`,
      sessionId: `${name}-session`,
    }));
    const rows = () =>
      admit(() => {
        const { db } = openOpenClawAgentDatabase(options);
        return Object.fromEntries(
          executeSqliteQuerySync(
            db,
            getSessionKysely(db)
              .selectFrom("session_pending_inputs")
              .select(["input_id", "state", "end_cause"]),
          ).rows.map((row) => [row.input_id, [row.state, row.end_cause]]),
        );
      });
    admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        for (const { sessionKey, sessionId } of chats) {
          writeSessionEntry(writer, sessionKey, { sessionId, updatedAt: 1 });
          for (const kind of ["exec", undefined]) {
            const id = `${sessionId}:${kind ?? "message"}`;
            executeSqliteQuerySync(
              writer.db,
              getSessionKysely(writer.db)
                .insertInto("session_pending_inputs")
                .values({
                  input_id: id,
                  session_key: sessionKey,
                  session_id: sessionId,
                  idempotency_key: id,
                  run_id: id,
                  request_hash: id,
                  message_json: JSON.stringify({ role: "user", content: id, kind }),
                  lifecycle_generation: "generation",
                  state: "queued",
                  accepted_at: 1,
                }),
            );
          }
        }
      }, options),
    );
    const reset = (rollback: boolean) =>
      admit(() =>
        runOpenClawAgentWriteTransaction((writer) => {
          const [chat] = chats;
          appendSessionResetBoundary(
            writer,
            { ...options, ...chat!, path },
            { sessionId: chat!.sessionId, updatedAt: 1 },
            { context: "clear", reason: "new", cwd: "/tmp" },
          );
          if (rollback) {
            throw new Error("reset refused");
          }
        }, options),
      );
    const waiting = rows();
    expect(Object.values(waiting)).toEqual(Array.from({ length: 4 }, () => ["queued", null]));

    expect(() => reset(true)).toThrow("reset refused");
    expect(rows()).toEqual(waiting);

    reset(false);
    expect(rows()).toEqual({ ...waiting, "reset-session:exec": ["cancelled", "reset"] });
  });
});
