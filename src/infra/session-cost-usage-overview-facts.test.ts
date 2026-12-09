import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  admitCanonicalSessionEntry,
  parseCanonicalSqliteSessionEntry,
} from "../config/sessions/session-entry-json.js";
import { resolveSessionCreatorActor } from "../config/sessions/session-entry-provenance.js";
import { AGENT_SCHEMA_COMPATIBILITY } from "../state/openclaw-agent-db-schema-compatibility.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../state/openclaw-agent-schema.js";
import {
  decodeSessionNodeUsageFacts,
  ensureSessionUsageTables,
} from "../state/openclaw-agent-session-usage-schema.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { overviewEntryFactsQuery } from "./session-cost-usage-overview-sql.worker.js";
import { collectSqliteSchemaIssues } from "./sqlite-schema-contract.js";

function agentDatabase() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  db.exec(OPENCLAW_AGENT_SCHEMA_SQL);
  ensureSessionUsageTables(db);
  return db;
}

const external = {
  kind: "external",
  context: { channel: "slack" },
  origin: { provider: "slack", accountId: "team-a" },
};

const entries: Record<string, Record<string, unknown>> = {
  "no-delegated-by": { createdActor: { type: "human", source: "profile", id: "ada" } },
  "human-profile-blank-id": {
    createdActor: {
      type: "agent",
      id: "main",
      delegatedBy: { type: "human", source: "profile", id: "  " },
    },
  },
  "human-profile-padded-id": {
    createdActor: {
      type: "agent",
      id: "main",
      delegatedBy: { type: "human", source: "profile", id: " ada " },
    },
    delivery: external,
  },
  "agent-without-id": {
    createdActor: { type: "human", source: "profile", id: "ada", delegatedBy: { type: "agent" } },
  },
  "channel-human": {
    createdActor: { type: "human", source: "channel", id: "U123" },
    delivery: { ...external, context: {} },
  },
  system: { createdActor: { type: "system", id: "cron" }, model: "gpt-5", modelProvider: "openai" },
  family: { usageFamilySessionIds: ["older-1", "older-2"] },
};

const facts = (entry: ReturnType<typeof admitCanonicalSessionEntry> | null) =>
  entry && {
    sessionId: entry.sessionId,
    updatedAt: entry.updatedAt,
    creator: resolveSessionCreatorActor(entry.createdActor),
    channel: sessionDeliveryChannel(entry),
    accountId: sessionDeliveryOrigin(entry)?.accountId,
    originProvider: sessionDeliveryOrigin(entry)?.provider,
    modelProvider: entry.modelProvider,
    model: entry.model,
    family: entry.usageFamilySessionIds,
  };

it("reads the overview's session facts from the index as the entry parser does", () => {
  const db = agentDatabase();
  const insert = db.prepare(
    "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
  );
  for (const [name, entry] of Object.entries(entries)) {
    insert.run(
      `agent:main:${name}`,
      name,
      JSON.stringify({ sessionId: name, updatedAt: 1000, ...entry }),
      1000,
    );
  }
  // Rows the entry parser refuses read as unreadable from the index too, and still write.
  insert.run("agent:main:not-json", "not-json", "{", 1000);
  insert.run(
    "agent:main:moved",
    "moved",
    JSON.stringify({ sessionId: "other", updatedAt: 1000 }),
    1000,
  );

  const kysely = getNodeSqliteKysely(db);
  const rows = executeSqliteQuerySync(
    db,
    kysely
      .selectFrom(
        sql`(${overviewEntryFactsQuery([...Object.keys(entries), "not-json", "moved"])})`.as("q"),
      )
      .selectAll(),
  ).rows as Array<{ session_key: string; facts: string | null }>;
  const stored = db
    .prepare("SELECT session_key, current_session_id, entry_json, updated_at FROM session_nodes")
    .all() as Array<{
    session_key: string;
    current_session_id: string;
    entry_json: string;
    updated_at: number;
  }>;
  const indexed = new Map(rows.map((row) => [row.session_key, row.facts]));
  for (const row of stored) {
    const value = indexed.get(row.session_key);
    expect(
      facts(value ? admitCanonicalSessionEntry(decodeSessionNodeUsageFacts(value)) : null),
      row.session_key,
    ).toEqual(facts(parseCanonicalSqliteSessionEntry(row)));
  }
  expect(
    facts(
      admitCanonicalSessionEntry(
        decodeSessionNodeUsageFacts(indexed.get("agent:main:human-profile-padded-id")!),
      ),
    ),
  ).toMatchObject({
    creator: { type: "human", source: "profile", id: "ada" },
    channel: "slack",
    accountId: "team-a",
  });
});

it("reads the facts only through the covering index, which older readers accept", () => {
  const db = agentDatabase();
  const kysely = getNodeSqliteKysely(db);
  for (const query of [overviewEntryFactsQuery("history"), overviewEntryFactsQuery(["a", "b"])]) {
    const compiled = kysely
      .selectFrom(sql`(${query})`.as("q"))
      .selectAll()
      .compile();
    const plan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${compiled.sql}`)
        .all(...(compiled.parameters as never[])) as Array<{
        detail: string;
      }>
    ).map((row) => row.detail);
    expect(plan.filter((detail) => detail.includes("session_nodes"))).toEqual([
      "SCAN session_nodes USING COVERING INDEX session_nodes_usage_creator",
    ]);
  }
  // Admission of the current schema (and of the builds before it) accepts the index.
  expect(
    collectSqliteSchemaIssues(db, OPENCLAW_AGENT_SCHEMA_SQL, AGENT_SCHEMA_COMPATIBILITY),
  ).toEqual([]);
});
