import { CONTROL_UI_LOCALE_ENTRIES } from "./control-ui-i18n-config.ts";

export const MERMAID_RENDERER_ASSET = /^assets\/pele\.min-[\w-]+\.js$/u;
export const MARKDOWN_MATH_CHUNK = "markdown-math-runtime";
const markdownMathAsset = new RegExp("^assets/" + MARKDOWN_MATH_CHUNK + "-[\\w-]+\\.js$", "u");
const markdownLiveAsset = /^assets\/markdown-live-[\w-]+\.js$/u;
const CONTROL_UI_LOCALE_ASSET_PATTERNS = CONTROL_UI_LOCALE_ENTRIES.flatMap(({ locale }) => [
  {
    locale,
    kind: "base" as const,
    pattern: new RegExp(`^assets/${locale}-[^/]+\\.js$`, "u"),
  },
  {
    locale,
    kind: "configHints" as const,
    pattern: new RegExp(`^assets/locale-config-hints-${locale}-[^/]+\\.js$`, "u"),
  },
]);

// The setting keys every locale's config-hint chunk imports.
export const CONTROL_UI_LOCALE_SHARED = "shared";
const localeConfigHintKeysAsset = /^assets\/locale-config-hints-keys-[^/]+\.js$/u;

export function controlUiLocaleAssetIdentity(
  file: string,
): { locale: string; kind: "base" | "configHints" } | null {
  if (localeConfigHintKeysAsset.test(file)) {
    return { locale: CONTROL_UI_LOCALE_SHARED, kind: "configHints" };
  }
  const match = CONTROL_UI_LOCALE_ASSET_PATTERNS.find(({ pattern }) => pattern.test(file));
  return match ? { locale: match.locale, kind: match.kind } : null;
}

const localeNamespacePatterns = CONTROL_UI_LOCALE_ENTRIES.map(
  ({ locale }) => new RegExp(`^assets/locale-namespace-${locale}-[^/]+\\.js$`, "u"),
);

const localeKeysAsset = /^assets\/locale-keys-[^/]+\.js$/u;

export function isControlUiOptionalAsset(file: string): boolean {
  return (
    MERMAID_RENDERER_ASSET.test(file) ||
    markdownMathAsset.test(file) ||
    markdownLiveAsset.test(file) ||
    controlUiLocaleAssetIdentity(file) !== null ||
    localeKeysAsset.test(file) ||
    localeNamespacePatterns.some((pattern) => pattern.test(file))
  );
}
