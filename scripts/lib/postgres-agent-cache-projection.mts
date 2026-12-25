import assert from "node:assert/strict";
import {
  openVoiceColumnDefinitions,
  openVoiceColumns,
  openVoiceFunction,
  openVoiceFunctionBody,
  openVoiceFunctionSql,
  agentCacheIndexSql,
  type AgentCacheIndexLayout,
  openVoiceIndexLayout,
  openVoiceIndexSql,
  openVoiceTrigger,
  openVoiceTriggerSql,
} from "../../src/state/openclaw-agent-cache-projection.ts";
import { postgresIndexExpressions, type Catalog } from "./postgres-schema-catalog.mts";

export function projectAgentCache(data: Catalog): AgentCacheIndexLayout {
  const tableName = "cache_entries";
  const table = data.tables.find((item) => item.name === tableName);
  const indexes: AgentCacheIndexLayout["indexes"][number][] = [];
  let openPredicate = "";
  if (!table) {
    return { indexes, openPredicate };
  }
  const ddl = data.objects.find((item) => item.kind === "table" && item.name === tableName);
  const primaryKey = '  PRIMARY KEY ("scope", "key")';
  assert.ok(ddl?.sql && ddl.sql.includes(primaryKey));
  ddl.sql = ddl.sql.replace(
    primaryKey,
    openVoiceColumnDefinitions.map((c) => `  ${c},\n`).join("") + primaryKey,
  );
  const source = "PostgreSQL open voice projection; rebuilt from authoritative cache rows";
  for (const [i, col] of openVoiceColumns.entries()) {
    table.columns.push({ ...col, nullable: true, identity: false, default: null });
    data.objects.push({
      kind: "column",
      table: tableName,
      name: col.name,
      source,
      sql: openVoiceColumnDefinitions[i]!,
    });
  }

  const legacy = [];
  const replacements = new Map(
    openVoiceIndexLayout.indexes.map(({ name }, i) => [name, openVoiceIndexSql[i]!]),
  );
  const columnTypes = new Map(table.columns.map(({ name, type }) => [name, type]));
  for (const item of data.objects.filter((o) => o.table === tableName && o.kind === "index")) {
    const replacement = replacements.get(item.name);
    if (!replacement && item.name !== "idx_agent_cache_updated") {
      continue;
    }
    assert.ok(item.sql);
    legacy.push(item.sql);
    const { keys, predicate } = postgresIndexExpressions(
      item.source,
      columnTypes,
      tableName,
      table.columns,
    );
    assert.equal(Boolean(predicate), Boolean(replacement));
    if (predicate) {
      if (openPredicate) {
        assert.equal(predicate, openPredicate, "voice indexes must select identical open rows");
      }
      openPredicate = predicate;
    }
    indexes.push({ name: item.name, keys, openOnly: Boolean(predicate) });
    if (replacement) {
      item.sql = replacement;
    } else {
      table.indexes--;
      item.sql = null;
      item.category = "SQLite-only cache index";
      item.reason =
        "PostgreSQL uses the primary key for scope reads and indexes update time only for open voice records.";
    }
  }
  assert.equal(legacy.length, 3);
  data.objects.push(
    {
      kind: "triggerFunction",
      table: tableName,
      name: openVoiceFunction,
      source: openVoiceFunctionBody,
      sql: openVoiceFunctionSql,
    },
    { kind: "trigger", table: tableName, name: openVoiceTrigger, source, sql: openVoiceTriggerSql },
  );
  const predecessor = { indexes, openPredicate };
  assert.deepEqual(agentCacheIndexSql(predecessor), legacy);
  return predecessor;
}
