import { validateSystemAgentSetupDetectParams } from "../../../packages/gateway-protocol/src/index.js";
import {
  detectSetupInference,
  listManualSetupInferenceDetection,
} from "../../system-agent/setup-inference-detect.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const setupDiscoveryHandlers: GatewayRequestHandlers = {
  "openclaw.setup.detect": defineValidatedGatewayHandler(
    "openclaw.setup.detect",
    validateSystemAgentSetupDetectParams,
    async ({ params, respond }) => {
      respond(true, await detectSetupInference(params.agentId), undefined);
    },
  ),
  "openclaw.setup.options": defineValidatedGatewayHandler(
    "openclaw.setup.options",
    validateSystemAgentSetupDetectParams,
    async ({ params, respond }) => {
      respond(true, await listManualSetupInferenceDetection(params.agentId), undefined);
    },
  ),
};
