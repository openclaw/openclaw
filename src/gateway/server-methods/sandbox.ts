import {
  ErrorCodes,
  validateSandboxRecreateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { recreateDockerSandboxes } from "../../agents/sandbox/recreate.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const sandboxHandlers: GatewayRequestHandlers = {
  "sandbox.recreate": async (options) => {
    const { params, respond } = options;
    const { assertCurrent } = readGatewayRequestMutationAuthority(options);
    if (!assertValidParams(params, validateSandboxRecreateParams, "sandbox.recreate", respond)) {
      return;
    }
    const results = await recreateDockerSandboxes(params, assertCurrent);
    if (results === "unsupported") {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "Only Docker sandboxes are supported here. For other backends, stop the Gateway and run openclaw sandbox recreate.",
      );
      return;
    }
    respond(true, { results }, undefined);
  },
};
