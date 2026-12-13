export type PluginSkillRoot = {
  dir: string;
  rejectHardlinks: boolean;
};

/** Filesystem facts owned by Gateway plugin discovery. */
export type ResolvedPluginSkillRoot = PluginSkillRoot & {
  pluginId?: string;
  terminal?: true;
  /** Targets selected for SDK publication. Discovery confirms which links exist. */
  linkTargets?: string[];
};

export function comparePluginSkillDirNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
