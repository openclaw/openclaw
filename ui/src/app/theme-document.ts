import { gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { CONTROL_UI_TOKEN_SESSION_KEY_PREFIX } from "../../../src/shared/control-ui-storage.js";
import { configuredUiDevGateway } from "../dev-gateway.ts";
import { resolveControlUiDocumentMode } from "./approval-deep-link.ts";
import { readCredentialBootRecord } from "./boot-record.ts";
import { resolveControlUiPaths } from "./browser.ts";
import { parseImportedCustomTheme, syncCustomThemeStyleTag } from "./custom-theme.ts";
import { hasEmbedderTransport, isRemoteControlUiIngress } from "./remote-ingress.ts";
import { parseThemeSelection, resolveTheme } from "./theme.ts";

export function readSettings(pageUrl: string) {
  const target = configuredUiDevGateway()?.gatewayUrl;
  const selected = target ?? localStorage.getItem(`openclaw.control.currentGateway.v1:${pageUrl}`);
  for (const gatewayUrl of [selected?.trim(), target ?? pageUrl]) {
    if (!gatewayUrl) {
      continue;
    }
    const raw = localStorage.getItem(
      `openclaw.control.settings.v1:${gatewayOriginScope(gatewayUrl)}`,
    );
    const settings = asOptionalRecord(raw ? JSON.parse(raw) : undefined);
    if (
      settings &&
      (typeof settings.gatewayUrl !== "string" ||
        gatewayOriginScope(settings.gatewayUrl) === gatewayOriginScope(gatewayUrl))
    ) {
      return {
        gatewayUrl: typeof settings.gatewayUrl === "string" ? settings.gatewayUrl : gatewayUrl,
        settings,
      };
    }
  }
  const raw = localStorage.getItem("openclaw.control.settings.v1");
  return {
    gatewayUrl: target ?? pageUrl,
    settings: asOptionalRecord(raw ? JSON.parse(raw) : undefined),
  };
}

export function restore(gatewayUrl: string, settings: Record<string, unknown> | undefined) {
  const hash = new URLSearchParams(location.hash.slice(1));
  const query = new URLSearchParams(location.search);
  const [basePath] = resolveControlUiPaths(location.pathname);
  if (
    isRemoteControlUiIngress() ||
    hasEmbedderTransport() ||
    resolveControlUiDocumentMode(location.pathname, basePath) ||
    window["__OPENCLAW_NATIVE_CONTROL_AUTH__"] ||
    hash.has("nativeControlAuth") ||
    query.has("gatewayUrl") ||
    hash.has("gatewayUrl")
  ) {
    return;
  }
  const { theme, mode } = parseThemeSelection(settings?.theme, settings?.themeMode);
  if (theme !== "custom" && !theme.includes("/")) {
    return;
  }
  const token =
    hash.get("token") ??
    query.get("token") ??
    sessionStorage.getItem(CONTROL_UI_TOKEN_SESSION_KEY_PREFIX + gatewayOriginScope(gatewayUrl)) ??
    "";
  const saved =
    theme === "custom"
      ? undefined
      : readCredentialBootRecord({
          gatewayUrl,
          token,
          bootstrapToken: hash.get("bootstrapToken") ?? "",
          password: "",
        })?.theme;
  const palette =
    theme === "custom"
      ? parseImportedCustomTheme(settings?.customTheme)
      : saved?.id === theme
        ? saved.palette
        : undefined;
  if (!palette) {
    return;
  }
  syncCustomThemeStyleTag(palette);
  const root = document.documentElement;
  root.dataset.themeId = theme;
  root.dataset.theme = resolveTheme(theme, saved?.mode ?? mode);
  root.dataset.themeMode = root.dataset.theme.endsWith("light") ? "light" : "dark";
  root.dataset.themeResolved = root.dataset.themeMode;
  root.style.colorScheme = root.dataset.themeMode;
}
