import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveExistingMemorySource } from "./existing-memory-source.js";
import { readMemoryTable } from "./memory-stats.js";

/** The importer reads the previous provider without activating its capture hooks or creating a table. */
export async function readMemoryImportPage(params: {
  config: OpenClawConfig;
  stateDir: string;
  pluginRoot: string;
  agentId: string;
  cursor?: string;
  signal?: AbortSignal;
}) {
  const source = resolveExistingMemorySource({ ...params, env: process.env });
  if (!source.exists) {
    return { entries: [] };
  }
  const result = await readMemoryTable(source, params.agentId, {
    cursor: params.cursor,
    signal: params.signal,
  });
  return result?.page;
}
