import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

export const SkillWorkshopDraftSchema = closedObject({
  id: NonEmptyString,
  skillName: NonEmptyString,
  summary: Type.String(),
  createdAtMs: Type.Number({ minimum: 0 }),
});

export type SkillWorkshopDraft = Static<typeof SkillWorkshopDraftSchema>;
