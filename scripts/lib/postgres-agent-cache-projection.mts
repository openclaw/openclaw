import assert from "node:assert/strict";
import {
  openVoiceColumnDefinitions,
  openVoiceColumns,
  openVoiceFunction,
  openVoiceFunctionBody,
  openVoiceFunctionSql,
  openVoiceIndexes,
  openVoiceIndexSql,
  openVoiceTrigger,
  openVoiceTriggerSql,
} from "../../src/state/openclaw-agent-cache-projection.ts";
import type { Catalog } from "./postgres-schema-catalog.mts";

export function projectAgentCache(data: Catalog): string {
  const name = "cache_entries";
  const table = data.tables.find((item) => item.name === name);
  if (!table) {
    return "";
  }
  const ddl = data.objects.find((item) => item.kind === "table" && item.name === name);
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
      table: name,
      name: col.name,
      source,
      sql: openVoiceColumnDefinitions[i]!,
    });
  }

  const legacy = [];
  const replacementIndexes = Object.keys(openVoiceIndexes);
  for (const item of data.objects.filter((o) => o.table === name && o.kind === "index")) {
    const index = replacementIndexes.indexOf(item.name);
    if (index < 0 && item.name !== "idx_agent_cache_updated") {
      continue;
    }
    assert.ok(item.sql);
    legacy.push(item.sql);
    if (index >= 0) {
      item.sql = openVoiceIndexSql[index]!;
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
      table: name,
      name: openVoiceFunction,
      source: openVoiceFunctionBody,
      sql: openVoiceFunctionSql,
    },
    { kind: "trigger", table: name, name: openVoiceTrigger, source, sql: openVoiceTriggerSql },
  );
  return legacy.join("\n\n");
}
