// Doctor lint check for dangling configured workspace/agentDir absolute paths.
import { lstatSync } from "node:fs";
import path from "node:path";
import {
  listAgentEntries,
  resolveAgentWorkspaceDir,
  resolveEffectiveAgentDir,
} from "../agents/agent-scope-config.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isPathInside } from "../infra/path-guards.js";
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

// Classify a resolved configured path for this check.
//   "healthy"      -> a real directory exists at the path (no warning)
//   "dangling"     -> the path is absent, is not a symlink, and points OUTSIDE the
//                     current state dir (warn)
//   "out-of-scope" -> a symlink (broken or not), a file, a path inside the current
//                     state dir that does not exist yet, or any case the adjacent
//                     stale-auth-order check already owns (no warning here)
//
// Dangling symlinks beneath agents/<id>/agent are already treated as an unavailable auth
// store by the adjacent check in src/commands/doctor/shared/stale-auth-order.ts:120. That
// check fail-closes auth-store availability; this check warns about configured absolute
// paths that do not resolve to a real directory. Scope this check to non-symlink targets
// so the two never contradict.
//
// The warning rule is deliberately name-agnostic: a configured path warns whether it is a
// default layout name (`workspace`, `workspace-<id>`, `agents/<id>/agent`) or a custom one,
// because what makes a path unusable is that it does not exist, not what it is called.
// A restored backup or a moved OPENCLAW_STATE_DIR leaves every configured absolute path
// pointing at the old root, so default names are just as dangling as custom ones.
//
// The one exemption is a missing path INSIDE the current state dir. `agents add` pins
// `entries.main.workspace = <state>/workspace` into the config before the agent ever runs,
// so on a healthy fresh install that directory does not exist yet and is created on first
// run. Warning there would be noise about a path nothing is wrong with. A genuinely
// dangling path left behind by a restore points at the OLD root, outside the current one,
// so it still warns. The guard uses isPathInside(root, target) — root first; reversed it
// would silently return false and the exemption would stop applying.
function classifyResolvedPath(
  resolved: string,
  stateDir: string,
): "healthy" | "dangling" | "out-of-scope" {
  let stats;
  try {
    stats = lstatSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      // The path is absent. A broken symlink still has an lstat entry, so ENOENT here
      // means there is no symlink at the configured path either. An in-state path is the
      // not-yet-created fresh-install case; only an out-of-state path is genuinely dangling.
      return isPathInside(stateDir, resolved) ? "out-of-scope" : "dangling";
    }
    throw error;
  }
  // A symlink (broken or valid) is owned by stale-auth-order's availability check when it
  // sits beneath agents/<id>/agent; otherwise symlinks are a deliberate user layout. Either
  // way, do not warn here.
  if (stats.isSymbolicLink()) {
    return "out-of-scope";
  }
  // A configured workspace/agentDir that resolves to a file is not usable as a directory,
  // but that is a config-shape problem other checks surface; stay narrow to "missing".
  return stats.isDirectory() ? "healthy" : "out-of-scope";
}

function findingFor(entry: ConfiguredPath): HealthFinding {
  const agentPrefix = entry.agentId ? `Agent "${entry.agentId}": ` : "";
  return {
    checkId: CHECK_ID,
    severity: "warning",
    category: "recommended",
    message: `${agentPrefix}${entry.label} points at ${entry.resolved}, which does not exist. A restored backup or moved OPENCLAW_STATE_DIR can leave configured paths dangling.`,
    path: entry.label,
    ...(entry.agentId ? { target: entry.agentId } : {}),
    fixHint:
      "Re-point the config at the restored location using the paths recorded in the backup manifest, or re-run `openclaw agents add` / edit the config so the workspace/agentDir resolves to an existing directory.",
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
      if (!path.isAbsolute(entry.resolved)) {
        continue;
      }
      // Existence is judged on the resolved value so the warning names the directory the
      // agent will actually try to open.
      if (classifyResolvedPath(entry.resolved, stateDir) === "dangling") {
        findings.push(findingFor(entry));
      }
    }
    return findings;
  },
};
