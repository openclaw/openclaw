import { gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  isBuiltinThemeId,
  isThemeId,
  normalizeThemeMode,
  type BuiltinThemeId,
  type ThemeId,
  type ThemeMode,
} from "../../../packages/gateway-protocol/src/theme-ids.ts";
import { configuredUiDevGateway } from "../dev-gateway.ts";
import { listen } from "../lib/reactive/listener.ts";
import { resolveControlUiDocumentMode } from "./approval-deep-link.ts";
import {
  parseImportedCustomTheme,
  parseSavedThemePalette,
  syncCustomThemeStyleTag,
} from "./custom-theme.ts";
import { nativeEmbedHost } from "./native-web-chrome.ts";
import { inferControlUiPublicAssetPath } from "./public-assets.ts";
import { isRemoteControlUiIngress } from "./remote-ingress.ts";
export type ThemeName = ThemeId | "custom";
export type { ThemeMode };
type ThemeFamily = Exclude<BuiltinThemeId, "claw" | "knot"> | "openknot" | "custom";
type ResolvedTheme = "dark" | "light" | ThemeFamily | `${ThemeFamily}-light`;

export function parseThemeSelection(
  themeRaw: unknown,
  modeRaw: unknown,
): { theme: ThemeName; mode: ThemeMode } {
  const normalizedTheme = themeRaw === "custom" || isThemeId(themeRaw) ? themeRaw : "claw";
  const normalizedMode = normalizeThemeMode(modeRaw) ?? "system";

  return { theme: normalizedTheme, mode: normalizedMode };
}

export function resolveTheme(theme: ThemeName, mode: ThemeMode): ResolvedTheme {
  let resolvedMode = mode;
  if (resolvedMode === "system") {
    resolvedMode = globalThis.matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
  }
  if (theme === "claw") {
    return resolvedMode;
  }
  const family = !isBuiltinThemeId(theme) ? "custom" : theme === "knot" ? "openknot" : theme;
  return resolvedMode === "light" ? `${family}-light` : family;
}

export function syncThemePaletteStylesheet(theme: ThemeName, ready: () => void): void {
  const nativeIOS =
    typeof document !== "undefined" &&
    document.documentElement.classList.contains("openclaw-native-ios");
  if (
    typeof document === "undefined" ||
    (!nativeIOS && (theme === "claw" || !isBuiltinThemeId(theme)))
  ) {
    ready();
    return;
  }
  const palette = nativeIOS ? "native-ios" : theme;
  const id = `openclaw-theme-palette-${palette}`;
  const existing = document.getElementById(id);
  if (existing instanceof HTMLLinkElement && existing.sheet) {
    ready();
    return;
  }
  const link = existing instanceof HTMLLinkElement ? existing : document.createElement("link");
  const finish = (event: Event) => {
    stops.forEach((stop) => stop());
    if (event.type === "error") {
      console.error(`Theme palette failed to load; reload to retry: ${link.href}`);
      link.remove();
    }
    ready();
  };
  const stops = [listen(link, "load", finish), listen(link, "error", finish)];
  if (!existing) {
    link.id = id;
    link.rel = "stylesheet";
    link.setAttribute("blocking", "render");
    link.href = inferControlUiPublicAssetPath(`themes/${palette}.css`);
    document.head.append(link);
  }
}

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
  const page = new URL(pageUrl);
  const remote = isRemoteControlUiIngress();
  const configured = configuredUiDevGateway()?.gatewayUrl;
  const defaultUrl =
    configured ??
    (!remote && globalThis.OPENCLAW_UI_DEV_SERVER === true
      ? page.protocol + "//" + page.hostname + ":18789"
      : pageUrl);
  const native = remote
    ? undefined
    : (window["__OPENCLAW_NATIVE_CONTROL_AUTH__"] ?? {
        gatewayUrl: new URLSearchParams(location.hash.slice(1)).get("nativeControlAuth"),
      });
  const target =
    normalizeOptionalString(native?.gatewayUrl) ??
    (remote || resolveControlUiDocumentMode(location.pathname, page.pathname)
      ? defaultUrl
      : configured);
  const selected =
    target ??
    normalizeOptionalString(
      localStorage.getItem("openclaw.control.currentGateway.v1:" + gatewayOriginScope(pageUrl)),
    );
  for (const gatewayUrl of target ? [target] : [selected, defaultUrl]) {
    if (!gatewayUrl) {
      continue;
    }
    const settings = asOptionalRecord(
      safeParseJson(
        localStorage.getItem("openclaw.control.settings.v1:" + gatewayOriginScope(gatewayUrl)) ??
          "",
      ),
    );
    const storedUrl = normalizeOptionalString(settings?.gatewayUrl);
    if (
      settings &&
      (!storedUrl || gatewayOriginScope(storedUrl) === gatewayOriginScope(gatewayUrl))
    ) {
      return settings;
    }
  }
  if (target) {
    return undefined;
  }
  const legacy = asOptionalRecord(
    safeParseJson(localStorage.getItem("openclaw.control.settings.v1") ?? ""),
  );
  const legacyUrl = normalizeOptionalString(legacy?.gatewayUrl);
  return legacy && (!legacyUrl || gatewayOriginScope(legacyUrl) === gatewayOriginScope(defaultUrl))
    ? legacy
    : undefined;
}

export function restore(settings: Record<string, unknown> | undefined, fallbackToDefault = false) {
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
    const saved = parseSavedThemePalette(settings.appliedTheme, theme);
    const palette =
      theme === "custom" ? parseImportedCustomTheme(settings.customTheme) : saved?.palette;
    if (palette) {
      syncCustomThemeStyleTag(palette);
      mode = saved?.mode ?? mode;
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
