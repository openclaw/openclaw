import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ThemesGetResult } from "../../../packages/gateway-protocol/src/schema/themes.ts";
import { resolveThemeBranding } from "../../../packages/gateway-protocol/src/theme-builtin-branding.ts";
import { isThemeId, type ThemeId } from "../../../packages/gateway-protocol/src/theme-ids.ts";
import type {
  ThemeColorMode,
  ThemeBranding,
} from "../../../packages/gateway-protocol/src/theme.ts";
import type { ControlUiBootstrapConfig } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { parseCustomThemePalette, type ImportedCustomTheme } from "./custom-theme.ts";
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

export type ThemePaletteSnapshot = {
  id: ThemeId;
  mode?: ThemeColorMode;
  palette: CatalogTheme["palette"];
};

export function parseThemePaletteSnapshot(value: unknown): ThemePaletteSnapshot | undefined {
  if (
    !isRecord(value) ||
    !isThemeId(value.id) ||
    !value.id.includes("/") ||
    (value.mode !== undefined && value.mode !== "light" && value.mode !== "dark")
  ) {
    return undefined;
  }
  const palette = parseCustomThemePalette(value.palette);
  return palette ? { id: value.id, mode: value.mode, palette } : undefined;
}

export function resolveStartupCatalogTheme(
  id: string,
  preferences: ControlUiBootstrapConfig["preferences"],
  record?: { profileId: string | null; theme?: ThemePaletteSnapshot } | null,
): { id: ThemeId; value: CatalogTheme } | undefined {
  if (preferences?.theme?.theme.id === id) {
    try {
      const value = normalizeCatalogTheme(preferences.theme);
      return value ? { id: preferences.theme.theme.id, value } : undefined;
    } catch {
      return undefined;
    }
  }
  if (
    preferences &&
    ((preferences.profileId ?? null) !== record?.profileId ||
      preferences.entries?.["ui.theme"] === id ||
      preferences.theme?.current.requestedId === id)
  ) {
    return undefined;
  }
  const saved = record?.theme;
  return saved?.id === id
    ? {
        id: saved.id,
        value: {
          palette: saved.palette,
          mode: saved.mode,
          branding: resolveThemeBranding(undefined),
        },
      }
    : undefined;
}
