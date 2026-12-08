import * as Checks from "../compiled/protocol.generated/schema-presence.js";
import { createProtocolValidator } from "../protocol-validator.js";
import { PresenceActivityParamsSchema } from "./presence-activity.js";
import { PresenceQueryParamsSchema } from "./presence-schemas.js";

export * from "./presence-schemas.js";

export const validatePresenceActivityParams = createProtocolValidator(
  PresenceActivityParamsSchema,
  Checks.isPresenceActivityParams,
);

export const validatePresenceQueryParams = createProtocolValidator(
  PresenceQueryParamsSchema,
  Checks.isPresenceQueryParams,
);
