import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { SkillLibraryFileSchema, SKILL_LIBRARY_MAX_FILES } from "./skill-library.js";

export const SKILL_RESOURCE_MAX_SKILLS = 256;

/** Portable, bounded skill resources; paths are relative to a worker-owned resource directory. */
export const SkillResourceDeliverySchema = closedObject({
  version: Type.Literal(1),
  skills: Type.Array(
    closedObject({
      sourcePath: Type.Optional(Type.String({ maxLength: 4096 })),
      modelVisible: Type.Optional(Type.Boolean()),
      name: Type.String({ minLength: 1, maxLength: 128 }),
      displayName: Type.Optional(Type.String({ maxLength: 256 })),
      description: Type.String({ maxLength: 1024 }),
      revision: Type.String({ pattern: "^[a-f0-9]{64}$" }),
      files: Type.Array(SkillLibraryFileSchema, { maxItems: SKILL_LIBRARY_MAX_FILES }),
    }),
    // Aggregate transport holds the default catalog (up to 150) plus up to 64 managed pins.
    // This does not expand the existing total byte or model-context budgets.
    { maxItems: SKILL_RESOURCE_MAX_SKILLS },
  ),
  /**
   * Effective prompt-rendering inputs carried from the source snapshot so worker
   * materialization rebuilds the catalog within the configured (and per-agent overridden)
   * skill prompt budget instead of the built-in default.
   */
  promptLimits: Type.Optional(
    closedObject({
      maxSkillsInPrompt: Type.Optional(Type.Integer({ minimum: 0 })),
      maxSkillsPromptChars: Type.Optional(Type.Integer({ minimum: 0 })),
      remoteNote: Type.Optional(Type.String({ maxLength: 4096 })),
    }),
  ),
});
export type SkillResourceDelivery = Static<typeof SkillResourceDeliverySchema>;
export const SKILL_RESOURCE_PROTOCOL_FEATURE = "skill-resources-v1";
