import * as Checks from "../compiled/protocol.generated/schema-worker-gateway-tool.js";
import { createProtocolValidator } from "../protocol-validator.js";
import {
  WorkerGatewayToolInvokeParamsSchema,
  WorkerGatewayToolCancelParamsSchema,
  WorkerGatewayToolUpdateFrameSchema,
} from "./worker-gateway-tool-schemas.js";

export * from "./worker-gateway-tool-schemas.js";

export const validateWorkerGatewayToolInvokeParams = createProtocolValidator(
  WorkerGatewayToolInvokeParamsSchema,
  Checks.isWorkerGatewayToolInvokeParams,
);

export const validateWorkerGatewayToolCancelParams = createProtocolValidator(
  WorkerGatewayToolCancelParamsSchema,
  Checks.isWorkerGatewayToolCancelParams,
);

export const validateWorkerGatewayToolUpdateFrame = createProtocolValidator(
  WorkerGatewayToolUpdateFrameSchema,
  Checks.isWorkerGatewayToolUpdateFrame,
);
