import fs from "node:fs";
import path from "node:path";
import {
  listAgentEntries,
  resolveAgentWorkspaceDir,
  resolveEffectiveAgentDir,
} from "../agents/agent-scope-config.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isNotFoundPathError, isPathInside } from "../infra/path-guards.js";
import { resolveUserPath } from "../utils.js";
import type { HealthCheck, HealthFinding } from "./health-checks.js";

const CHECK_ID = "core/doctor/agent-configured-paths";

type ConfiguredPath = {
  /** Config field the value came from, e.g. `agents.entries.<id>.workspace`. */
  label: string;
  /** Agent whose path this is, absent for `agents.defaults.workspace`. */
  agentId?: string;
  /** Path the codebase will actually use for this config value. */
  resolved: string;
};

/**
 * Collects the configured paths worth inspecting, resolved through the same accessors the
 * rest of the codebase uses.
 *
 * Resolving rather than reading the raw string keeps the warning pointed at the directory
 * an agent will really open: the accessors normalize the agent id, expand `~`/home-relative
 * values and strip null bytes exactly as the runtime does. They never substitute a
 * different directory — a configured value comes back as itself, resolved — so the message
 * still names what the operator wrote.
 *
 * Only explicitly configured values are collected. A workspace or agentDir an agent derives
 * from the state dir is created on first run, so warning about it would be noise.
 */
function collectConfiguredPaths(cfg: OpenClawConfig, env: NodeJS.ProcessEnv): ConfiguredPath[] {
  const paths: ConfiguredPath[] = [];
  // `agents.defaults.workspace` has no agent id of its own. Agents either inherit it
  // verbatim or derive `<defaults>/<id>` from it, so the configured value itself is what
  // an operator has to fix, and no accessor adds information beyond `resolveUserPath`.
  const defaultsWorkspace = cfg.agents?.defaults?.workspace?.trim();
  if (defaultsWorkspace) {
    paths.push({
      label: "agents.defaults.workspace",
      resolved: resolveUserPath(defaultsWorkspace, env),
    });
  }
  for (const agent of listAgentEntries(cfg)) {
    const id = agent.id;
    if (agent.workspace?.trim()) {
      paths.push({
        label: `agents.entries.${id}.workspace`,
        agentId: id,
        resolved: resolveAgentWorkspaceDir(cfg, id, env),
      });
    }
    if (agent.agentDir?.trim()) {
      paths.push({
        label: `agents.entries.${id}.agentDir`,
        agentId: id,
        resolved: resolveEffectiveAgentDir(cfg, id, { env }),
      });
    }
  }
  return paths;
}

function findingFor(entry: ConfiguredPath, missing: boolean): HealthFinding {
  const agentPrefix = entry.agentId ? `Agent "${entry.agentId}": ` : "";
  return {
    checkId: CHECK_ID,
    severity: "warning",
    message: missing
      ? `${agentPrefix}${entry.label} points at ${entry.resolved}, which does not exist. A restored backup or moved OPENCLAW_STATE_DIR can leave configured paths dangling.`
      : `${agentPrefix}Doctor could not verify ${entry.label} at ${entry.resolved}.`,
    path: entry.label,
    ...(entry.agentId ? { target: entry.agentId } : {}),
    fixHint: missing
      ? "Re-point the config at the restored location after verifying the copied folders. For a backup, check manifest.json."
      : "Check that the configured folder is accessible to the account running OpenClaw.",
    docsUrl: "https://docs.openclaw.ai/install/backups#restore-a-full-archive",
  };
}

export const agentConfiguredPathsCheck: HealthCheck = {
  id: CHECK_ID,
  kind: "core",
  description: "Configured absolute workspace/agentDir paths resolve to an existing directory.",
  source: "doctor",
  async detect(ctx) {
    const env = ctx.env ?? process.env;
    const stateDir = resolveStateDir(env);
    const findings: HealthFinding[] = [];
    for (const entry of collectConfiguredPaths(ctx.cfg, env)) {
      if (!path.isAbsolute(entry.resolved) || isPathInside(stateDir, entry.resolved)) {
        continue;
      }
      try {
        fs.lstatSync(entry.resolved);
      } catch (error) {
        findings.push(findingFor(entry, isNotFoundPathError(error)));
      }
    }
    return findings;
  },
};
