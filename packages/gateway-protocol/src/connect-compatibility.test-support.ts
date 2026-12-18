import { Check } from "typebox/schema";
import { createProtocolValidator } from "./protocol-validator.js";
import { ConnectParamsSchema } from "./schema/frames.js";

const { modelCatalog: _modelCatalog, ...previousProperties } = ConnectParamsSchema.properties;

const previousSchema = {
  ...ConnectParamsSchema,
  properties: previousProperties,
};
export const validatePreviousConnectParams = createProtocolValidator(previousSchema, (value) =>
  Check(previousSchema, value),
);
