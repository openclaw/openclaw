import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { getOpenClawStateFeatureSchemaSql } from "../state/openclaw-state-feature-schema.js";
import { listOpenSessionInboxRowsInDatabase } from "./session-inbox.kernel.js";

it("lists only open inbox rows for the target in FIFO order", () => {
  using db = new DatabaseSync(":memory:");
  expect(listOpenSessionInboxRowsInDatabase(db, "agent:main:main")).toEqual([]);

  db.exec(getOpenClawStateFeatureSchemaSql("session_inbox"));
  db.exec(`
    INSERT INTO session_inbox
      (target_agent_id, target_session_key, kind, idempotency_key,
       payload_json, state, created_at, updated_at)
    VALUES
      ('main', 'agent:main:main', 'subagent_completion', 'b', '{"text":"b"}', 'pending', 2, 2),
      ('main', 'agent:main:other', 'subagent_completion', 'c', '{"text":"c"}', 'pending', 2, 2),
      ('main', 'agent:main:main', 'subagent_completion', 'd', '{"text":"d"}', 'delivered', 1, 1),
      ('main', 'agent:main:main', 'subagent_completion', 'a', '{"text":"a"}', 'appended', 1, 1);
  `);

  expect(
    listOpenSessionInboxRowsInDatabase(db, "agent:main:main").map(
      ({ idempotencyKey, state, payload }) => [idempotencyKey, state, payload],
    ),
  ).toEqual([
    ["b", "pending", { text: "b" }],
    ["a", "appended", { text: "a" }],
  ]);
});
