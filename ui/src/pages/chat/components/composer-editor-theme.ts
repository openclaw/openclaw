import { EditorView } from "@codemirror/view";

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
  ".agent-chat__input--submit-queued &": { color: "var(--muted)" },
  "&.cm-focused": { outline: "none" },
  "&.chat-composer-editor--disabled": { opacity: "0.5", cursor: "default" },
  "&.chat-composer-editor .chat-composer-link": {
    background: "color-mix(in srgb, var(--github-item-bg) 60%, var(--bg))",
    fontWeight: "400",
  },
  "span.chat-composer-link": { cursor: "text" },
  "button.chat-composer-web-link": {
    fontFamily: "var(--font-body)",
    verticalAlign: "text-bottom",
    "&::before": { content: "none" },
    "&:is(:hover, :focus-visible)": { background: "var(--github-item-hover-bg)" },
  },
  ".cm-scroller": {
    fontFamily: "inherit",
    lineHeight: "inherit",
    minHeight: "0",
    overflow: "auto",
  },
  ".cm-content": {
    padding: "0",
    minHeight: "1lh",
    font: "inherit",
  },
  ".cm-cursor": { borderLeftColor: "var(--text-strong)" },
  ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground":
    { backgroundColor: "var(--selection-bg)" },
  ".cm-line": { padding: "0" },
  ".cm-placeholder": { color: "var(--chat-composer-placeholder)" },
});
