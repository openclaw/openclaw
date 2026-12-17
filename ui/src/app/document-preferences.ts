import { gatewayCredentialScope } from "../../../packages/gateway-client/src/gateway-origin-scope.ts";
import type { ControlUiBootstrapConfig } from "../../../src/gateway/control-ui-bootstrap-contract.js";

export function documentPreferencesForConnection(options: {
  preferences: ControlUiBootstrapConfig["preferences"];
  gatewayUrl: string;
  resourceBasePath: string;
  token?: string;
  password?: string | null;
  native?: boolean;
}): ControlUiBootstrapConfig["preferences"] {
  const documentGateway = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${options.resourceBasePath}`;
  return !options.native &&
    !options.token?.trim() &&
    !options.password?.trim() &&
    gatewayCredentialScope(options.gatewayUrl) === gatewayCredentialScope(documentGateway)
    ? options.preferences
    : undefined;
}
