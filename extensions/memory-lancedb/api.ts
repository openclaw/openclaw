import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { withMemoryTable } from "./existing-memory-table.js";
import {
  hasAgentScopeColumn,
  legacyMemorySchemaError,
  memoryAgentPredicate,
} from "./lancedb-schema.js";
import { isRecallableMemoryText } from "./memory-policy.js";

// Read existing rows after another memory provider takes the slot. Opening the
// normal MemoryDB for a list would create missing tables and take a usage lock.
export async function readMemoryImportPage(params: {
  config: OpenClawConfig;
  stateDir: string;
  pluginRoot: string;
  agentId: string;
  offset: number;
}) {
  return await withMemoryTable({ ...params, env: process.env }, async ({ table }) => {
    if (!table) {
      return { entries: [] };
    }
    if (!hasAgentScopeColumn(await table.schema())) {
      throw legacyMemorySchemaError();
    }
    const pageSize = 10;
    const rows = await table
      .query()
      .where(memoryAgentPredicate(params.agentId))
      .select(["id", "text", "createdAt"])
      .offset(params.offset)
      .limit(pageSize + 1)
      .toArray();
    const entries: { id: string; text: string; createdAt: number }[] = [];
    for (const { id, text, createdAt } of rows.slice(0, pageSize)) {
      if (typeof id !== "string" || typeof text !== "string" || typeof createdAt !== "number") {
        throw new Error("A LanceDB memory is missing its ID, text, or creation date.");
      }
      if (isRecallableMemoryText(text)) {
        entries.push({ id, text, createdAt });
      }
    }
    return { entries, ...(rows.length > pageSize ? { nextOffset: params.offset + pageSize } : {}) };
  });
}
