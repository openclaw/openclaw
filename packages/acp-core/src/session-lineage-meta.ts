import { asNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

const SUBAGENT_ROLES = ["orchestrator", "leaf"] as const;
const SUBAGENT_CONTROL_SCOPES = ["children", "none"] as const;

export type AcpSessionLineageMeta = {
  sessionKey: string;
  kind?: string;
  channel?: string;
  parentSessionId?: string;
  spawnedBy?: string;
  spawnDepth?: number;
  subagentRole?: (typeof SUBAGENT_ROLES)[number];
  subagentControlScope?: (typeof SUBAGENT_CONTROL_SCOPES)[number];
  spawnedWorkspaceDir?: string;
  spawnedCwd?: string;
};

export type AcpSessionLineageRow = {
  key: string;
  kind?: string;
  channel?: string;
  parentSessionKey?: string;
  spawnedBy?: string;
  spawnDepth?: number;
  subagentRole?: string;
  subagentControlScope?: string;
  spawnedWorkspaceDir?: string;
  spawnedCwd?: string;
};

function readEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  const normalized = normalizeOptionalString(value);
  return allowed.find((candidate) => candidate === normalized);
}

export function toAcpSessionLineageMeta(row: AcpSessionLineageRow): AcpSessionLineageMeta {
  const sessionKey = normalizeOptionalString(row.key) ?? row.key;
  const kind = normalizeOptionalString(row.kind);
  const channel = normalizeOptionalString(row.channel);
  const spawnedBy = normalizeOptionalString(row.spawnedBy);
  const parentSessionId = normalizeOptionalString(row.parentSessionKey) ?? spawnedBy;
  const spawnDepth = asNonNegativeInteger(row.spawnDepth);
  const subagentRole = readEnum(row.subagentRole, SUBAGENT_ROLES);
  const subagentControlScope = readEnum(row.subagentControlScope, SUBAGENT_CONTROL_SCOPES);
  const spawnedWorkspaceDir = normalizeOptionalString(row.spawnedWorkspaceDir);
  const spawnedCwd = normalizeOptionalString(row.spawnedCwd);

  return {
    sessionKey,
    ...(kind ? { kind } : {}),
    ...(channel ? { channel } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(spawnedBy ? { spawnedBy } : {}),
    ...(spawnDepth !== undefined ? { spawnDepth } : {}),
    ...(subagentRole ? { subagentRole } : {}),
    ...(subagentControlScope ? { subagentControlScope } : {}),
    ...(spawnedWorkspaceDir ? { spawnedWorkspaceDir } : {}),
    ...(spawnedCwd ? { spawnedCwd } : {}),
  };
}
