import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readPairingConnectErrorDetails } from "../../packages/gateway-protocol/src/connect-error-details.js";
import { readMissingScopeErrorDetails } from "../../packages/gateway-protocol/src/gateway-error-details.js";
import type { DeviceAuthEntry } from "../shared/device-auth.js";
import type { CallGatewayBaseOptions } from "./call-options.js";
import {
  ADMIN_SCOPE,
  WRITE_SCOPE,
  isOperatorScope,
  type OperatorScope,
} from "./operator-scopes.js";

function isOwnerCronCliMethod(method: string): boolean {
  return method === "cron.run" || method === "cron.update" || method === "cron.remove";
}

export async function resolveDefaultCliScopes(
  opts: CallGatewayBaseOptions,
): Promise<OperatorScope[]> {
  if (isOwnerCronCliMethod(opts.method)) {
    return [WRITE_SCOPE];
  }
  if (opts.method === "agent" && isRecord(opts.params) && opts.params.inputProvenance != null) {
    return [ADMIN_SCOPE];
  }
  const {
    CLI_DEFAULT_OPERATOR_SCOPES,
    isGatewayMethodClassified,
    resolveLeastPrivilegeOperatorScopesForMethod,
  } = await import("./method-scopes.js");
  return isGatewayMethodClassified(opts.method)
    ? resolveLeastPrivilegeOperatorScopesForMethod(opts.method, opts.params)
    : CLI_DEFAULT_OPERATOR_SCOPES;
}

function shouldRetryWithAdminScope(params: {
  opts: CallGatewayBaseOptions;
  scopes: readonly OperatorScope[];
  error: unknown;
}): boolean {
  const { method, params: request } = params.opts;
  const createsWithCwd =
    method === "sessions.create" && isRecord(request) && normalizeOptionalString(request.cwd);
  if (
    (!isOwnerCronCliMethod(method) && !createsWithCwd) ||
    params.scopes.length !== 1 ||
    params.scopes[0] !== WRITE_SCOPE
  ) {
    return false;
  }
  const errorRecord = isRecord(params.error) ? params.error : undefined;
  const missingScope = readMissingScopeErrorDetails(errorRecord?.details);
  return (
    missingScope?.missingScope === ADMIN_SCOPE && missingScope.requiredScopes.includes(ADMIN_SCOPE)
  );
}

async function fitScopesToGrant(
  opts: CallGatewayBaseOptions,
  scopes: OperatorScope[],
  grantedScopes: readonly string[],
): Promise<OperatorScope[]> {
  const { fitOperatorScopesToGrant } = await import("./method-scopes.js");
  return fitOperatorScopesToGrant({
    method: opts.method,
    requestParams: opts.params,
    scopes,
    grantedScopes,
  });
}

export async function fitScopesToStoredDeviceGrant(params: {
  opts: CallGatewayBaseOptions;
  scopes: OperatorScope[] | undefined;
  keepRequest: boolean;
  sharedAuth: boolean;
  loadGrant: () => Promise<DeviceAuthEntry | null>;
}): Promise<OperatorScope[] | undefined> {
  const { opts, scopes } = params;
  if (!scopes || params.keepRequest) {
    return scopes;
  }
  if (params.sharedAuth) {
    return isOwnerCronCliMethod(opts.method) ? [ADMIN_SCOPE] : scopes;
  }
  const grantedScopes = (await params.loadGrant())?.scopes;
  const adminWhenGranted =
    isOwnerCronCliMethod(opts.method) ||
    (opts.method === "device.pair.list" && opts.preferStoredAdminScope === true);
  if (adminWhenGranted && grantedScopes?.includes(ADMIN_SCOPE)) {
    return [ADMIN_SCOPE];
  }
  return grantedScopes?.length ? await fitScopesToGrant(opts, scopes, grantedScopes) : scopes;
}

export async function resolveCliScopeRetry(params: {
  opts: CallGatewayBaseOptions;
  scopes: OperatorScope[];
  error: unknown;
}): Promise<{ opts: CallGatewayBaseOptions; scopes: OperatorScope[] } | undefined> {
  const { opts } = params;
  if (shouldRetryWithAdminScope(params)) {
    return { opts, scopes: [ADMIN_SCOPE] };
  }
  const pairing = readPairingConnectErrorDetails(
    isRecord(params.error) ? params.error.details : undefined,
  );
  if (pairing?.reason !== "scope-upgrade" || !pairing.approvedScopes?.length) {
    return undefined;
  }
  const grantedScopes = pairing.approvedScopes.filter(isOperatorScope);
  const fitted = await fitScopesToGrant(opts, params.scopes, grantedScopes);
  return fitted === params.scopes ? undefined : { opts, scopes: grantedScopes };
}
