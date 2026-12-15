import {
  type OpenClawConfig,
  resolveGatewayPublicOrigin,
} from "openclaw/plugin-sdk/config-contracts";
import {
  resolveTailnetHostWithRunner,
  type TailscaleStatusCommandRunner,
} from "openclaw/plugin-sdk/core";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { normalizeControlUiBasePath } from "../control-ui-base-path.js";

export const TELEGRAM_MINIAPP_PATH_PREFIX = "/__openclaw_tg_miniapp/";
export const TELEGRAM_MINIAPP_URL_ERROR =
  "Mini App needs an HTTPS gateway URL. Configure an allowed HTTPS `gateway.publicOrigin` or Tailscale Serve/Funnel, then retry /controlui.";

export function telegramMiniAppLaunchUrl(pageUrl: string, accountId: string, launchTicket: string) {
  const url = new URL(pageUrl);
  url.searchParams.set("accountId", accountId);
  url.hash = new URLSearchParams({ launchTicket }).toString();
  return url.toString();
}

export function telegramPortalControlUiUrl(controlUiUrl: string, portalId: string) {
  const url = new URL(controlUiUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/portals`;
  url.search = new URLSearchParams({ portal: portalId, view: "expanded" }).toString();
  url.hash = "";
  return url.toString();
}

export async function resolveTelegramMiniAppUrls(params: {
  cfg: OpenClawConfig;
  runCommand?: TailscaleStatusCommandRunner;
}) {
  const publicOrigin = resolveGatewayPublicOrigin(params.cfg);
  const allowedOrigins = params.cfg.gateway?.controlUi?.allowedOrigins;
  let origin =
    publicOrigin?.startsWith("https://") &&
    (allowedOrigins === undefined ||
      allowedOrigins.some((allowed) =>
        ["*", publicOrigin.toLowerCase()].includes(allowed.trim().toLowerCase()),
      ))
      ? publicOrigin
      : undefined;
  if (!origin) {
    const mode = params.cfg.gateway?.tailscale?.mode;
    const host =
      (mode === "serve" || mode === "funnel") &&
      (await resolveTailnetHostWithRunner(params.runCommand ?? runCommandWithTimeout));
    if (!host) {
      throw new Error(TELEGRAM_MINIAPP_URL_ERROR);
    }
    origin = `https://${host}`;
  }

  const controlUiPath = normalizeControlUiBasePath(
    params.cfg.gateway?.controlUi?.basePath?.trim() ?? "",
    "all",
  );
  return {
    pageUrl: `${origin}${TELEGRAM_MINIAPP_PATH_PREFIX}`,
    controlUiUrl: `${origin}${controlUiPath}`,
    gatewayUrl: `${origin.replace(/^https:/, "wss:")}${controlUiPath}`,
  };
}
