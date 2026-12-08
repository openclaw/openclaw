import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveExistingMemorySource } from "./existing-memory-source.js";
import { isRecallableMemoryText } from "./memory-policy.js";
import { readMemoryTable } from "./memory-stats.js";

export async function readMemoryImportPage(params: {
  config: OpenClawConfig;
  stateDir: string;
  pluginRoot: string;
  agentId: string;
  cursor?: string;
  idFilter?: string;
  signal?: AbortSignal;
}) {
  const source = resolveExistingMemorySource({ ...params, env: process.env });
  if (!source.exists) {
    return { entries: [] };
  }
  const result = await readMemoryTable(source, params.agentId, {
    cursor: params.cursor,
    idFilter: params.idFilter,
    signal: params.signal,
  });
  if (result?.legacy === true) {
    return { lanceDbStatus: "migration-required" as const };
  }
  const page = asOptionalRecord(result?.page);
  if (!page || !Array.isArray(page.entries) || typeof page.hasMore !== "boolean") {
    throw new Error("LanceDB returned an invalid memory page.");
  }
  const entries = [];
  let lastId: string | undefined;
  for (const entry of page.entries) {
    const { id, text, createdAt, category } = asOptionalRecord(entry) ?? {};
    if (
      typeof id !== "string" ||
      typeof text !== "string" ||
      typeof createdAt !== "number" ||
      !Number.isFinite(new Date(createdAt).getTime()) ||
      typeof category !== "string"
    ) {
      throw new Error("A LanceDB memory is missing a valid ID, text, creation date, or category.");
    }
    lastId = id;
    if (isRecallableMemoryText(text)) {
      entries.push({ id, text, createdAt, category });
    }
  }
  return { entries, ...(page.hasMore ? { nextCursor: lastId } : {}) };
}
