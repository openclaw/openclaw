import type {
  ThemesGetResult,
  ThemeSelection,
} from "../../packages/gateway-protocol/src/schema/themes.js";
import {
  BUILTIN_THEMES,
  isThemeId,
  normalizeThemeMode,
  parseThemeDefinition,
  THEME_LOCAL_ID_PATTERN,
  type ThemeCatalogEntry,
  type ThemeDescriptor,
} from "../../packages/gateway-protocol/src/theme.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listPluginThemes, findPluginTheme } from "../plugins/theme-catalog.js";
export const DEFINITION_PREFIX = "ui.themeDefinition.";
export function catalogForPreferences(entries: Record<string, unknown>): ThemeCatalogEntry[] {
  const imported: ThemeCatalogEntry[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (!key.startsWith(DEFINITION_PREFIX)) {
      continue;
    }
    const localId = key.slice(DEFINITION_PREFIX.length);
    const definition = parseThemeDefinition(value);
    if (!THEME_LOCAL_ID_PATTERN.test(localId) || !definition) {
      continue;
    }
    imported.push(personalTheme(localId, definition));
  }
  return [
    ...BUILTIN_THEMES,
    ...listPluginThemes(),
    ...imported.toSorted((a, b) => a.id.localeCompare(b.id)),
  ];
}

export function descriptor(entry: ThemeCatalogEntry): ThemeDescriptor {
  const { definition: _definition, ...metadata } = entry;
  return metadata;
}

export function selection(
  entries: Record<string, unknown>,
  config: OpenClawConfig,
  catalog: ThemeCatalogEntry[],
  profileId: string | undefined,
): ThemeSelection {
  const id = isThemeId(entries["ui.theme"]) ? entries["ui.theme"] : undefined;
  const mode = normalizeThemeMode(entries["ui.themeMode"]);
  const requestedId = selectedThemeId(entries, config);
  const selected = catalog.find((theme) => theme.id === requestedId);
  const effectiveTheme = selected ?? BUILTIN_THEMES[0];
  const selectedMode = mode ?? normalizeThemeMode(config.ui?.prefs?.themeMode) ?? "system";
  const effectiveMode =
    effectiveTheme?.modes.length === 1
      ? effectiveTheme.modes[0]
      : selectedMode === "system"
        ? undefined
        : selectedMode;
  return {
    id: selected ? requestedId : "claw",
    mode: selectedMode,
    ...(effectiveMode ? { effectiveMode } : {}),
    scope: profileId ? "profile" : "gateway",
    overrides: { ...(id ? { id } : {}), ...(mode ? { mode } : {}) },
    ...(!selected ? { requestedId } : {}),
  };
}

function personalTheme(
  localId: string,
  definition: NonNullable<ThemeCatalogEntry["definition"]>,
): ThemeCatalogEntry {
  const { light: _light, dark: _dark, ...metadata } = definition;
  return {
    ...metadata,
    id: `user/${localId}`,
    source: "user",
    modes: (["light", "dark"] as const).filter((mode) => Boolean(definition[mode])),
    definition,
  };
}

export function selectedThemeId(entries: Record<string, unknown>, config: OpenClawConfig): string {
  return isThemeId(entries["ui.theme"]) ? entries["ui.theme"] : (config.ui?.prefs?.theme ?? "claw");
}

export function selectedThemeForPreferences(
  entries: Record<string, unknown>,
  config: OpenClawConfig,
  profileId?: string,
): ThemesGetResult {
  const id = selectedThemeId(entries, config);
  let selected = BUILTIN_THEMES.find((theme) => theme.id === id);
  if (id.startsWith("user/")) {
    const localId = id.slice(5);
    const definition = parseThemeDefinition(entries[`${DEFINITION_PREFIX}${localId}`]);
    if (THEME_LOCAL_ID_PATTERN.test(localId) && definition) {
      selected = personalTheme(localId, definition);
    }
  } else if (!selected) {
    selected = findPluginTheme(id);
  }
  const current = selection(entries, config, selected ? [selected] : [], profileId);
  return themeResult(current, selected ?? BUILTIN_THEMES[0]!);
}

export function themeResult(current: ThemeSelection, theme: ThemeCatalogEntry): ThemesGetResult {
  return {
    current,
    theme: descriptor(theme),
    ...(theme.definition ? { definition: theme.definition } : {}),
    ...(theme.artwork ? { artwork: theme.artwork } : {}),
  };
}
