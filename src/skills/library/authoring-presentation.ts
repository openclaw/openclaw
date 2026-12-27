export type SkillLibraryAuthoringPresentation = {
  defaultTarget: "workspace" | "personal";
  multipleProfiles: boolean;
};

export type SavedSkillPresentation = SkillLibraryAuthoringPresentation & {
  sessionId: string;
  lifecycleRevision: string | null;
};
