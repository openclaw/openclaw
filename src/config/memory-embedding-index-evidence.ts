import fs from "node:fs/promises";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { statIfExists } from "../infra/path-existence.js";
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

async function listAgentDatabases(
  config: unknown,
  env: NodeJS.ProcessEnv,
): Promise<AgentDatabase[]> {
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
  const ids = await fs.readdir(agentsDir).catch(ignoreMissingPath);
  for (const id of ids ?? []) {
    add(id, path.join(agentsDir, id, "agent"));
  }
  return [...databases].map(([file, agentId]) => ({ agentId, file }));
}

export function usesSqliteAgentStore(config: unknown): boolean {
  const database = asNullableRecord(asNullableRecord(config)?.database);
  const engine = asNullableRecord(asNullableRecord(database?.families)?.agent)?.engine;
  return (engine ?? database?.engine ?? "sqlite") === "sqlite";
}

export async function hasEarlierMemoryEmbeddingIndex(
  config: unknown,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (!usesSqliteAgentStore(config)) {
    return true;
  }
  try {
    const storage = { OPENCLAW_STATE_DIR: resolveStateDir(env) };
    for (const { agentId, file } of await listAgentDatabases(config, env)) {
      if (configuresMemoryProvider(config, agentId) || !(await statIfExists(file))?.size) {
        continue;
      }
      const { withSessionHistoryWorkerDatabase } =
        await import("./sessions/session-transcript-worker-runtime.js");
      const embedded = await withSessionHistoryWorkerDatabase(
        { agentId, path: file, env: storage },
        (owner) => owner.hasMemoryEmbeddingIndex({ env: storage }),
      );
      if (embedded) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}
