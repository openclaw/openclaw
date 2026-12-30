import * as Checks from "../compiled/protocol.generated/schema-skill-library.js";
import { createProtocolValidator } from "../protocol-validator.js";
import {
  SkillsLibraryListParamsSchema,
  SkillsLibraryReadParamsSchema,
  SkillsLibrarySaveParamsSchema,
  SkillsLibraryMutateParamsSchema,
  SkillsLibraryActivateParamsSchema,
  SkillsLibraryImportParamsSchema,
  SkillsLibraryUploadParamsSchema,
} from "./skill-library-schemas.js";

export * from "./skill-library-schemas.js";

export const validateSkillsLibraryListParams = createProtocolValidator(
  SkillsLibraryListParamsSchema,
  Checks.isSkillsLibraryListParams,
);

export const validateSkillsLibraryReadParams = createProtocolValidator(
  SkillsLibraryReadParamsSchema,
  Checks.isSkillsLibraryReadParams,
);

export const validateSkillsLibrarySaveParams = createProtocolValidator(
  SkillsLibrarySaveParamsSchema,
  Checks.isSkillsLibrarySaveParams,
);

export const validateSkillsLibraryMutateParams = createProtocolValidator(
  SkillsLibraryMutateParamsSchema,
  Checks.isSkillsLibraryMutateParams,
);

export const validateSkillsLibraryActivateParams = createProtocolValidator(
  SkillsLibraryActivateParamsSchema,
  Checks.isSkillsLibraryActivateParams,
);

export const validateSkillsLibraryImportParams = createProtocolValidator(
  SkillsLibraryImportParamsSchema,
  Checks.isSkillsLibraryImportParams,
);

export const validateSkillsLibraryUploadParams = createProtocolValidator(
  SkillsLibraryUploadParamsSchema,
  Checks.isSkillsLibraryUploadParams,
);
