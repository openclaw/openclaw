import { parseLegacyAgentRoster } from "../../../config/legacy.roster.js";
import {
  ensureRecord,
  getRecord,
  type LegacyConfigMigrationSpec,
} from "../../../config/legacy.shared.js";
import { resolveIsConfigReadOnly } from "../../../config/paths.js";
import { formatConfigRecoveryCommand } from "../../../config/recovery-command.js";
import { normalizeAgentId } from "../../../routing/session-key.js";

function resolveMissingLegacySystemAgent(raw: Record<string, unknown>) {
  const agents = getRecord(raw.agents);
  if (!agents) {
    return undefined;
  }
  const defaults = getRecord(agents.defaults);
  const systemAgent = getRecord(defaults?.systemAgent);
  if (
    (agents.defaults !== undefined && !defaults) ||
    (defaults?.systemAgent !== undefined && !systemAgent) ||
    systemAgent?.agentId !== undefined
  ) {
    return undefined;
  }
  const roster =
    agents.entries !== undefined
      ? getRecord(agents.entries)
      : parseLegacyAgentRoster(agents.list)?.entries;
  if (!roster) {
    return undefined;
  }
  const entries = Object.entries(roster).flatMap(([id, value]) => {
    const config = getRecord(value);
    return config && id.trim() ? [{ id: normalizeAgentId(id), config }] : [];
  });
  const marked = entries.filter((entry) => entry.config.default === true);
  if (
    entries.length < 2 ||
    marked.length > 1 ||
    (marked.length === 1 && agents.ownership !== "explicit")
  ) {
    return undefined;
  }
  const selected = marked[0] ?? entries.find((entry) => entry.id === "main");
  if (!selected) {
    return undefined;
  }
  return { agentId: selected.id };
}

export function findLegacySystemAgentOwnerIssue(raw: unknown) {
  const root = getRecord(raw);
  return root && resolveMissingLegacySystemAgent(root)
    ? {
        path: "agents",
        message: resolveIsConfigReadOnly()
          ? "Legacy ambient operations have no system-agent owner; set agents.defaults.systemAgent.agentId from the default agent."
          : `Legacy ambient operations have no system-agent owner; run "${formatConfigRecoveryCommand("openclaw doctor --fix")}" to set agents.defaults.systemAgent.agentId from the default agent.`,
      }
    : undefined;
}

export const LEGACY_CONFIG_MIGRATIONS_RUNTIME_SYSTEM_AGENT: LegacyConfigMigrationSpec[] = [
  {
    id: "crestodian-retired",
    legacyRules: [
      {
        path: ["crestodian"],
        message:
          'crestodian config was retired; system-agent rescue now uses built-in policy. Run "openclaw doctor --fix" to remove it.',
      },
    ],
    apply: (raw, changes) => {
      if (!Object.hasOwn(raw, "crestodian")) {
        return;
      }
      delete raw.crestodian;
      changes.push("Removed retired crestodian config; system-agent rescue uses built-in policy.");
    },
  },
  {
    id: "runtime.legacy-system-agent-owner",
    apply: (raw, changes) => {
      const owner = resolveMissingLegacySystemAgent(raw);
      if (!owner) {
        return;
      }
      const { agentId } = owner;
      const defaults = ensureRecord(ensureRecord(raw, "agents"), "defaults");
      ensureRecord(defaults, "systemAgent").agentId = agentId;
      changes.push(
        `Set agents.defaults.systemAgent.agentId to ${agentId} for legacy ambient operations.`,
      );
    },
  },
];
