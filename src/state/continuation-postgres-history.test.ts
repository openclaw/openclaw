import { describe, expect, it } from "vitest";
import { loadAgentPortDescriptor } from "../infra/database-engine/agent-port-descriptor.js";
import { loadStatePortDescriptor } from "../infra/database-engine/state-port-descriptor.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";

const CONTINUATION_NAMES =
  /owner_lineage_id|transcript_event_owner_lineage|obligation_state|session_transition_journal|agent_(?:delivery_leases|staged_delivery_inputs|fenced_turns|delivery_adoptions|turn_effect_inventory|pending_blocked_actions|effect_|interrupted_obligation)|session_owner_|delivery_adoption_receipts|continuation_payload_transfers/u;

function step(schema: typeof agentEngineSchema | typeof stateEngineSchema, version: number) {
  const migration = schema.postgresMigrations?.find((entry) => entry.version === version);
  if (!migration) {
    throw new Error(`missing PostgreSQL migration ${version}`);
  }
  return migration;
}

describe("PostgreSQL history before continuation lineage", () => {
  it.each([
    ["agent lineage", agentEngineSchema, AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION],
    ["state lineage", stateEngineSchema, STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION],
  ] as const)("%s starts from a schema without continuation names", (_name, schema, version) => {
    const { fromSchema } = step(schema, version);
    expect(fromSchema.postgres).not.toMatch(CONTINUATION_NAMES);
    for (const fragment of fromSchema.postgresFragments ?? []) {
      expect(fragment.sql, fragment.tables.join(",")).not.toMatch(CONTINUATION_NAMES);
    }
  });

  it.each([
    ["agent", AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION, loadAgentPortDescriptor],
    ["agent", AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION - 1, loadAgentPortDescriptor],
    ["agent", 49, loadAgentPortDescriptor],
    ["agent", 48, loadAgentPortDescriptor],
    ["agent", 28, loadAgentPortDescriptor],
    ["state", STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION - 1, loadStatePortDescriptor],
    ["state", 42, loadStatePortDescriptor],
    ["state", 28, loadStatePortDescriptor],
  ] as const)("backs up %s v%i without continuation names", async (_id, version, load) => {
    const { sqlite, preData, postData, tables, expectedCatalog, fragments } = await load(version);
    expect(
      JSON.stringify({ sqlite, preData, postData, tables, expectedCatalog, fragments }),
    ).not.toMatch(CONTINUATION_NAMES);
  });

  it("agent lineage adds every foreign key its generated schema declares", () => {
    const { sql } = step(agentEngineSchema, AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION);
    const declared = agentEngineSchema.postgres
      .match(/ALTER TABLE "[^"]+" ADD FOREIGN KEY[^;]*;/gu)
      ?.filter((statement) => CONTINUATION_NAMES.test(statement));
    expect(declared).toHaveLength(5);
    for (const statement of declared ?? []) {
      expect(sql).toContain(statement);
    }
  });

  it("agent lineage leaves the transcript table alone", () => {
    const { sql } = step(agentEngineSchema, AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION);
    expect(sql).toContain('CREATE TABLE "transcript_event_owner_lineage"');
    expect(sql).not.toMatch(/(?:ALTER|UPDATE)\s+(?:TABLE\s+)?"?transcript_events"?\s/u);
  });

  it("state lineage skips custody records on a store that never created them", () => {
    const { sql } = step(stateEngineSchema, STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION);
    const guard = sql.indexOf("IF to_regclass('continuation_records') IS NOT NULL THEN");
    expect(guard).toBeGreaterThan(-1);
    expect(sql.indexOf("continuation_records", sql.indexOf("$continuation$;"))).toBe(-1);
    expect(sql.slice(0, guard)).not.toContain("continuation_records");
  });
});
