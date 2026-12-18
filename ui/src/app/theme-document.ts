import { gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isBuiltinThemeId } from "../../../packages/gateway-protocol/src/theme-ids.ts";
import { CONTROL_UI_TOKEN_SESSION_KEY_PREFIX } from "../../../src/shared/control-ui-storage.js";
import { configuredUiDevGateway } from "../dev-gateway.ts";
import { resolveControlUiPaths } from "./browser.ts";
import { parseImportedCustomTheme, syncCustomThemeStyleTag } from "./custom-theme.ts";
import { readCredentialBootRecord } from "./gateway-store.credentials.ts";
import { nativeEmbedHost } from "./native-web-chrome.ts";
import { projectApplicationStartup } from "./startup-location.ts";
import { parseThemeSelection, resolveTheme, syncThemePaletteStylesheet } from "./theme.ts";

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
  const [basePath] = resolveControlUiPaths(location.pathname);
  const startup = projectApplicationStartup(location, basePath);
  if (
    !startup.ownsWarmBoot ||
    nativeEmbedHost()?.platform === "ios" ||
    window["__OPENCLAW_NATIVE_CONTROL_AUTH__"] ||
    startup.hashParams.has("nativeControlAuth") ||
    (startup.nextGatewayUrl && startup.nextGatewayUrl !== gatewayUrl)
  ) {
    return;
  }
  const { theme, mode } = parseThemeSelection(settings?.theme, settings?.themeMode);
  const builtin = isBuiltinThemeId(settings?.theme);
  if (!builtin && theme !== "custom" && !theme.includes("/")) {
    return;
  }
  const token =
    startup.token ??
    sessionStorage.getItem(CONTROL_UI_TOKEN_SESSION_KEY_PREFIX + gatewayOriginScope(gatewayUrl)) ??
    "";
  const saved =
    builtin || theme === "custom"
      ? undefined
      : readCredentialBootRecord({
          gatewayUrl,
          token,
          bootstrapToken: startup.bootstrapToken ?? "",
          password: "",
        })?.theme;
  const palette =
    theme === "custom"
      ? parseImportedCustomTheme(settings?.customTheme)
      : saved?.id === theme
        ? saved.palette
        : undefined;
  if (builtin) {
    syncThemePaletteStylesheet(theme, () => {});
  } else if (palette) {
    syncCustomThemeStyleTag(palette);
  } else {
    return;
  }
  const root = document.documentElement;
  root.dataset.themeId = theme;
  root.dataset.theme = resolveTheme(theme, saved?.mode ?? mode);
  root.dataset.themeMode = root.dataset.theme.endsWith("light") ? "light" : "dark";
  root.dataset.themeResolved = root.dataset.themeMode;
  root.style.colorScheme = root.dataset.themeMode;
}
