import * as Checks from "../compiled/protocol.generated/schema-web-search.js";
import { createProtocolValidator } from "../protocol-validator.js";
import { WebSearchStatusParamsSchema, WebSearchTestParamsSchema } from "./web-search-schemas.js";

export * from "./web-search-schemas.js";

export const validateWebSearchStatusParams = createProtocolValidator(
  WebSearchStatusParamsSchema,
  Checks.isWebSearchStatusParams,
);

export const validateWebSearchTestParams = createProtocolValidator(
  WebSearchTestParamsSchema,
  Checks.isWebSearchTestParams,
);
