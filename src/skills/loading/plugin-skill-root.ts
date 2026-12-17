export type PluginSkillRoot = {
  dir: string;
  rejectHardlinks: boolean;
};

export type ResolvedPluginSkillRoot = PluginSkillRoot & {
  pluginId?: string;
  terminal?: true;
  linkTargets?: string[];
};

export function comparePluginSkillDirNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
