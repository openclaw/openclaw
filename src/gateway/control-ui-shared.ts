import { resolveGatewayPublicOrigin } from "../config/gateway-public-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { UPDATES_SETTINGS } from "../shared/control-ui-settings/pages/updates.js";
import { isLoopbackHost } from "./net.js";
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

export function resolveUpdateNoticeDetailsUrl(
  cfg: OpenClawConfig,
  target: "internal" | "channel",
): string | undefined {
  if (cfg.gateway?.controlUi?.enabled === false) {
    return undefined;
  }
  if (target === "internal") {
    const path = `${normalizeControlUiBasePath(cfg.gateway?.controlUi?.basePath)}${UPDATES_SETTINGS.path}`;
    return /^\/(?![/\\])[^\s\\()?#]*$/u.test(path) ? path : undefined;
  }
  const href = resolveNotificationLinkUrl(cfg, UPDATES_SETTINGS.path.slice(1));
  const url = href ? URL.parse(href) : null;
  return url?.protocol === "https:" &&
    !isLoopbackHost(url.hostname) &&
    url.hostname !== "0.0.0.0" &&
    url.hostname !== "[::]" &&
    url.pathname.endsWith(UPDATES_SETTINGS.path) &&
    !/[()]/u.test(url.pathname)
    ? `${url.origin}${url.pathname}`
    : undefined;
}

export function resolveUpdateNoticeDetails(cfg: OpenClawConfig, target: "internal" | "channel") {
  return {
    detailsUrl: resolveUpdateNoticeDetailsUrl(cfg, target),
    settingsAvailable: cfg.gateway?.controlUi?.enabled !== false,
  };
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
