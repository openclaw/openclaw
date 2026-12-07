import {
  postgresSearchFoldMapSql,
  postgresSearchFoldStorageSql,
  postgresSearchTextTriggerSql,
  postgresSearchVectorSql,
} from "../infra/database-engine/postgres-search-schema.js";

// PL/pgSQL format() renders the pre-quoted identifiers; literal percent signs and quotes
// are escaped so the trigger body stays byte-identical to the fresh DDL's body.
const template = (sql: string) =>
  sql
    .replaceAll("%", "%%")
    .replaceAll("__TABLE__", "%1$s")
    .replaceAll("__FIELD__", "%2$s")
    .replaceAll("__SYNC__", "%3$s")
    .replaceAll("__INDEX__", "%5$I")
    .replaceAll("__CONFIG__", "%4$L")
    .replaceAll("'", "''");
const trigger = template(
  postgresSearchTextTriggerSql({ table: "__TABLE__", field: "__FIELD__", sync: "__SYNC__" }),
);
const backfill = template(
  `UPDATE __TABLE__ SET openclaw_search = ${postgresSearchVectorSql("__CONFIG__", "__FIELD__", 2)}`,
);

// The predecessor seal validates the transcript and persisted extension definitions first.
function migrateAgentTextIndexes(statements: string, includeTranscript = true): string {
  const transcript = `SELECT jsonb_build_object('table', 'session_transcript_fts', 'fields', jsonb_build_array('text'))
    UNION ALL`;
  return `DO $migration$
DECLARE text_index jsonb; tbl text; fld text; sync text;
  config text := format('%I.%I', current_schema(), 'openclaw_simple_unaccent');
BEGIN
  FOR text_index IN
    ${includeTranscript ? transcript : ""}
    SELECT indexes.value FROM openclaw_schema_meta meta,
      jsonb_each(coalesce((to_jsonb(meta)->>'search_extensions')::jsonb, '{}'::jsonb)) extensions,
      jsonb_each(coalesce(extensions.value->'text', '{}'::jsonb)) indexes
    WHERE meta.store = 'agent'
  LOOP
    IF to_regclass(format('%I', text_index->>'table')) IS NULL THEN CONTINUE; END IF;
    tbl := '"' || replace(text_index->>'table', '"', '""') || '"';
    fld := '"' || replace(text_index->'fields'->>0, '"', '""') || '"';
    sync := '"' || replace((text_index->>'table') || '_search_sync', '"', '""') || '"';
    ${statements}
  END LOOP;
END $migration$;`;
}

export const AGENT_TEXT_SEARCH_POSTGRES_SQL = migrateAgentTextIndexes(
  `EXECUTE format('ALTER TABLE %s ALTER COLUMN openclaw_search DROP EXPRESSION', tbl);
    EXECUTE format('${trigger}', tbl, fld, sync);
    EXECUTE format('${backfill}', tbl, fld, sync, config);`,
);

const foldedStorage = template(
  postgresSearchFoldStorageSql({
    sync: "__SYNC__",
    table: "__TABLE__",
    field: "__FIELD__",
    index: "__INDEX__",
  }),
);
export const AGENT_SEARCH_CASE_POSTGRES_SQL = `${postgresSearchFoldMapSql()}
${postgresSearchFoldStorageSql({
  table: '"session_transcript_fts"',
  field: '"text"',
  sync: '"session_transcript_fts_fold_sync"',
  index: '"session_transcript_fts_fold_gin"',
  transcript: true,
})}
${migrateAgentTextIndexes(`EXECUTE format('${foldedStorage}', tbl, fld, format('%I', (text_index->>'table') || '_fold_sync'), config, (text_index->>'table') || '_fold_gin');`, false)}`;
