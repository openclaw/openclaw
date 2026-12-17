import { isThemeId, normalizeThemeMode } from "../../../packages/gateway-protocol/src/theme-ids.ts";
import {
  UI_APPEARANCE_DEFAULTS,
  type UiPreferences,
  type UiSettings,
} from "./settings-contract.ts";
import type { ThemeName, ThemeMode } from "./theme.ts";
export type ThemePreferences = Pick<UiPreferences, "theme" | "themeMode" | "customTheme">;
const themePref = <T>(value: {
  extract: (value: unknown) => T | undefined;
  local: (settings: ThemePreferences) => T;
  write: (value: T | undefined) => Partial<UiSettings>;
  canApply?: (value: T, settings: ThemePreferences) => boolean;
}) => value;
export const THEME_PREFS = {
  theme: themePref<ThemeName>({
    extract: (value) => (value === "custom" || isThemeId(value) ? value : undefined),
    local: (settings) => settings.theme,
    write: (value) => ({ theme: value ?? UI_APPEARANCE_DEFAULTS.theme }),
    canApply: (value, settings) => value !== "custom" || Boolean(settings.customTheme),
  }),
  themeMode: themePref<ThemeMode>({
    extract: normalizeThemeMode,
    local: (settings) => settings.themeMode,
    write: (value) => ({ themeMode: value ?? UI_APPEARANCE_DEFAULTS.themeMode }),
  }),
};
