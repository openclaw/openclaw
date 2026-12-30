import * as Checks from "../compiled/protocol.generated/schema-plugin-credentials.js";
import { createProtocolValidator } from "../protocol-validator.js";
import { PluginsCredentialsInspectParamsSchema } from "./plugin-credentials-schemas.js";

export * from "./plugin-credentials-schemas.js";

export const validatePluginsCredentialsInspectParams = createProtocolValidator(
  PluginsCredentialsInspectParamsSchema,
  Checks.isPluginsCredentialsInspectParams,
);
