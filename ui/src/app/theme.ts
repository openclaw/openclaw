import {
  isBuiltinThemeId,
  isThemeId,
  normalizeThemeMode,
  type BuiltinThemeId,
  type ThemeId,
  type ThemeMode,
} from "../../../packages/gateway-protocol/src/theme-ids.ts";
import { listen } from "../lib/reactive/listener.ts";
import { inferControlUiPublicAssetPath } from "./public-assets.ts";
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

export function syncThemePaletteStylesheet(
  theme: ThemeName,
  ready: () => void,
  documentStart = false,
): void {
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
    if (documentStart) {
      link.setAttribute("blocking", "render");
    }
    link.href = inferControlUiPublicAssetPath(`themes/${palette}.css`);
    document.head.append(link);
  }
}
