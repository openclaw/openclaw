export const AGENT_SCHEMA_FLOOR_PROBE_SQL = `
CREATE TABLE IF NOT EXISTS schema_floor_probe (
  probe_key TEXT NOT NULL PRIMARY KEY,
  note TEXT
) STRICT;
`;

export function withoutAgentSchemaFloorProbe(schema: string): string {
  return schema.replace(AGENT_SCHEMA_FLOOR_PROBE_SQL, "");
}
