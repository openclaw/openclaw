import path from "node:path";
import type { WorkspaceSkillSource } from "./workspace-skill-sources.types.js";

export type PluginSkillPublication = ReadonlyMap<string, { directory: boolean; target?: string }>;

export type PluginSkillRoot = {
  dir: string;
  rejectHardlinks: boolean;
  markdown?: true;
};

export type ResolvedPluginSkillRoot = PluginSkillRoot & {
  terminal?: true;
  linkTargets?: string[];
};

export function resolvePluginSkillSourceRoots(
  roots: readonly ResolvedPluginSkillRoot[],
  offset = 0,
): WorkspaceSkillSource[] {
  let order = offset + roots.length;
  let previousContainer: string | undefined;
  return roots.map(({ linkTargets: _linkTargets, ...root }) => {
    const container = root.terminal ? path.dirname(root.dir) : undefined;
    if (container === undefined || container !== previousContainer) {
      order -= 1;
    }
    previousContainer = container;
    return Object.assign(root, { source: "openclaw-extra", tier: "extra" as const, order });
  });
}

export function comparePluginSkillDirNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
