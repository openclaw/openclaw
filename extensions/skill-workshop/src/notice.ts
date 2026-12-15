export const SKILL_WORKSHOP_CHANGE_NOTICE_TYPE = "skills-changed";

export type SkillWorkshopNoticeAction = "created" | "updated" | "archived" | "restored";

export type SkillWorkshopChangeNoticeSkill = {
  name: string;
  action: SkillWorkshopNoticeAction;
  summary?: string;
};

export type SkillWorkshopChangeNotice = {
  agentId: string;
  runId: string;
  skills: SkillWorkshopChangeNoticeSkill[];
};
