import * as Checks from "../compiled/protocol.generated/schema-system-event.js";
import { createProtocolValidator } from "../protocol-validator.js";
import { SystemEventParamsSchema } from "./system-event-schema.js";

export * from "./system-presence-markers.js";

export const validateSystemEventParams = createProtocolValidator(
  SystemEventParamsSchema,
  Checks.isSystemEventParams,
);
