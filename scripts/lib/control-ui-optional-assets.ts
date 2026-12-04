import { CONTROL_UI_LOCALE_ENTRIES } from "./control-ui-i18n-config.ts";

export const CONTROL_UI_CHAT_LOCALE_PRELOAD_NAMESPACES: readonly string[] = [
  "runtimeErrors",
  "filePreview",
  "mcpApp",
  "worktrees",
  "newSession",
  "sessionsView",
  "mcpServers",
  "mcpPage",
  "profilePage",
  "connection",
  "attention",
  "chat",
];

const chatLocaleNamespaceAsset = new RegExp(
  `^assets/locale-namespace-[^/]+-(?:${CONTROL_UI_CHAT_LOCALE_PRELOAD_NAMESPACES.join("|")})-[\\w-]{8}\\.js$`,
  "u",
);

export function isControlUiChatLocalePreloadAsset(file: string): boolean {
  return (
    /^assets\/locale-errors-[^/]+-[\w-]{8}\.js$/u.test(file) ||
    chatLocaleNamespaceAsset.test(file) ||
    controlUiLocaleAssetIdentity(file)?.kind === "base"
  );
}

// The opaque Mermaid sandbox loads one self-contained classic script only when
// a diagram is viewed. Keep its size visible without relaxing ordinary chunks.
export const MERMAID_RENDERER_ASSET = /^assets\/pele\.min-[\w-]+\.js$/u;
export const MARKDOWN_MATH_CHUNK = "markdown-math-runtime";
const markdownMathAsset = new RegExp("^assets/" + MARKDOWN_MATH_CHUNK + "-[\\w-]+\\.js$", "u");
// Locale catalogs are named Vite chunks loaded only after a language selection.
// Keep one combined cap for base and on-demand config hints in every locale.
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

export function controlUiLocaleAssetIdentity(
  file: string,
): { locale: string; kind: "base" | "configHints" } | null {
  const match = CONTROL_UI_LOCALE_ASSET_PATTERNS.find(({ pattern }) => pattern.test(file));
  return match ? { locale: match.locale, kind: match.kind } : null;
}

// Foreign namespaces are split independently of the base/config-hint budgets.
const localeNamespacePatterns = CONTROL_UI_LOCALE_ENTRIES.map(
  ({ locale }) => new RegExp(`^assets/locale-namespace-${locale}-[^/]+\\.js$`, "u"),
);

export function isControlUiOptionalAsset(file: string): boolean {
  return (
    MERMAID_RENDERER_ASSET.test(file) ||
    markdownMathAsset.test(file) ||
    controlUiLocaleAssetIdentity(file) !== null ||
    localeNamespacePatterns.some((pattern) => pattern.test(file))
  );
}
