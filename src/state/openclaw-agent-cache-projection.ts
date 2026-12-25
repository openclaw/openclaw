export const openVoiceColumns = [
  { name: "open_voice_agent_id", type: "text" },
  { name: "open_voice_session_key", type: "text" },
  { name: "open_voice_origin", type: "text" },
  { name: "open_voice_updated_at", type: "bigint" },
] as const;

export type PostgresOpenVoiceProjection = {
  [Column in (typeof openVoiceColumns)[number] as Column["name"]]:
    | (Column["type"] extends "bigint" ? number : string)
    | null;
};

export const openVoiceColumnDefinitions = openVoiceColumns.map(
  ({ name, type }) => `"${name}" ${type}${type === "text" ? ' COLLATE "C"' : ""}`,
);
export const openVoiceTrigger = "cache_entries_project_open_voice";
export const openVoiceFunction = "openclaw_cache_project_open_voice";
export const openVoiceFunctionBody = `DECLARE
  document json;
BEGIN
  IF NEW.scope = 'talk-client-voice-sessions' AND NEW.value_json IS JSON THEN
    document := NEW.value_json::json;
    IF json_typeof(document -> 'status') = 'string' AND document ->> 'status' = 'open' THEN
      NEW.open_voice_agent_id := CASE WHEN json_typeof(document -> 'agentId') = 'string' THEN document ->> 'agentId' END;
      NEW.open_voice_session_key := CASE WHEN json_typeof(document -> 'sessionKey') = 'string' THEN document ->> 'sessionKey' END;
      NEW.open_voice_origin := CASE WHEN json_typeof(document -> 'origin') = 'string' THEN document ->> 'origin' END;
      NEW.open_voice_updated_at := NEW.updated_at;
      RETURN NEW;
    END IF;
  END IF;
  NEW.open_voice_agent_id := NULL;
  NEW.open_voice_session_key := NULL;
  NEW.open_voice_origin := NULL;
  NEW.open_voice_updated_at := NULL;
  RETURN NEW;
END;`;
export const openVoiceFunctionSql = `CREATE FUNCTION "${openVoiceFunction}"() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $trigger$
${openVoiceFunctionBody}
$trigger$;`;
export const openVoiceTriggerSql = `CREATE TRIGGER "${openVoiceTrigger}" BEFORE INSERT OR UPDATE ON "cache_entries" FOR EACH ROW EXECUTE FUNCTION "${openVoiceFunction}"();`;
export type AgentCacheIndexLayout = {
  indexes: readonly { name: string; keys: string; openOnly: boolean }[];
  openPredicate: string;
};

// The predecessor uses the original translated expressions. The current layout
// uses the stored projection, but both versions describe the same two lookups.
export function agentCacheIndexSql(layout: AgentCacheIndexLayout): string[] {
  return layout.indexes.map(
    ({ name, keys, openOnly }) =>
      `CREATE INDEX "${name}" ON "cache_entries" ${keys}${openOnly ? ` WHERE ${layout.openPredicate}` : ""};`,
  );
}
export const openVoiceIndexLayout = {
  openPredicate: '"open_voice_updated_at" IS NOT NULL',
  indexes: [
    {
      name: "idx_agent_voice_session_open_scope",
      keys: '("open_voice_agent_id", "open_voice_session_key", "open_voice_origin")',
      openOnly: true,
    },
    {
      name: "idx_agent_voice_session_open_updated",
      keys: '("open_voice_updated_at")',
      openOnly: true,
    },
  ],
} satisfies AgentCacheIndexLayout;
export const openVoiceIndexSql = agentCacheIndexSql(openVoiceIndexLayout);

// Rows that qualified for the predecessor's partial indexes are exactly the
// rows the trigger must populate after upgrade or bulk import.
export function backfillOpenVoiceSql(predecessor: AgentCacheIndexLayout) {
  return `UPDATE cache_entries SET open_voice_updated_at = updated_at WHERE ${predecessor.openPredicate};`;
}

export function agentCacheProjectionMigrationSql(predecessor: AgentCacheIndexLayout) {
  return [
    `ALTER TABLE cache_entries ${openVoiceColumnDefinitions.map((column) => `ADD COLUMN ${column}`).join(", ")};`,
    openVoiceFunctionSql,
    openVoiceTriggerSql,
    // Keep the predecessor partial indexes available to find the open rows.
    backfillOpenVoiceSql(predecessor),
    "DROP INDEX idx_agent_cache_updated, idx_agent_voice_session_open_scope, idx_agent_voice_session_open_updated;",
    ...openVoiceIndexSql,
  ].join("\n");
}
export function withLegacyAgentCacheIndexes(
  schema: string,
  predecessor: AgentCacheIndexLayout,
): string {
  return schema
    .replace(openVoiceColumnDefinitions.map((column) => `  ${column},\n`).join(""), "")
    .replace(openVoiceIndexSql.join("\n\n"), agentCacheIndexSql(predecessor).join("\n\n"))
    .replace(`\n\n${openVoiceFunctionSql}`, "")
    .replace(`\n\n${openVoiceTriggerSql}`, "");
}
