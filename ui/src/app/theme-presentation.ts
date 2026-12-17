import { syncCustomThemeStyleTag } from "./custom-theme.ts";
import type { CatalogTheme } from "./theme-definition.ts";
import type { ThemePreferences } from "./theme-preferences.ts";
import { resolveTheme } from "./theme.ts";

export function applyThemePalette(settings: ThemePreferences, catalogTheme?: CatalogTheme) {
  const root = document.documentElement;
  const effectiveTheme = settings.theme.includes("/") && !catalogTheme ? "claw" : settings.theme;
  const resolvedTheme = resolveTheme(effectiveTheme, catalogTheme?.mode ?? settings.themeMode);
  const resolvedMode = resolvedTheme.endsWith("light") ? "light" : "dark";
  syncCustomThemeStyleTag(catalogTheme?.palette ?? settings.customTheme);
  root.dataset.themeId = effectiveTheme;
  root.dataset.theme = resolvedTheme;
  root.dataset.themeMode = resolvedMode;
  root.dataset.themeResolved = resolvedMode;
  root.style.colorScheme = resolvedMode;
  return { effectiveTheme, resolvedMode } as const;
}
