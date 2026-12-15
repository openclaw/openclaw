import { resolveGatewayPublicOrigin } from "../config/gateway-public-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOpenClawIdLinkOrigin } from "./openclaw-id/claw-origin.js";

export function normalizeControlUiBasePath(basePath?: string | null): string {
  const value = basePath?.trim() ?? "";
  if (!value || value === "/") {
    return "";
  }
  const withSlash = value.startsWith("/") ? value : `/${value}`;
  return withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
}

export function resolveNotificationLinkUrl(
  cfg: OpenClawConfig,
  relativePath: string,
): string | undefined {
  const origin = resolveOpenClawIdLinkOrigin() ?? resolveGatewayPublicOrigin(cfg);
  if (!origin) {
    return undefined;
  }
  return `${origin}${normalizeControlUiBasePath(cfg.gateway?.controlUi?.basePath)}/${relativePath}`;
}

export function resolveControlUiWebPushUrl(
  cfg: OpenClawConfig,
  relativePath: string,
  viaOpenClawId = false,
): string {
  const publicOrigin = resolveGatewayPublicOrigin(cfg);
  if (!publicOrigin || viaOpenClawId) {
    return relativePath;
  }
  const basePath = normalizeControlUiBasePath(cfg.gateway?.controlUi?.basePath);
  const gatewayUrl = `${publicOrigin.replace(/^https:/u, "wss:").replace(/^http:/u, "ws:")}${basePath}`;
  return `${relativePath}#${new URLSearchParams({ gatewayUrl })}`;
}
