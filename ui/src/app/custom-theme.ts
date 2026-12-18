import { asNullableRecord as readThemeRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { isThemeId, type ThemeId } from "../../../packages/gateway-protocol/src/theme-ids.ts";
export const THEME_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CUSTOM_THEME_STYLE_ID = "openclaw-custom-theme";
const MAX_CSS_TOKEN_LENGTH = 240;
const FORBIDDEN_CSS_VALUE_PARTS = [
  "url(",
  "image(",
  "image-set(",
  "-webkit-image-set(",
  "cross-fade(",
  "element(",
  "-moz-element(",
  "paint(",
  "@import",
  "expression(",
  "/*",
  "*/",
  "\\",
] as const;

const MODE_TOKEN_ORDER = [
  "bg",
  "bg-accent",
  "bg-elevated",
  "bg-hover",
  "bg-muted",
  "bg-content",
  "card",
  "card-foreground",
  "card-highlight",
  "popover",
  "popover-foreground",
  "panel",
  "panel-strong",
  "panel-hover",
  "chrome",
  "chrome-strong",
  "text",
  "text-strong",
  "chat-text",
  "muted",
  "muted-strong",
  "muted-foreground",
  "border",
  "border-strong",
  "border-hover",
  "input",
  "ring",
  "accent",
  "accent-hover",
  "accent-muted",
  "accent-subtle",
  "accent-foreground",
  "accent-glow",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "accent-2",
  "accent-2-muted",
  "accent-2-subtle",
  "destructive",
  "destructive-foreground",
  "danger",
  "danger-muted",
  "danger-subtle",
  "focus",
  "focus-ring",
  "focus-glow",
  "font-body",
  "font-display",
  "mono",
  "grid-line",
] as const;

type ModeTokenName = (typeof MODE_TOKEN_ORDER)[number];
type ThemeTokenMap = Record<ModeTokenName, string>;

export type ImportedCustomTheme = {
  sourceUrl: string;
  themeId: string;
  label: string;
  importedAt: string;
  light: ThemeTokenMap;
  dark: ThemeTokenMap;
};

export class ThemeValidationError extends Error {}

export function requireThemeId(value: string) {
  if (!THEME_ID_PATTERN.test(value)) {
    throw new ThemeValidationError();
  }
}

export function requireSafeCssValue(value: unknown, label: string) {
  const normalized = normalizeOptionalString(value);
  if (!normalized || normalized.length > MAX_CSS_TOKEN_LENGTH) {
    throw new ThemeValidationError(label);
  }
  const lowered = normalized.toLowerCase();
  if (FORBIDDEN_CSS_VALUE_PARTS.some((part) => lowered.includes(part))) {
    throw new ThemeValidationError(label);
  }
  for (const char of normalized) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || "{};<>`".includes(char)) {
      throw new ThemeValidationError(label);
    }
  }
  return normalized;
}

export function requireSafeFontFamilyValue(value: unknown, label: string) {
  const normalized = requireSafeCssValue(value, label);
  if (/[^A-Za-z0-9 ,'"._-]/.test(normalized)) {
    throw new ThemeValidationError(label);
  }
  return normalized;
}

function normalizeStoredTokenMap(value: Record<string, unknown> | undefined): ThemeTokenMap | null {
  if (!value) {
    return null;
  }
  const entries: Array<[ModeTokenName, string]> = [];
  for (const key of MODE_TOKEN_ORDER) {
    const normalized =
      key === "font-body" || key === "font-display" || key === "mono"
        ? requireSafeFontFamilyValue(value[key], key)
        : requireSafeCssValue(value[key], key);
    entries.push([key, normalized]);
  }
  return Object.fromEntries(entries) as ThemeTokenMap;
}

export function describeThemeLabel(value: string | undefined) {
  const normalized = normalizeOptionalString(value);
  return normalized ? truncateUtf16Safe(normalized, 80) : "";
}

export type SavedThemePalette = {
  id: ThemeId;
  mode?: "light" | "dark";
  palette: Pick<ImportedCustomTheme, "light" | "dark">;
  savedAt: number;
  profileId?: string | null;
};

export function parseSavedThemePalette(
  value: unknown,
  selectedTheme: unknown,
): SavedThemePalette | null {
  const record = readThemeRecord(value);
  if (
    !record ||
    !isThemeId(record.id) ||
    !record.id.includes("/") ||
    record.id !== selectedTheme ||
    typeof record.savedAt !== "number" ||
    !Number.isFinite(record.savedAt) ||
    record.savedAt < 0 ||
    Date.now() - record.savedAt > 30 * 24 * 60 * 60 * 1000 ||
    (record.mode !== undefined && record.mode !== "light" && record.mode !== "dark") ||
    (record.profileId !== undefined &&
      record.profileId !== null &&
      (typeof record.profileId !== "string" || !record.profileId.trim()))
  ) {
    return null;
  }
  try {
    if (new TextEncoder().encode(JSON.stringify(record)).length > 64 * 1024) {
      return null;
    }
    const palette = parseCustomThemePalette(record.palette);
    return palette
      ? {
          id: record.id,
          mode: record.mode,
          palette,
          savedAt: record.savedAt,
          profileId: record.profileId,
        }
      : null;
  } catch {
    return null;
  }
}

export function parseCustomThemePalette(
  value: unknown,
): Pick<ImportedCustomTheme, "light" | "dark"> | null {
  const record = readThemeRecord(value);
  if (!record) {
    return null;
  }
  try {
    const light = normalizeStoredTokenMap(readThemeRecord(record.light) ?? undefined);
    const dark = normalizeStoredTokenMap(readThemeRecord(record.dark) ?? undefined);
    return light && dark ? { light, dark } : null;
  } catch {
    return null;
  }
}

export function parseImportedCustomTheme(value: unknown): ImportedCustomTheme | null {
  const record = readThemeRecord(value);
  if (!record) {
    return null;
  }
  const { sourceUrl, themeId, label, importedAt } = record;
  if (
    typeof sourceUrl !== "string" ||
    typeof themeId !== "string" ||
    typeof label !== "string" ||
    typeof importedAt !== "string"
  ) {
    return null;
  }
  try {
    requireThemeId(themeId);
    const palette = parseCustomThemePalette(record);
    if (!palette) {
      return null;
    }
    return {
      sourceUrl,
      themeId,
      label: describeThemeLabel(label),
      importedAt,
      ...palette,
    };
  } catch {
    return null;
  }
}

export function syncCustomThemeStyleTag(
  theme: Pick<ImportedCustomTheme, "light" | "dark"> | null | undefined,
) {
  if (typeof document === "undefined") {
    return;
  }
  let style = document.getElementById(CUSTOM_THEME_STYLE_ID) as HTMLStyleElement | null;
  if (!theme) {
    style?.remove();
    return;
  }
  let cssText;
  try {
    const light = normalizeStoredTokenMap(theme.light);
    const dark = normalizeStoredTokenMap(theme.dark);
    if (!light || !dark) {
      throw new Error("Stored custom theme is missing required tokens.");
    }
    const renderDeclarations = (modeTokens: ThemeTokenMap) =>
      MODE_TOKEN_ORDER.map((key) => `  --${key}: ${modeTokens[key]};`).join("\n");
    cssText = [
      `:root[data-theme="custom"] {`,
      renderDeclarations(dark),
      `}`,
      `:root[data-theme="custom-light"] {`,
      renderDeclarations(light),
      `}`,
    ].join("\n");
  } catch {
    style?.remove();
    return;
  }
  if (!style) {
    style = document.createElement("style");
    style.id = CUSTOM_THEME_STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = cssText;
}
