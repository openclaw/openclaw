// Browser-safe Control UI base-path normalization shared by route contracts and Gateway callers.
import { resolveGatewayPublicOrigin } from "../config/gateway-public-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOpenClawIdLinkOrigin } from "./openclaw-id/claw-origin.js";

/** Normalizes a Control UI base path to either "" or a leading-slash path without trailing slash. */
export function normalizeControlUiBasePath(basePath?: string | null): string {
  const value = basePath?.trim() ?? "";
  if (!value || value === "/") {
    return "";
  }
  const withSlash = value.startsWith("/") ? value : `/${value}`;
  return withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
}

/**
 * Absolute Control UI link for notifications read outside the browser, resolved at send time:
 * the claw's OpenClaw ID origin while remote access serves it, else `gateway.publicOrigin`, else
 * none. The loader forwards paths and queries unchanged, so both use the same base path.
 */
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

/**
 * Keeps push navigation in the receiving PWA while selecting its originating Gateway. A browser
 * subscribed through the OpenClaw ID loader already reaches this Gateway from its own origin, so
 * it gets no Gateway handoff, which would send it to `gateway.publicOrigin` instead.
 */
export function resolveControlUiWebPushUrl(
  cfg: OpenClawConfig,
  relativePath: string,
  viaOpenClawId = false,
): string {
  const publicOrigin = resolveGatewayPublicOrigin(cfg);
  if (!publicOrigin || viaOpenClawId) {
    return relativePath;
  }
  // A remote Gateway's base path may differ from the PWA's service-worker scope.
  const basePath = normalizeControlUiBasePath(cfg.gateway?.controlUi?.basePath);
  const gatewayUrl = `${publicOrigin.replace(/^https:/u, "wss:").replace(/^http:/u, "ws:")}${basePath}`;
  return `${relativePath}#${new URLSearchParams({ gatewayUrl })}`;
}
