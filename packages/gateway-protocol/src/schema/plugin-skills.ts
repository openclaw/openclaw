import * as Checks from "../compiled/protocol.generated/schema-plugin-skills.js";
import { createProtocolValidator } from "../protocol-validator.js";
import { PluginsSkillsReadParamsSchema } from "./plugin-skills-schemas.js";

export * from "./plugin-skills-schemas.js";

export const validatePluginsSkillsReadParams = createProtocolValidator(
  PluginsSkillsReadParamsSchema,
  Checks.isPluginsSkillsReadParams,
);
