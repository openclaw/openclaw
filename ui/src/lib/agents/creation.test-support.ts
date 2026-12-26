import { retainGatewayResponsePayload } from "../../../../packages/gateway-client/src/protocol-request.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";

export function agentCreationRejection(message: string, code = "UNAVAILABLE") {
  const error = new GatewayRequestError({ code, message });
  retainGatewayResponsePayload(error, undefined);
  return error;
}
