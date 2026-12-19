import rules from "./dock-panel.css?inline";

export const nativeDockPanelCss = `:is(openclaw-terminal-panel, openclaw-browser-panel, openclaw-desktop-panel, openclaw-link-reader-panel) {
${rules
  .replace(/:host(?:\(([^)]+)\))?/gu, "&$1")
  .replace(/:is\(\.bp,\s*\.tp\)/gu, ":where(.bp, .tp)")}
}`;
