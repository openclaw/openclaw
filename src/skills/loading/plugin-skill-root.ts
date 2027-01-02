export type PluginSkillRoot = {
  dir: string;
  rejectHardlinks: boolean;
  markdownFiles?: boolean;
};

export type ResolvedPluginSkillRoot = PluginSkillRoot & {
  terminal?: true;
  linkTargets?: string[];
};

export function comparePluginSkillDirNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
