import { resolveGatewayAuth } from "openclaw/plugin-sdk/gateway-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

type ResolveAuthLabelResult = {
  label?: "token" | "password" | "trusted-proxy";
  error?: string;
};

type PairingCommandAuthParams = {
  channel: string;
  gatewayClientScopes?: readonly string[] | null;
  senderIsOwner?: boolean;
};

const PAIRING_SCOPE = "operator.pairing";
const ADMIN_SCOPE = "operator.admin";

export function resolveAuthLabel(cfg: OpenClawPluginApi["config"]): ResolveAuthLabelResult {
  const mode = cfg.gateway?.auth?.mode;
  const token =
    normalizeOptionalString(process.env.OPENCLAW_GATEWAY_TOKEN) ??
    normalizeOptionalString(cfg.gateway?.auth?.token);
  const password =
    normalizeOptionalString(process.env.OPENCLAW_GATEWAY_PASSWORD) ??
    normalizeOptionalString(cfg.gateway?.auth?.password);

  if (mode === "token" || mode === "password") {
    return resolveRequiredAuthLabel(mode, { token, password });
  }
  if (mode === undefined && (token || password)) {
    const resolved = resolveGatewayAuth({ authConfig: cfg.gateway?.auth });
    if (resolved.mode === "token" || resolved.mode === "password") {
      return { label: resolved.mode };
    }
  }
  if (token) {
    return { label: "token" };
  }
  if (password) {
    return { label: "password" };
  }
  if (mode === "trusted-proxy") {
    return { label: "trusted-proxy" };
  }
  return { error: "Gateway auth is not configured (no token or password)." };
}

function resolveRequiredAuthLabel(
  mode: "token" | "password",
  values: { token?: string; password?: string },
): ResolveAuthLabelResult {
  return values[mode]
    ? { label: mode }
    : { error: `Gateway auth is set to ${mode}, but no ${mode} is configured.` };
}

function isInternalGatewayPairingCaller(params: PairingCommandAuthParams): boolean {
  return params.channel === "webchat" || Array.isArray(params.gatewayClientScopes);
}

function hasPairingPrivilege(scopes: readonly string[]): boolean {
  return scopes.includes(PAIRING_SCOPE) || scopes.includes(ADMIN_SCOPE);
}

export function resolvePairingCommandAuthState(params: PairingCommandAuthParams) {
  const isInternalGatewayCaller = isInternalGatewayPairingCaller(params);
  if (isInternalGatewayCaller) {
    const callerScopes = Array.isArray(params.gatewayClientScopes)
      ? params.gatewayClientScopes
      : [];
    const canIssueFullAccessSetup = callerScopes.includes(ADMIN_SCOPE);
    return {
      isInternalGatewayCaller,
      isMissingPairingPrivilege: !hasPairingPrivilege(callerScopes),
      isMissingSetupHandoffPrivilege: !canIssueFullAccessSetup,
      canIssueFullAccessSetup,
    };
  }

  if (params.senderIsOwner === true) {
    return {
      isInternalGatewayCaller,
      isMissingPairingPrivilege: false,
      isMissingSetupHandoffPrivilege: false,
      canIssueFullAccessSetup: true,
    };
  }

  return {
    isInternalGatewayCaller,
    isMissingPairingPrivilege: true,
    isMissingSetupHandoffPrivilege: true,
    canIssueFullAccessSetup: false,
  };
}
