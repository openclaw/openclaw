import { AsyncLocalStorage } from "node:async_hooks";
import { GatewayRequestAuthorityExpiredError } from "../infra/operator-authority-error.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readGatewayDeviceSourceAuthority } from "./device-revocation.js";

const sources = resolveGlobalSingleton(
  Symbol.for("openclaw.credentialIssuanceSource"),
  () => new AsyncLocalStorage<(method: string) => Promise<void>>(),
);

/** The original HTTP credential stays private to its request, including nested RPC dispatch. */
export function withGatewayCredentialIssuanceSource<T>(
  validate: (method: string) => Promise<void>,
  run: () => T,
): T {
  return sources.run(validate, run);
}

/** A replacement credential is a new security commit; ordinary started work is unchanged. */
export async function validateGatewayCredentialIssuance(method: string): Promise<void> {
  const httpSource = sources.getStore();
  if (httpSource) {
    return httpSource(method);
  }
  const scope = getPluginRuntimeGatewayRequestScope();
  const sourceCurrent =
    readGatewayDeviceSourceAuthority(scope?.hasCurrentClientAuthority) ??
    scope?.hasCurrentClientAuthority;
  if (sourceCurrent?.() === false || scope?.signal?.aborted || scope?.client?.invalidated) {
    throw new GatewayRequestAuthorityExpiredError();
  }
}
