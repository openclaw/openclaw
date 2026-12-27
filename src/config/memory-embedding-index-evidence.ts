import fs from "node:fs";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveUserPath } from "../infra/home-dir.js";
import { openExistingSqliteReadOnly } from "../infra/sqlite-existing-readonly.js";
import { resolveStateDir } from "./state-dir.js";

type AgentDatabase = { agentId: string; file: string };

function listAgentEntries(config: unknown): Array<{ id: string; entry: Record<string, unknown> }> {
  const agents = asNullableRecord(asNullableRecord(config)?.agents);
  const entries = asNullableRecord(agents?.entries) ?? {};
  const listed = Array.isArray(agents?.list) ? agents.list : [];
  return [
    ...Object.entries(entries).map(([id, entry]) => ({ id, entry: asNullableRecord(entry) ?? {} })),
    ...listed.flatMap((entry) => {
      const record = asNullableRecord(entry);
      return typeof record?.id === "string" ? [{ id: record.id, entry: record }] : [];
    }),
  ];
}

function sameAgent(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function configuresMemoryProvider(config: unknown, agentId: string): boolean {
  const providerOf = (owner: unknown) =>
    asNullableRecord(asNullableRecord(asNullableRecord(owner)?.memory)?.search)?.provider;
  const override = listAgentEntries(config).find(({ id }) => sameAgent(id, agentId))?.entry;
  const provider = providerOf(override) ?? providerOf(config);
  return typeof provider === "string" && provider.trim() !== "";
}

function listAgentDatabases(config: unknown, env: NodeJS.ProcessEnv): AgentDatabase[] {
  const databases = new Map<string, string>();
  const add = (agentId: string, dir: string) => {
    databases.set(path.join(resolveUserPath(dir, env), "openclaw-agent.sqlite"), agentId);
  };
  for (const dir of [env.OPENCLAW_AGENT_DIR, env.PI_CODING_AGENT_DIR]) {
    if (dir?.trim()) {
      add("main", dir);
    }
  }
  for (const { id, entry } of listAgentEntries(config)) {
    if (typeof entry.agentDir === "string" && entry.agentDir.trim()) {
      add(id, entry.agentDir);
    }
  }
  const agentsDir = path.join(resolveStateDir(env), "agents");
  for (const id of fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : []) {
    add(id, path.join(agentsDir, id, "agent"));
  }
  return [...databases]
    .filter(([file]) => fs.existsSync(file))
    .map(([file, agentId]) => ({ agentId, file }));
}

function hasEmbeddingIndex(file: string): boolean {
  try {
    const db = openExistingSqliteReadOnly(file);
    try {
      const row = db
        .prepare("SELECT value FROM memory_index_meta WHERE key = 'memory_index_meta_v1'")
        .get();
      if (row === undefined) {
        return false;
      }
      const meta = typeof row.value === "string" ? asNullableRecord(JSON.parse(row.value)) : null;
      return (
        typeof meta?.provider === "string" &&
        meta.provider !== "none" &&
        typeof meta.model === "string" &&
        meta.model !== "fts-only"
      );
    } finally {
      db.close();
    }
  } catch (error) {
    return !(error instanceof Error && /no such table: memory_index_meta\b/.test(error.message));
  }
}

function usesSqliteAgentStore(config: unknown): boolean {
  const database = asNullableRecord(asNullableRecord(config)?.database);
  const engine = asNullableRecord(asNullableRecord(database?.families)?.agent)?.engine;
  return (engine ?? database?.engine ?? "sqlite") === "sqlite";
}

export function hasEarlierMemoryEmbeddingIndex(config: unknown, env: NodeJS.ProcessEnv): boolean {
  if (!usesSqliteAgentStore(config)) {
    return true;
  }
  try {
    return listAgentDatabases(config, env).some(
      ({ agentId, file }) => !configuresMemoryProvider(config, agentId) && hasEmbeddingIndex(file),
    );
  } catch {
    return true;
  }
}
