import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { resolveUserPath } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveDefaultDbPath, resolveEnvVars } from "./config.js";
import { isRecallableMemoryText } from "./memory-policy.js";
import { readMemoryTable } from "./memory-stats.js";

function resolveMemoryImportSource(params: {
  config: OpenClawConfig;
  pluginRoot: string;
  stateDir: string;
}) {
  const entry = asOptionalRecord(params.config.plugins?.entries?.["memory-lancedb"]?.config);
  const configured = typeof entry?.dbPath === "string" ? entry.dbPath.trim() : "";
  let dbPath = configured;
  if (!configured) {
    dbPath = resolveDefaultDbPath(params.stateDir);
  } else if (!configured.includes("://")) {
    dbPath = configured.startsWith("~")
      ? resolveUserPath(configured)
      : path.resolve(params.pluginRoot, configured);
  }
  const options = asOptionalRecord(entry?.storageOptions);
  const storageOptions = options
    ? Object.fromEntries(
        Object.entries(options).map(([key, value]) => {
          if (typeof value !== "string") {
            throw new Error(`memory-lancedb storageOptions.${key} must be a string`);
          }
          return [key, resolveEnvVars(value)];
        }),
      )
    : undefined;
  return { dbPath, storageOptions };
}

export async function readMemoryImportPage(params: {
  config: OpenClawConfig;
  stateDir: string;
  pluginRoot: string;
  agentId: string;
  cursor?: string;
  signal?: AbortSignal;
}) {
  const directory = await mkdtemp(
    path.join(resolvePreferredOpenClawTmpDir(), "openclaw-memory-read-"),
  );
  try {
    const result = await readMemoryTable(
      resolveMemoryImportSource(params),
      params.agentId,
      { directory, cursor: params.cursor },
      params.signal,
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
      throw new Error("The saved memories changed during the import. Start the import again.");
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
      if (isRecallableMemoryText(text)) {
        entries.push({ id, text, createdAt, category });
      }
    }
    return { entries, ...(page.hasMore ? { nextCursor: lastId } : {}) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
