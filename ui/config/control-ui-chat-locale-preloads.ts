import { controlUiLocaleAssetIdentity } from "../../scripts/lib/control-ui-optional-assets.ts";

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
    /^assets\/locale-keys-chat-[\w-]{8}\.js$/u.test(file) ||
    chatLocaleNamespaceAsset.test(file) ||
    controlUiLocaleAssetIdentity(file)?.kind === "base"
  );
}
