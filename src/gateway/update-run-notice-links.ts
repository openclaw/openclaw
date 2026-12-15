import type { OpenClawConfig } from "../config/types.openclaw.js";
import { UPDATES_SETTINGS } from "../shared/control-ui-settings/pages/updates.js";
import { normalizeControlUiBasePath, resolveNotificationLinkUrl } from "./control-ui-shared.js";
import { isLoopbackHost } from "./net.js";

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
