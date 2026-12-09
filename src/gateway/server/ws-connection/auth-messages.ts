// WebSocket auth messages format client-specific handshake failures without exposing secret material.
import { isNativeAppUiClient } from "../../../../packages/gateway-protocol/src/client-info.js";
import {
  ConnectErrorDetailCodes,
  resolveAuthConnectErrorDetailCode,
} from "../../../../packages/gateway-protocol/src/connect-error-details.js";
import {
  isGatewayCliClient,
  isOperatorUiClient,
  isWebchatClient,
} from "../../../utils/message-channel.js";
import type { ResolvedGatewayAuth } from "../../auth.js";
import { PROXY_ATTRIBUTION_REQUIRED_REASON } from "../../ingress-attribution.js";

export type AuthProvidedKind = "token" | "bootstrap-token" | "device-token" | "password" | "none";

const SETUP_CODE_REJECTED_MESSAGE =
  "unauthorized: setup code invalid, expired, revoked, or already used (create a new code; review `openclaw devices list`)";

/** Device-less peers get a check name; only the operator log names a configured header. */
export function trustedProxyRejectionReasons(
  reason: string | undefined,
  requiredHeaders?: readonly string[],
) {
  if (
    resolveAuthConnectErrorDetailCode(reason) ===
    ConnectErrorDetailCodes.AUTH_IDENTITY_HEADER_REQUIRED
  ) {
    const client = "trusted_proxy_missing_header";
    const header = requiredHeaders?.find(
      (name) => `${client}_${name}` === reason && /^[!#$%&'*+.^_`|~\w-]+$/u.test(name),
    );
    return { client, log: header ? `${client}_${header}` : client };
  }
  switch (reason) {
    case "trusted_proxy_config_missing":
    case "trusted_proxy_no_proxies_configured":
    case "trusted_proxy_no_request":
    case "trusted_proxy_untrusted_source":
    case "trusted_proxy_loopback_source":
    case "trusted_proxy_local_interface_check_failed":
    case "trusted_proxy_local_interface_source":
    case "trusted_proxy_user_missing":
    case "trusted_proxy_user_not_allowed":
    case "trusted_proxy_origin_not_allowed":
      return { client: reason, log: reason };
    default:
      return undefined;
  }
}

/** Formats a client-specific auth failure message without exposing secret values. */
export function formatGatewayAuthFailureMessage(params: {
  authMode: ResolvedGatewayAuth["mode"];
  authProvided: AuthProvidedKind;
  reason?: string;
  client?: { id?: string | null; mode?: string | null };
  isLocalClient?: boolean;
}): string {
  const { authMode, authProvided, reason, client, isLocalClient } = params;
  const isCli = isGatewayCliClient(client);
  const isControlUi = isOperatorUiClient(client) || isNativeAppUiClient(client);
  const isWebchat = isWebchatClient(client);
  if (reason?.startsWith("trusted_proxy_missing_header_")) {
    if (client?.mode === "node") {
      return "unauthorized: trusted-proxy node needs a device token; pair/provision it or use SSH with gateway password";
    }
    if (isControlUi) {
      return "unauthorized: trusted proxy header missing; check Cloudflare Access or verified Tailscale Serve UI auth";
    }
  }
  const uiHint = "open the OpenClaw URL and paste the token in OpenClaw settings";
  const missingUiTokenHint =
    "paste in OpenClaw settings or openclaw doctor --generate-gateway-token; restart";
  // Local CLI clients share this gateway's config and have no gateway.remote
  // block; pointing them at gateway.remote.* would be a dead end.
  const tokenHint = isCli
    ? isLocalClient
      ? "use this gateway's gateway.auth.token or pair the device"
      : "set gateway.remote.token to match gateway.auth.token"
    : isControlUi || isWebchat
      ? uiHint
      : "provide gateway auth token";
  const passwordHint = isCli
    ? isLocalClient
      ? "use this gateway's gateway.auth.password"
      : "set gateway.remote.password to match gateway.auth.password"
    : isControlUi || isWebchat
      ? "enter the password in OpenClaw settings"
      : "provide gateway auth password";
  switch (reason) {
    case "token_missing":
      return `unauthorized: gateway token missing (${isControlUi || isWebchat ? missingUiTokenHint : tokenHint})`;
    case "token_mismatch":
      return `unauthorized: gateway token mismatch (${tokenHint})`;
    case "token_missing_config":
      return "unauthorized: gateway token not configured on gateway (set gateway.auth.token)";
    case "token_redacted_config":
    case "password_redacted_config":
      return "gateway credential is a redaction sentinel (run openclaw doctor --fix on the Gateway, then restart and re-pair)";
    case "password_missing":
      return `unauthorized: gateway password missing (${passwordHint})`;
    case "password_mismatch":
      return `unauthorized: gateway password mismatch (${passwordHint})`;
    case "password_missing_config":
      return "unauthorized: gateway password not configured on gateway (set gateway.auth.password)";
    case "bootstrap_token_invalid":
      return SETUP_CODE_REJECTED_MESSAGE;
    case "tailscale_user_missing":
      return authMode === "trusted-proxy"
        ? "unauthorized: verified Tailscale Serve identity required; check Serve headers and tailnet login"
        : "unauthorized: tailscale identity missing (use Tailscale Serve auth or gateway token/password)";
    case "tailscale_proxy_missing":
      return "unauthorized: tailscale proxy headers missing (use Tailscale Serve or gateway token/password)";
    case "tailscale_whois_failed":
      return "unauthorized: tailscale identity check failed (use Tailscale Serve auth or gateway token/password)";
    case "tailscale_user_mismatch":
      return "unauthorized: tailscale identity mismatch (use Tailscale Serve auth or gateway token/password)";
    case "rate_limited":
      return "unauthorized: too many failed authentication attempts (retry later)";
    case "openclaw_id_not_admitted":
      return "unauthorized: this device no longer has access to this claw (ask the owner to invite you again)";
    case PROXY_ATTRIBUTION_REQUIRED_REASON:
      return "unauthorized: proxy client attribution is required (configure gateway.trustedProxies narrowly and make the proxy overwrite or safely rebuild forwarded client headers)";
    case "device_token_mismatch":
      return "unauthorized: device token mismatch (rotate/reissue device token)";
    case "scope_mismatch":
      return "unauthorized: device token scope mismatch (re-pair or approve scope upgrade)";
    default:
      break;
  }

  if (authMode === "token" && authProvided === "none") {
    return `unauthorized: gateway token missing (${tokenHint})`;
  }
  if (authMode === "token" && authProvided === "device-token") {
    return "unauthorized: device token rejected (pair/repair this device, or provide gateway token)";
  }
  if (authProvided === "bootstrap-token") {
    return SETUP_CODE_REJECTED_MESSAGE;
  }
  if (authMode === "password" && authProvided === "none") {
    return `unauthorized: gateway password missing (${passwordHint})`;
  }
  return "unauthorized";
}
