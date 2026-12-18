import { gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isBuiltinThemeId,
  normalizeThemeMode,
} from "../../../packages/gateway-protocol/src/theme-ids.ts";
import { CONTROL_UI_TOKEN_SESSION_KEY_PREFIX } from "../../../src/shared/control-ui-storage.js";
import { configuredUiDevGateway } from "../dev-gateway.ts";
import { readCredentialBootRecord } from "./boot-record.ts";
import { resolveControlUiPaths } from "./browser.ts";
import {
  parseImportedCustomTheme,
  syncCustomThemeStyleTag,
  type ImportedCustomTheme,
} from "./custom-theme.ts";
import { nativeEmbedHost } from "./native-web-chrome.ts";
import { projectApplicationStartup } from "./startup-location.ts";
import {
  parseThemeSelection,
  resolveTheme,
  syncThemePaletteStylesheet,
  type ThemeName,
  type ThemeMode,
} from "./theme.ts";

const legacySelections = new Map<string, [ThemeName, ThemeMode]>([
  ["dark", ["claw", "dark"]],
  ["light", ["claw", "light"]],
  ["openknot", ["knot", "dark"]],
  ["fieldmanual", ["dash", "dark"]],
  ["clawdash", ["dash", "light"]],
  ["system", ["claw", "system"]],
]);

function applyDocumentTheme(theme: ThemeName, mode: ThemeMode) {
  syncThemePaletteStylesheet(theme, () => {});
  const root = document.documentElement;
  root.dataset.theme = resolveTheme(theme, mode);
  root.dataset.themeMode = root.dataset.theme.endsWith("light") ? "light" : "dark";
  root.dataset.themeResolved = root.dataset.themeMode;
  root.style.colorScheme = root.dataset.themeMode;
}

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

export function restore(
  gatewayUrl: string,
  settings: Record<string, unknown> | undefined,
  fallbackToDefault = false,
) {
  const root = document.documentElement;
  if (root.classList.contains("openclaw-native-ios")) {
    applyDocumentTheme("claw", "system");
    return;
  }
  if (!settings || nativeEmbedHost()?.platform === "ios") {
    return;
  }
  const legacy =
    typeof settings.theme === "string" ? legacySelections.get(settings.theme) : undefined;
  let { theme, mode } = parseThemeSelection(
    legacy?.[0] ?? settings.theme,
    normalizeThemeMode(settings.themeMode) ?? legacy?.[1],
  );
  let restored = isBuiltinThemeId(legacy?.[0] ?? settings.theme);
  if (!isBuiltinThemeId(theme)) {
    const [basePath] = resolveControlUiPaths(location.pathname);
    const startup = projectApplicationStartup(location, basePath);
    let palette: Pick<ImportedCustomTheme, "light" | "dark"> | null | undefined;
    if (
      startup.ownsWarmBoot &&
      !window["__OPENCLAW_NATIVE_CONTROL_AUTH__"] &&
      !startup.hashParams.has("nativeControlAuth") &&
      (!startup.nextGatewayUrl || startup.nextGatewayUrl === gatewayUrl)
    ) {
      const token =
        startup.token ??
        sessionStorage.getItem(
          CONTROL_UI_TOKEN_SESSION_KEY_PREFIX + gatewayOriginScope(gatewayUrl),
        ) ??
        "";
      const saved =
        theme === "custom"
          ? undefined
          : readCredentialBootRecord({
              gatewayUrl,
              token,
              bootstrapToken: startup.bootstrapToken ?? "",
              password: "",
            })?.theme;
      palette =
        theme === "custom"
          ? parseImportedCustomTheme(settings.customTheme)
          : saved?.id === theme
            ? saved.palette
            : undefined;
      if (palette) {
        mode = saved?.mode ?? mode;
      }
    }
    if (palette) {
      syncCustomThemeStyleTag(palette);
      restored = true;
    } else {
      theme = "claw";
    }
  }
  if (!restored && !fallbackToDefault) {
    return;
  }
  applyDocumentTheme(theme, mode);
  if (restored) {
    root.dataset.themeId = theme;
  }
}
