import { Check } from "typebox/schema";
import { createProtocolValidator } from "./protocol-validator.js";
import { ConnectParamsSchema } from "./schema/frames.js";

// The preceding protocol-4 connect contract has every retained field and rejects
// the newly negotiated catalog target and client process record through its
// closed-object validator.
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
