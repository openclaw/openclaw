import type { ThemesGetResult } from "../../../packages/gateway-protocol/src/schema/themes.ts";
import { resolveThemeBranding } from "../../../packages/gateway-protocol/src/theme-builtin-branding.ts";
import type {
  ThemeColorMode,
  ThemeBranding,
} from "../../../packages/gateway-protocol/src/theme.ts";
import type { ImportedCustomTheme } from "./custom-theme.ts";
import { normalizeThemePalette } from "./theme-palette.ts";
export type CatalogTheme = {
  branding: ThemeBranding;
  mode?: ThemeColorMode;
  palette: Pick<ImportedCustomTheme, "light" | "dark">;
};

export function normalizeCatalogTheme(result: ThemesGetResult): CatalogTheme | undefined {
  const definition = result.definition;
  const artwork = result.theme.source === "plugin" ? result.theme.artwork : undefined;
  const light = definition?.light ?? definition?.dark;
  const dark = definition?.dark ?? definition?.light;
  if (!definition || !light || !dark) {
    return undefined;
  }
  return {
    branding: { ...resolveThemeBranding(definition), ...(artwork ? { artwork } : {}) },
    mode: !definition.light ? "dark" : !definition.dark ? "light" : undefined,
    palette: {
      light: normalizeThemePalette("light", light, undefined),
      dark: normalizeThemePalette("dark", dark, undefined),
    },
  };
}
