import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  listAgentIds,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { resolveWorkspaceStateIdentity } from "../agents/workspace-state-identity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

type MemoryWorkspace = {
  workspaceDir: string;
  agentIds: string[];
};

type MemoryWorkspaceOptions = {
  primaryWorkspaceDir?: string | null;
  primaryAgentId?: string | null;
  env?: NodeJS.ProcessEnv;
};

function formatLocalIsoDay(epochMs: number): string {
  const date = new Date(epochMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

let memoryDayFormatter: { timezone: string; formatter: Intl.DateTimeFormat } | undefined;

export function formatMemoryDay(epochMs: number, timezone?: string): string {
  if (!timezone) {
    return formatLocalIsoDay(epochMs);
  }
  try {
    // Cache only explicit timezones so host-local fallback follows timezone changes.
    if (memoryDayFormatter?.timezone !== timezone) {
      memoryDayFormatter = {
        timezone,
        formatter: new Intl.DateTimeFormat("en-CA", {
          timeZone: timezone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }),
      };
    }
    const parts = memoryDayFormatter.formatter.formatToParts(new Date(epochMs));
    const values = new Map(parts.map((part) => [part.type, part.value]));
    const year = values.get("year");
    const month = values.get("month");
    const day = values.get("day");
    return `${year}-${month}-${day}`;
  } catch {
    // Fall back to host-local day for invalid or unsupported timezones.
  }
  return formatLocalIsoDay(epochMs);
}

export function isSameMemoryDay(
  firstEpochMs: number,
  secondEpochMs: number,
  timezone?: string,
): boolean {
  return formatMemoryDay(firstEpochMs, timezone) === formatMemoryDay(secondEpochMs, timezone);
}

export function resolveMemoryWorkspaces(
  cfg: OpenClawConfig,
  options: MemoryWorkspaceOptions = {},
): MemoryWorkspace[] {
  // An explicitly empty roster owns no agent workspaces; listAgentIds already
  // supplies the implicit owner for raw pre-roster configs.
  const agentIds = listAgentIds(cfg);
  const byWorkspace = new Map<string, MemoryWorkspace>();
  const addWorkspace = (workspaceDirRaw: string | undefined, agentIdRaw: string): void => {
    const workspaceDir = workspaceDirRaw?.trim();
    if (!workspaceDir) {
      return;
    }
    const agentId = normalizeOptionalLowercaseString(agentIdRaw) || resolveDefaultAgentId(cfg);
    const key = resolveWorkspaceStateIdentity(workspaceDir).workspacePath;
    const existing = byWorkspace.get(key);
    if (existing) {
      if (!existing.agentIds.includes(agentId)) {
        existing.agentIds.push(agentId);
      }
      return;
    }
    byWorkspace.set(key, { workspaceDir, agentIds: [agentId] });
  };

  for (const agentId of agentIds) {
    addWorkspace(resolveAgentWorkspaceDir(cfg, agentId, options.env), agentId);
  }
  const primaryWorkspaceDir = options.primaryWorkspaceDir?.trim();
  if (primaryWorkspaceDir) {
    addWorkspace(primaryWorkspaceDir, options.primaryAgentId ?? resolveDefaultAgentId(cfg));
  }
  return [...byWorkspace.values()];
}

export function resolveMemoryWorkspace(
  cfg: OpenClawConfig,
  workspaceDir: string,
  options: MemoryWorkspaceOptions = {},
): MemoryWorkspace | undefined {
  const workspacePath = resolveWorkspaceStateIdentity(workspaceDir).workspacePath;
  return resolveMemoryWorkspaces(cfg, options).find(
    (entry) => resolveWorkspaceStateIdentity(entry.workspaceDir).workspacePath === workspacePath,
  );
}
