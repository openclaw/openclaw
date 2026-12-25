import path from "node:path";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope-config.js";
import { isDefaultStateDir, resolveStateDir } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isPathInside } from "../../infra/path-guards.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { CONFIG_DIR, resolveUserPath } from "../../utils.js";
import { resolveBundledSkillsDir } from "./bundled-dir.js";
import {
  capturePluginAgentSkillsDirs,
  resolvePluginAgentSkillsDirs,
  resolvePluginSkillRoots,
  resolvePluginSkillRootsFromMetadata,
} from "./plugin-skills.js";
import {
  resolveAgentSkillsRoot,
  resolvePluginSkillsDir,
  resolveSkillsUserHomeDir,
} from "./skill-paths.js";
import {
  resolveWorkspaceSkillDirectories,
  type ExecutionSkillWorkspace,
} from "./workspace-skill-roots.js";
import type {
  WorkspaceSkillSourcePlan,
  WorkspaceSkillSource,
} from "./workspace-skill-sources.types.js";

export type {
  WorkspaceSkillSources,
  WorkspaceSkillSourceRequest,
  WorkspaceSkillSourcePlan,
} from "./workspace-skill-sources.types.js";

export function splitSkillSourcePlan(
  plan: WorkspaceSkillSourcePlan,
  execution: ExecutionSkillWorkspace = {},
) {
  const isWorkspaceOwned = (root: WorkspaceSkillSource) =>
    root.tier === "workspace" ||
    ((root.tier === "managed" || root.tier === "extra") &&
      !plan.pluginSkillRoots.some((plugin) => plugin.dir === root.dir) &&
      isPathInside(plan.workspaceDir, root.dir));
  const roots = plan.roots.map((root, index) => ({ ...root, order: root.order ?? index }));
  const gatewayRoots = roots.filter((root) => !isWorkspaceOwned(root));
  const workspaceRoots = roots.filter(isWorkspaceOwned);
  return {
    gatewayExecutionWorkspaceDir:
      execution.executionWorkspaceFileHost === "gateway"
        ? execution.executionWorkspaceDir
        : undefined,
    workspaceExecutionWorkspaceDir:
      execution.executionWorkspaceFileHost === "gateway"
        ? undefined
        : execution.executionWorkspaceDir,
    gatewayPlan: { ...plan, roots: gatewayRoots },
    workspacePlan: {
      ...plan,
      roots: workspaceRoots,
      pluginSkillRoots: [],
      pluginSkillsDir: undefined,
      bundledSkillsDir: undefined,
      stateDir: undefined,
      userHomeDir: undefined,
      managedSkillsDir:
        workspaceRoots.find((root) => root.tier === "managed")?.dir ??
        path.join(plan.workspaceDir, "skills"),
    },
  };
}

export function resolveCustodianSkillAgentId(
  config?: OpenClawConfig,
  agentId?: string,
  workspaceOnly = false,
) {
  const owner = config ? tryResolveAmbientOwnerAgentId(config) : undefined;
  return !workspaceOnly && agentId && owner && normalizeAgentId(agentId) === owner
    ? owner
    : undefined;
}

export type WorkspaceSkillSourcePlanOptions = {
  config?: OpenClawConfig;
  agentId?: string;
  workspaceOnly?: boolean;
  managedSkillsDir?: string;
  bundledSkillsDir?: string;
  pluginSkillsDir?: string;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  pluginSkillRoots?: ReturnType<typeof resolvePluginSkillRoots>;
  agentSkillsDirs?: ReturnType<typeof resolvePluginAgentSkillsDirs>;
};

export function resolveWorkspaceSkillSourcePlan(
  workspaceDir: string,
  opts?: WorkspaceSkillSourcePlanOptions,
): WorkspaceSkillSourcePlan {
  const workspaceOnly = opts?.workspaceOnly === true;
  const userHomeDir = resolveSkillsUserHomeDir();
  const pluginSkillsDir = opts?.pluginSkillsDir ?? resolvePluginSkillsDir();
  const managedSkillsDir = opts?.managedSkillsDir ?? path.join(CONFIG_DIR, "skills");
  const bundledSkillsDir = workspaceOnly
    ? undefined
    : (opts?.bundledSkillsDir ?? resolveBundledSkillsDir());
  const pluginParams = { workspaceDir, config: opts?.config, pluginSkillsDir };
  const pluginSkillRoots = workspaceOnly
    ? []
    : (opts?.pluginSkillRoots ??
      (opts?.pluginMetadataSnapshot
        ? resolvePluginSkillRootsFromMetadata({
            ...pluginParams,
            metadataSnapshot: opts.pluginMetadataSnapshot,
          })
        : resolvePluginSkillRoots(pluginParams)));
  const agentSkillsDirs =
    workspaceOnly || !opts?.config || !opts.agentId
      ? []
      : (opts.agentSkillsDirs ??
        (opts.pluginMetadataSnapshot
          ? capturePluginAgentSkillsDirs({
              config: opts.config,
              metadataSnapshot: opts.pluginMetadataSnapshot,
            })
          : resolvePluginAgentSkillsDirs(pluginParams)));
  const roots: WorkspaceSkillSource[] = [];
  if (!workspaceOnly) {
    roots.push(
      ...normalizeTrimmedStringList(opts?.config?.skills?.load?.extraDirs ?? []).map((dir) => ({
        dir: resolveUserPath(dir),
        source: "openclaw-extra",
        tier: "extra" as const,
      })),
    );
    let order = roots.length + pluginSkillRoots.length;
    let previousContainer: string | undefined;
    for (const { linkTargets: _linkTargets, ...root } of pluginSkillRoots) {
      const container = root.terminal ? path.dirname(root.dir) : undefined;
      if (container === undefined || container !== previousContainer) {
        order -= 1;
      }
      previousContainer = container;
      roots.push({ ...root, source: "openclaw-extra", tier: "extra", order });
    }
    if (bundledSkillsDir) {
      roots.push({ dir: bundledSkillsDir, source: "openclaw-bundled", tier: "bundled" });
      if (resolveCustodianSkillAgentId(opts?.config, opts?.agentId)) {
        roots.push({
          dir: path.join(path.dirname(bundledSkillsDir), "custodian-skills"),
          source: "openclaw-custodian",
          tier: "bundled",
        });
      }
    }
    if (opts?.config && opts.agentId) {
      const agentParams = { config: opts.config, agentId: opts.agentId };
      for (const { dirName, pluginId, otherOwnerDirNames } of agentSkillsDirs) {
        roots.push({
          dir: resolveAgentSkillsRoot({ ...agentParams, dirName }),
          source: "openclaw-workshop",
          tier: "workshop",
          pluginId,
          ...(otherOwnerDirNames?.length
            ? {
                otherOwnerDirs: otherOwnerDirNames.map((name) =>
                  resolveAgentSkillsRoot({ ...agentParams, dirName: name }),
                ),
              }
            : {}),
        });
      }
    }
    roots.push({ dir: managedSkillsDir, source: "openclaw-managed", tier: "managed" });
    if (isDefaultStateDir()) {
      roots.push({
        dir: path.resolve(userHomeDir ?? ".", ".agents", "skills"),
        source: "agents-skills-personal",
        tier: "personal",
      });
    }
  }
  roots.push(
    ...resolveWorkspaceSkillDirectories(workspaceDir, workspaceOnly).map(({ dir, source }) => ({
      dir,
      source,
      tier: "workspace" as const,
    })),
  );
  const worktreeRoot = opts?.config?.worktreeRoot ?? path.join(resolveStateDir(), "worktrees");
  for (const root of roots) {
    root.worktree = isPathInside(worktreeRoot, root.dir);
  }
  return {
    roots,
    allowSymlinkTargets: normalizeTrimmedStringList(
      opts?.config?.skills?.load?.allowSymlinkTargets ?? [],
    ).map((dir) => resolveUserPath(dir)),
    pluginSkillsDir,
    pluginSkillRoots,
    managedSkillsDir,
    bundledSkillsDir,
    stateDir: CONFIG_DIR,
    userHomeDir,
    workspaceDir,
  };
}
