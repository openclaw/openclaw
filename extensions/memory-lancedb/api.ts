import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { resolveMemoryDbPath, resolveStorageOptions } from "./config.js";
import { isStoredReplyRetry } from "./lancedb-schema.js";
import { isRecallableMemoryText } from "./memory-policy.js";
import { readMemoryTable } from "./memory-stats.js";

export async function readMemoryImportPage(params: {
  config: OpenClawConfig;
  stateDir: string;
  resolvePath: (input: string) => string;
  agentId: string;
  cursor?: string;
  signal?: AbortSignal;
}) {
  const pluginConfig = asOptionalRecord(params.config.plugins?.entries?.["memory-lancedb"]?.config);
  const directory = await mkdtemp(
    path.join(resolvePreferredOpenClawTmpDir(), "openclaw-memory-read-"),
  );
  try {
    const result = await readMemoryTable(
      {
        dbPath: resolveMemoryDbPath(pluginConfig?.dbPath, params.resolvePath, params.stateDir),
        storageOptions: resolveStorageOptions(params.config),
      },
      params.agentId,
      { directory, cursor: params.cursor },
      params.signal,
      params.config,
    );
    if (result?.legacy === true) {
      return { lanceDbStatus: "migration-required" as const };
    }
    const page = asOptionalRecord(result?.page);
    if (!page || typeof page.hasMore !== "boolean" || typeof page.count !== "number") {
      throw new Error("Invalid saved memory page.");
    }
    const metadata: unknown =
      page.count === 0 ? [] : JSON.parse(await readFile(path.join(directory, "page.json"), "utf8"));
    if (!Array.isArray(metadata) || metadata.length !== page.count) {
      throw new Error("Incomplete saved memory page.");
    }
    if (params.cursor !== undefined && !metadata.length) {
      return { lanceDbStatus: "source-changed" as const };
    }
    const entries = [];
    let lastId: string | undefined;
    for (const [index, entry] of metadata.entries()) {
      const { id, createdAt, category } = asOptionalRecord(entry) ?? {};
      if (
        typeof id !== "string" ||
        !id ||
        typeof createdAt !== "number" ||
        typeof category !== "string"
      ) {
        throw new Error("Invalid saved memory.");
      }
      const text = await readFile(path.join(directory, String(index)), "utf8");
      lastId = id;
      if (isRecallableMemoryText(text) && !isStoredReplyRetry(text)) {
        entries.push({ id, text, createdAt, category });
      }
    }
    return { entries, ...(page.hasMore ? { nextCursor: lastId } : {}) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
