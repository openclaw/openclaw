import { EditorView } from "@codemirror/view";

// The lazy editor owns its document styles. Geometry it shares with the textarea
// lists the editor in the composer stylesheet's own selectors.
// Mirrors the textarea's WebKit scrollbar rules: the same inset becomes the gutter.
const webkitScrollbar = CSS.supports("selector(::-webkit-scrollbar)");
export const composerEditorTheme = EditorView.theme({
  "&": {
    outline: "none",
    cursor: "text",
    overflow: "hidden",
    fontFamily: "inherit",
    width: "100%",
    minHeight: "calc(var(--chat-composer-editor-line) + 8px)",
    maxHeight:
      "min(var(--chat-composer-editor-height-limit, 25dvh), var(--chat-composer-editor-line) * var(--chat-composer-editor-max-lines, 6) + var(--chat-composer-editor-inset-block) * 2)",
    paddingBlock: "var(--chat-composer-editor-inset-block)",
    paddingInline:
      "calc(var(--chat-composer-editor-inset-inline) - var(--chat-composer-editor-scroll-inset))",
    border: "none",
    background: "transparent",
    color: "var(--text-strong)",
    fontSize: "var(--chat-composer-editor-size)",
    lineHeight: "var(--chat-composer-editor-line)",
    ...(webkitScrollbar && { "--scrollbar-size": "8px", "--scrollbar-thumb-inset": "1px" }),
  },
  ...(webkitScrollbar && {
    "&[data-composer-overflow]": {
      paddingInlineEnd: "calc(var(--chat-composer-editor-inset-inline) - var(--scrollbar-size))",
    },
  }),
  // Enter before the session is ready keeps the draft, dimmed, until it sends.
  ".agent-chat__input--submit-queued &": { color: "var(--muted)" },
  "&.cm-focused": { outline: "none" },
  "&.chat-composer-editor--disabled": { opacity: "0.5", cursor: "default" },
  ".cm-scroller": {
    fontFamily: "inherit",
    lineHeight: "inherit",
    minHeight: "0",
    // No scrollbar-width here: Chromium would then ignore the app's 8px
    // ::-webkit-scrollbar, which the overflow padding above exchanges for.
    overflow: "auto",
  },
  ".cm-content": {
    padding: "0",
    minHeight: "1lh",
    font: "inherit",
  },
  ".cm-cursor": { borderLeftColor: "var(--text-strong)" },
  // Match the specificity of CodeMirror's light-theme defaults, or they win.
  ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground":
    { backgroundColor: "var(--selection-bg)" },
  ".cm-line": { padding: "0" },
  ".cm-placeholder": { color: "var(--chat-composer-placeholder)" },
  ".chat-composer-rich-strong": { fontWeight: "700" },
  ".chat-composer-rich-emphasis": { fontStyle: "italic" },
  ".chat-composer-rich-strike": { textDecoration: "line-through" },
  ".chat-composer-rich-code": {
    fontFamily: "var(--mono)",
    backgroundColor: "var(--bg-accent)",
    borderRadius: "3px",
  },
  // A formatted label is still editable text, never a navigable anchor.
  ".chat-composer-rich-link": { color: "var(--accent)", textDecoration: "underline" },
  ".chat-composer-rich-heading-1": { fontSize: "1.4em", fontWeight: "700" },
  ".chat-composer-rich-heading-2": { fontSize: "1.25em", fontWeight: "700" },
  ".chat-composer-rich-heading-3": { fontSize: "1.15em", fontWeight: "700" },
  ".chat-composer-rich-heading-4, .chat-composer-rich-heading-5, .chat-composer-rich-heading-6": {
    fontWeight: "700",
  },
  ".chat-composer-rich-quote": {
    borderInlineStart: "2px solid var(--border)",
    paddingInlineStart: "8px",
    color: "var(--muted)",
  },
  ".chat-composer-rich-code-block": {
    fontFamily: "var(--mono)",
    backgroundColor: "var(--bg-accent)",
  },
  ".chat-composer-rich-list-marker": { color: "var(--muted)" },
});
