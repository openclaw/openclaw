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
  label: string;
  agentId?: string;
  resolved: string;
};

function collectConfiguredPaths(cfg: OpenClawConfig, env: NodeJS.ProcessEnv): ConfiguredPath[] {
  const paths: ConfiguredPath[] = [];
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
