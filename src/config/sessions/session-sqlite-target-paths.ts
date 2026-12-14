import fs from "node:fs";
import path from "node:path";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { hasErrnoCode } from "../../infra/errno.js";

export const MULTI_STORE_PATH_SENTINEL = "(multiple)";

export function resolveConcreteSessionStorePath(storePath: string | undefined): string | undefined {
  const trimmed = storePath?.trim();
  if (!trimmed || trimmed === MULTI_STORE_PATH_SENTINEL || trimmed.includes("{agentId}")) {
    return undefined;
  }
  return trimmed;
}

export function resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath: string): {
  agentId?: string;
  path: string;
  shared?: boolean;
} {
  const concrete = resolveConcreteSessionStorePath(storePath);
  if (!concrete) {
    throw new Error("Session storage requires a concrete store path");
  }
  const resolved = path.resolve(concrete);
  if (resolved.endsWith(".sqlite")) {
    const agentId = resolveAgentIdFromSqliteDatabasePath(resolved);
    return { path: resolved, ...(agentId ? { agentId } : { shared: true }) };
  }
  const sessionsDir = path.dirname(resolved);
  if (path.basename(resolved) !== "sessions.json") {
    const sqliteBaseName = path.basename(resolved, path.extname(resolved)) || "openclaw-agent";
    return { path: path.join(sessionsDir, `${sqliteBaseName}.sqlite`) };
  }
  if (path.basename(sessionsDir) !== "sessions") {
    return { path: path.join(sessionsDir, "openclaw-agent.sqlite") };
  }
  const agentDir = path.dirname(sessionsDir);
  if (path.basename(path.dirname(agentDir)) !== "agents") {
    return { path: path.join(sessionsDir, "openclaw-agent.sqlite") };
  }
  return {
    agentId: normalizeAgentId(path.basename(agentDir)),
    path: path.join(agentDir, "agent", "openclaw-agent.sqlite"),
  };
}

export function inspectSqliteTargetCandidatePathsForSessionStorePath(
  storePath: string,
  agentId?: string,
): { paths: string[]; scanFailure?: { directory: string; error: unknown } } {
  const unsuffixedTarget = resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath);
  if (unsuffixedTarget.agentId || unsuffixedTarget.shared) {
    return { paths: [unsuffixedTarget.path] };
  }
  const directory = path.dirname(unsuffixedTarget.path);
  const baseName = path.basename(unsuffixedTarget.path, ".sqlite");
  const prefix = agentId ? `${baseName}.${normalizeAgentId(agentId)}` : undefined;
  const candidateNames = new Set([path.basename(unsuffixedTarget.path)]);
  let scanFailure: { directory: string; error: unknown } | undefined;
  try {
    for (const fileName of fs.readdirSync(directory)) {
      const databaseName = fileName.replace(/-(?:wal|shm|journal)$/u, "");
      if (
        databaseName.startsWith(`${baseName}.`) &&
        databaseName.endsWith(".sqlite") &&
        (!prefix || parseSqliteTargetSuffixIndex(databaseName, prefix) !== undefined)
      ) {
        candidateNames.add(databaseName);
      }
    }
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      scanFailure = { directory, error };
    }
  }
  return {
    paths: [...candidateNames].map((fileName) => path.join(directory, fileName)),
    ...(scanFailure ? { scanFailure } : {}),
  };
}

export function listSqliteTargetCandidatePathsForSessionStorePath(
  storePath: string,
  agentId?: string,
): string[] {
  const result = inspectSqliteTargetCandidatePathsForSessionStorePath(storePath, agentId);
  if (result.scanFailure) {
    throw result.scanFailure.error;
  }
  return result.paths;
}

export function parseSqliteTargetSuffixIndex(fileName: string, prefix: string): number | undefined {
  if (fileName === `${prefix}.sqlite`) {
    return 1;
  }
  if (!fileName.startsWith(`${prefix}.`) || !fileName.endsWith(".sqlite")) {
    return undefined;
  }
  const rawValue = fileName.slice(prefix.length + 1, -".sqlite".length);
  if (!/^[1-9]\d*$/.test(rawValue)) {
    return undefined;
  }
  const value = Number(rawValue);
  return Number.isSafeInteger(value) && value >= 2 && String(value) === rawValue
    ? value
    : undefined;
}

function resolveAgentIdFromSqliteDatabasePath(databasePath: string): string | undefined {
  if (path.basename(databasePath) !== "openclaw-agent.sqlite") {
    return undefined;
  }
  const agentDbDir = path.dirname(databasePath);
  if (path.basename(agentDbDir) !== "agent") {
    return undefined;
  }
  const agentDir = path.dirname(agentDbDir);
  if (path.basename(path.dirname(agentDir)) !== "agents") {
    return undefined;
  }
  return normalizeAgentId(path.basename(agentDir));
}
