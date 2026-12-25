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
export const openVoiceIndexes = {
  idx_agent_voice_session_open_scope:
    '("open_voice_agent_id", "open_voice_session_key", "open_voice_origin")',
  idx_agent_voice_session_open_updated: '("open_voice_updated_at")',
};
export const openVoiceIndexSql = Object.entries(openVoiceIndexes).map(
  ([name, keys]) =>
    `CREATE INDEX "${name}" ON "cache_entries" ${keys} WHERE "open_voice_updated_at" IS NOT NULL;`,
);

// The trigger handles the assignments; the WHERE clause avoids touching closed or unrelated rows.
export const backfillOpenVoiceSql = `UPDATE cache_entries SET open_voice_updated_at = updated_at
WHERE scope = 'talk-client-voice-sessions'
  AND CASE WHEN value_json IS JSON THEN
    CASE WHEN json_typeof(value_json::json -> 'status') = 'string' THEN value_json::json ->> 'status' END
  END = 'open';`;

export const agentCacheProjectionMigrationSql = [
  `ALTER TABLE cache_entries ${openVoiceColumnDefinitions.map((column) => `ADD COLUMN ${column}`).join(", ")};`,
  "DROP INDEX idx_agent_cache_updated, idx_agent_voice_session_open_scope, idx_agent_voice_session_open_updated;",
  openVoiceFunctionSql,
  openVoiceTriggerSql,
  backfillOpenVoiceSql,
  ...openVoiceIndexSql,
].join("\n");

export function withLegacyAgentCacheIndexes(schema: string, predecessorIndexes: string): string {
  return schema
    .replace(openVoiceColumnDefinitions.map((column) => `  ${column},\n`).join(""), "")
    .replace(openVoiceIndexSql.join("\n\n"), predecessorIndexes)
    .replace(`\n\n${openVoiceFunctionSql}`, "")
    .replace(`\n\n${openVoiceTriggerSql}`, "");
}
