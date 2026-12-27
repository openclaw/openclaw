import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { readSessionTranscriptBoundedActiveContextCore } from "./session-accessor.sqlite-active-context.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL bounded active context", () => {
  useMixedAgentPair("postgres", "postgres");

  it("finds a pending background result when the entry list exceeds query memory", () => {
    const scope = { agentId: "main", sessionKey: "agent:main:long", sessionId: "long" };
    const text = (id: string, parentId: string | null) => ({
      type: "message",
      id,
      parentId,
      message: { role: "user", content: id, timestamp: 1 },
    });
    const count = 12_000;
    const messages = Array.from({ length: count }, (_, index) =>
      text(`m${index}`, index === 0 ? null : `m${index - 1}`),
    );
    const context = admit(() =>
      runOpenClawAgentWriteTransaction(
        (writer) => {
          const target = { ...scope, storePath: writer.path };
          writeSessionEntry(writer, scope.sessionKey, { sessionId: scope.sessionId, updatedAt: 1 });
          appendTranscriptEventsInTransaction(writer, target, [
            { type: "session", version: 3, id: scope.sessionId, cwd: "/synthetic" },
            ...messages,
            {
              type: "message",
              id: "pending",
              parentId: `m${count - 1}`,
              message: {
                role: "assistant",
                provider: "openclaw",
                model: "automation-result",
                content: [{ type: "text", text: "Required background result" }],
                excludeFromContext: true,
                openclawModelPlacement: "pending",
                timestamp: 1,
              },
            },
            text("tail", "pending"),
          ]);
          writer.db.exec("ANALYZE");
          writer.db.exec("SET LOCAL jit = off");
          writer.db.exec("SET LOCAL work_mem = '64kB'");
          writer.db.exec("SET LOCAL statement_timeout = '1s'");
          return readSessionTranscriptBoundedActiveContextCore(target, {
            maxEvents: 1,
            maxBytes: 16_384,
            transaction: writer,
          });
        },
        { agentId: "main" },
      ),
    );
    expect(context.events.slice(1)).toMatchObject([{ id: "pending" }, { id: "tail" }]);
  });
});
