import { describe, expect, it } from "vitest";
import { loadAgentPortDescriptor } from "../infra/database-engine/agent-port-descriptor.js";
import { loadStatePortDescriptor } from "../infra/database-engine/state-port-descriptor.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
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
    ["agent v52", agentEngineSchema, 52],
    ["state v44", stateEngineSchema, 44],
  ] as const)("%s starts from a schema without continuation names", (_name, schema, version) => {
    const { fromSchema } = step(schema, version);
    expect(fromSchema.postgres).not.toMatch(CONTINUATION_NAMES);
    for (const fragment of fromSchema.postgresFragments ?? []) {
      expect(fragment.sql, fragment.tables.join(",")).not.toMatch(CONTINUATION_NAMES);
    }
  });

  it.each([
    ["agent", 51, loadAgentPortDescriptor],
    ["agent", 50, loadAgentPortDescriptor],
    ["agent", 49, loadAgentPortDescriptor],
    ["agent", 48, loadAgentPortDescriptor],
    ["agent", 28, loadAgentPortDescriptor],
    ["state", 43, loadStatePortDescriptor],
    ["state", 42, loadStatePortDescriptor],
    ["state", 28, loadStatePortDescriptor],
  ] as const)("backs up %s v%i without continuation names", async (_id, version, load) => {
    const { sqlite, preData, postData, tables, expectedCatalog, fragments } = await load(version);
    expect(
      JSON.stringify({ sqlite, preData, postData, tables, expectedCatalog, fragments }),
    ).not.toMatch(CONTINUATION_NAMES);
  });

  it("agent v52 adds every foreign key its generated schema declares", () => {
    const { sql } = step(agentEngineSchema, 52);
    const declared = agentEngineSchema.postgres
      .match(/ALTER TABLE "[^"]+" ADD FOREIGN KEY[^;]*;/gu)
      ?.filter((statement) => CONTINUATION_NAMES.test(statement));
    expect(declared).toHaveLength(5);
    for (const statement of declared ?? []) {
      expect(sql).toContain(statement);
    }
  });

  it("agent v52 leaves the transcript table alone", () => {
    const { sql } = step(agentEngineSchema, 52);
    expect(sql).toContain('CREATE TABLE "transcript_event_owner_lineage"');
    expect(sql).not.toMatch(/(?:ALTER|UPDATE)\s+(?:TABLE\s+)?"?transcript_events"?\s/u);
  });

  it("state v44 skips custody records on a store that never created them", () => {
    const { sql } = step(stateEngineSchema, 44);
    const guard = sql.indexOf("IF to_regclass('continuation_records') IS NOT NULL THEN");
    expect(guard).toBeGreaterThan(-1);
    expect(sql.indexOf("continuation_records", sql.indexOf("$continuation$;"))).toBe(-1);
    expect(sql.slice(0, guard)).not.toContain("continuation_records");
  });
});
