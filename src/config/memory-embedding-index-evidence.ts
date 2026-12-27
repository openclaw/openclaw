import fs from "node:fs";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveUserPath } from "../infra/home-dir.js";
import { openExistingSqliteReadOnly } from "../infra/sqlite-existing-readonly.js";
import { resolveStateDir } from "./state-dir.js";

function listAgentDatabasePaths(config: unknown, env: NodeJS.ProcessEnv): string[] {
  const paths = new Set<string>();
  const addDir = (dir: unknown) => {
    if (typeof dir === "string" && dir.trim()) {
      paths.add(path.join(resolveUserPath(dir, env), "openclaw-agent.sqlite"));
    }
  };
  addDir(env.OPENCLAW_AGENT_DIR);
  addDir(env.PI_CODING_AGENT_DIR);
  const agents = asNullableRecord(asNullableRecord(config)?.agents)?.list;
  for (const agent of Array.isArray(agents) ? agents : []) {
    addDir(asNullableRecord(agent)?.agentDir);
  }
  const agentsDir = path.join(resolveStateDir(env), "agents");
  for (const id of fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : []) {
    paths.add(path.join(agentsDir, id, "agent", "openclaw-agent.sqlite"));
  }
  return [...paths].filter((file) => fs.existsSync(file));
}

function hasEmbeddingIndex(file: string): boolean {
  const db = openExistingSqliteReadOnly(file);
  try {
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_index_meta'")
      .get();
    const row = table
      ? db.prepare("SELECT value FROM memory_index_meta WHERE key = 'memory_index_meta_v1'").get()
      : undefined;
    const meta = typeof row?.value === "string" ? asNullableRecord(JSON.parse(row.value)) : null;
    return (
      typeof meta?.provider === "string" &&
      meta.provider !== "none" &&
      typeof meta.model === "string" &&
      meta.model !== "fts-only"
    );
  } finally {
    db.close();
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
    return listAgentDatabasePaths(config, env).some((file) => {
      try {
        return hasEmbeddingIndex(file);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}
