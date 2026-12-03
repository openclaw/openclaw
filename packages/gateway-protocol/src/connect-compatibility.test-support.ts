import { Check } from "typebox/schema";
import { createProtocolValidator } from "./protocol-validator.js";
import { ConnectParamsSchema } from "./schema/frames.js";

const { modelCatalog: _modelCatalog, ...previousProperties } = ConnectParamsSchema.properties;
const { process: _clientProcess, ...previousClientProperties } =
  ConnectParamsSchema.properties.client.properties;

const previousSchema = {
  ...ConnectParamsSchema,
  properties: {
    ...previousProperties,
    client: {
      ...ConnectParamsSchema.properties.client,
      properties: previousClientProperties,
    },
  },
};
export const validatePreviousConnectParams = createProtocolValidator(previousSchema, (value) =>
  Check(previousSchema, value),
);
