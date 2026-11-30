export type PluginSkillRoot = {
  dir: string;
  rejectHardlinks: boolean;
  /** An already selected entry, never a container for another discovery pass. */
  terminal?: true;
};
