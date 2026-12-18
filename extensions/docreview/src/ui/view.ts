const TOOL_WAVE_ONE: readonly { id: string; label: string; icon: string }[] = [
  { id: "highlight", label: "Highlight", icon: "i-highlight" },
  { id: "underline", label: "Underline", icon: "i-underline" },
  { id: "strikethrough", label: "Strikethrough", icon: "i-strikethrough" },
  { id: "comment", label: "Comment", icon: "i-comment" },
  { id: "note", label: "Note", icon: "i-note" },
  { id: "text-box", label: "Text box", icon: "i-text-box" },
];

function icon(name: string): string {
  return (
    '<svg class="icon" aria-hidden="true" focusable="false"><use href="#' + name + '"></use></svg>'
  );
}

/**
 * Drawn icons on one 16px grid with one stroke weight. Symbols are referenced by
 * <use> so the server-rendered markup and the client-built controls share them.
 */
const ICON_SPRITE = [
  '<svg class="sprite" aria-hidden="true">',
  '<symbol id="i-highlight" viewBox="0 0 16 16"><path d="M4.2 12.2 5.3 8.4 11.5 2.6a1.6 1.6 0 0 1 2.2.1l.1.1a1.6 1.6 0 0 1 0 2.2L7.6 11.2z"/><path d="M3.5 13.5h9"/></symbol>',
  '<symbol id="i-underline" viewBox="0 0 16 16"><path d="M4.5 3v5a3.5 3.5 0 0 0 7 0V3"/><path d="M3.5 13.5h9"/></symbol>',
  '<symbol id="i-strikethrough" viewBox="0 0 16 16"><path d="M10.7 5.4A2.7 2.7 0 0 0 8.1 3.5h-.5a2.1 2.1 0 0 0-.6 4.2l1.9.6a2.1 2.1 0 0 1-.6 4.2h-.5a2.7 2.7 0 0 1-2.5-1.9"/><path d="M3 8h10"/></symbol>',
  '<symbol id="i-comment" viewBox="0 0 16 16"><path d="M3 5.2A1.7 1.7 0 0 1 4.7 3.5h6.6A1.7 1.7 0 0 1 13 5.2v3.1a1.7 1.7 0 0 1-1.7 1.7H7.8L5 12.4V10H4.7A1.7 1.7 0 0 1 3 8.3z"/></symbol>',
  '<symbol id="i-note" viewBox="0 0 16 16"><path d="M3.5 4.5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v4.6L9.1 12.5H4.5a1 1 0 0 1-1-1z"/><path d="M12.5 9.1H9.1v3.4"/></symbol>',
  '<symbol id="i-text-box" viewBox="0 0 16 16"><rect x="3" y="4" width="10" height="8" rx="1.5"/><path d="M6.3 6.6h3.4"/><path d="M8 6.6v3"/></symbol>',
  '<symbol id="i-refresh" viewBox="0 0 16 16"><path d="M13 8a5 5 0 1 1-1.6-3.7"/><path d="M13.2 3.2v2.6h-2.6"/></symbol>',
  '<symbol id="i-info" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5"/><path d="M8 7.3v3.4"/><path d="M8 5.1h.01"/></symbol>',
  '<symbol id="i-check" viewBox="0 0 16 16"><path d="M3.5 8.6 6.4 11.5 12.5 4.8"/></symbol>',
  '<symbol id="i-x" viewBox="0 0 16 16"><path d="M4.2 4.2l7.6 7.6"/><path d="M11.8 4.2l-7.6 7.6"/></symbol>',
  '<symbol id="i-pencil" viewBox="0 0 16 16"><path d="M9.9 3.5a1.7 1.7 0 0 1 2.4 0l.2.2a1.7 1.7 0 0 1 0 2.4L5.8 12.8 3.2 13.5l.7-2.6z"/></symbol>',
  '<symbol id="i-download" viewBox="0 0 16 16"><path d="M8 3v6.4"/><path d="M5.4 7 8 9.6 10.6 7"/><path d="M3.5 12.5h9"/></symbol>',
  '<symbol id="i-mic" viewBox="0 0 16 16"><rect x="6" y="2.5" width="4" height="7" rx="2"/><path d="M4 7.8a4 4 0 0 0 8 0"/><path d="M8 11.8v1.7"/></symbol>',
  "</svg>",
].join("");

// The native view inherits the live Control UI theme through its shadow host.
export const REVIEW_STYLES = [
  `
:host {
  display: block;
  width: 100%;
  min-width: 0;
  height: 100%;
  min-height: 0;
  overflow: auto;
  container-type: inline-size;
  --surface: var(--bg);
  --elevated: var(--bg-elevated);
  --accent-fill: var(--primary);
  --accent-fg: var(--primary-foreground);
  --font-mono: var(--mono);
}
.openreview {
  /*
   * Interactive edges and accent ink follow the active theme's own text and
   * accent tokens, so the baked palette and the native host theme both keep
   * control edges at 3:1 (WCAG 1.4.11) and accent ink at 4.5:1 on its tint.
   */
  --control-border: color-mix(in oklab, var(--text) 65%, var(--surface));
  --control-border-hover: color-mix(in oklab, var(--text) 88%, var(--surface));
  --accent-text: color-mix(in oklab, var(--accent) 80%, var(--text-strong));
  --text-xs: 11px;
  --text-sm: 12px;
  --text-md: 14px;
  --text-lg: 16px;
  --hover-tint: color-mix(in srgb, var(--text) 7%, transparent);
  --active-tint: color-mix(in srgb, var(--text) 12%, transparent);
  --field-bg: color-mix(in srgb, var(--text) 3%, var(--surface));
  --accent-subtle: color-mix(in srgb, var(--accent) 10%, transparent);
  --ok-subtle: color-mix(in srgb, var(--ok) 10%, transparent);
  --warn-subtle: color-mix(in srgb, var(--warn) 12%, transparent);
  --danger-subtle: color-mix(in srgb, var(--danger) 10%, transparent);
  --info-subtle: color-mix(in srgb, var(--info) 10%, transparent);
  --accent-fill-hover: color-mix(in srgb, var(--accent-fill) 86%, #000);
  --selection-bg: #5a7593;
  --selection-fg: #ffffff;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.openreview {
  height: 100%;
  margin: 0;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  font: 400 var(--text-md)/1.55 var(--font-body);
  letter-spacing: -0.01em;
  background: var(--surface);
  color: var(--text);
}
::selection { background: var(--selection-bg); color: var(--selection-fg); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
* { scrollbar-width: thin; scrollbar-color: var(--scrollbar-thumb) transparent; }
*::-webkit-scrollbar { width: var(--scrollbar-size); height: var(--scrollbar-size); }
*::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb-inset);
  border: 3px solid transparent;
  border-radius: var(--radius-full);
  background-clip: content-box;
}
*::-webkit-scrollbar-thumb:hover { background: var(--scrollbar-thumb-hover); background-clip: content-box; }
.sprite { position: absolute; width: 0; height: 0; overflow: hidden; }
.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}
`,
  `
.app-header {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border-bottom: 1px solid var(--border);
}
.app-header h1 {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: 500;
  color: var(--text-strong);
}
.app-status {
  margin: 0;
  min-height: 1.2em;
  font-size: var(--text-sm);
  color: var(--muted-strong);
}
.noscript {
  margin: 0;
  padding: var(--space-3) var(--space-4);
  font-size: var(--text-sm);
  color: var(--warn);
  background: var(--warn-subtle);
}
.app-shell {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr) 340px;
  grid-template-areas: "docs editor remarks";
  min-height: 0;
}
.pane { min-width: 0; min-height: 0; overflow: auto; }
.pane-docs {
  grid-area: docs;
  padding: var(--space-3);
  border-right: 1px solid var(--border);
}
.pane-editor {
  grid-area: editor;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: var(--space-3) var(--space-4);
}
.pane-remarks {
  grid-area: remarks;
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  padding: var(--space-3) var(--space-4);
  border-left: 1px solid var(--border);
}
.pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}
.pane-head h2 {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-strong);
}
.pane-meta {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--muted);
}
.region { min-width: 0; }
.region-note {
  margin: var(--space-2) 0;
  font-size: var(--text-sm);
  color: var(--muted);
}
.region-center { margin-top: var(--space-6); }
.region-error {
  margin: var(--space-2) 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid color-mix(in srgb, var(--danger) 45%, var(--border));
  border-radius: var(--radius-sm);
  background: var(--danger-subtle);
  font-size: var(--text-sm);
}
.region-error .error-text { margin: 0 0 var(--space-2); color: var(--danger); }
.region-fill { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.review-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.doc-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--border);
}
.doc-identity { min-width: 0; }
.doc-identity h2 {
  margin: 0 0 2px;
  font-size: var(--text-lg);
  font-weight: 500;
  color: var(--text-strong);
  overflow-wrap: anywhere;
}
.doc-meta {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin: 0;
  font-size: var(--text-sm);
  color: var(--muted);
}
.mono { font-family: var(--font-mono); font-size: var(--text-xs); }
button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  font: inherit;
  color: var(--text-strong);
  background: transparent;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition:
    background 75ms ease,
    border-color 75ms ease,
    color 75ms ease;
}
button:hover:not(:disabled) { background: var(--hover-tint); border-color: var(--control-border-hover); }
button:active:not(:disabled) { background: var(--active-tint); }
button:disabled { opacity: 0.5; cursor: not-allowed; }
.icon {
  flex: none;
  width: 16px;
  height: 16px;
  stroke: currentColor;
  stroke-width: 1.5;
  fill: none;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.icon-btn {
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  color: var(--muted-strong);
}
.icon-btn:hover:not(:disabled) { color: var(--text-strong); }
.btn-primary {
  padding: 6px 12px;
  font-weight: 500;
  color: var(--accent-fg);
  background: var(--accent-fill);
  border-color: transparent;
}
.btn-primary:hover:not(:disabled) { background: var(--accent-fill-hover); border-color: transparent; }
.doc-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.doc-item {
  text-decoration: none;
  color: inherit;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  width: 100%;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  text-align: left;
}
.doc-item:hover { background: var(--hover-tint); }
.doc-item[aria-current="true"] { background: var(--accent-subtle); }
.doc-item[aria-current="true"] .doc-name { font-weight: 500; color: var(--text-strong); }
.doc-name {
  max-width: 100%;
  overflow: hidden;
  font-size: var(--text-md);
  color: var(--text);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.doc-item-meta { font-size: var(--text-xs); color: var(--muted); }
.doc-item-meta.has-open { color: var(--warn); }
.ingest {
  display: flex;
  gap: var(--space-1);
  margin: 0 0 var(--space-2);
}
.ingest input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: var(--text-sm);
  padding: 4px 8px;
  color: var(--text-strong);
  background: var(--field-bg);
  border: 1px solid var(--control-border);
  border-radius: var(--radius-sm);
}
.ingest input::placeholder { color: var(--muted); opacity: 1; }
.ingest button { flex: none; padding: 4px 8px; font-size: var(--text-sm); }
.ingest-error { margin: 0 0 var(--space-2); }
`,
  `
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  padding: var(--space-2) 0;
}
.tool { padding: 4px 8px; font-size: var(--text-sm); color: var(--text); }
.tool[aria-pressed="true"] {
  color: var(--accent-text);
  background: var(--accent-subtle);
  border-color: var(--accent);
}
.editor { display: flex; flex: 1; min-height: 0; padding-bottom: var(--space-3); }
.doc-text {
  flex: 1;
  min-height: 140px;
  padding: var(--space-4);
  overflow: auto;
  font-size: var(--text-md);
  line-height: 1.7;
  color: var(--text);
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.doc-text[hidden] { display: none; }
.view-switch { display: flex; flex: none; gap: var(--space-1); }
.view-switch button { padding: 3px 10px; font-size: var(--text-sm); color: var(--muted-strong); }
.view-switch button[aria-pressed="true"] {
  font-weight: 500;
  color: var(--accent-text);
  background: var(--accent-subtle);
  border-color: var(--accent);
}
.doc-pages {
  flex: 1;
  min-height: 140px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3);
  overflow: auto;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.pdf-page {
  position: relative;
  flex: none;
  width: 100%;
  max-width: 900px;
  margin: 0;
  background: var(--elevated);
  border: 1px solid var(--border);
}
.pdf-page img { display: block; width: 100%; height: 100%; user-select: none; }
.pdf-page-note {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-3);
  font-size: var(--text-sm);
  color: var(--muted);
  text-align: center;
}
.pdf-page[data-state="error"] .pdf-page-note { color: var(--danger); }
.pdf-page[data-state="ready"] .pdf-page-note { display: none; }
.pdf-page-note button { padding: 3px 8px; font-size: var(--text-sm); }
.pdf-rect {
  position: absolute;
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--accent) 70%, transparent);
}
.pdf-rect.mark-highlight { background: color-mix(in srgb, var(--warn) 32%, transparent); box-shadow: none; }
.mark { border-radius: 2px; color: inherit; background: transparent; }
.mark-highlight { background: color-mix(in srgb, var(--warn) 24%, transparent); }
.mark-underline { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 3px; text-decoration-color: var(--info); }
.mark-strikethrough { text-decoration: line-through; text-decoration-thickness: 2px; text-decoration-color: var(--danger); }
.mark-comment { text-decoration: underline dotted; text-decoration-thickness: 2px; text-underline-offset: 3px; text-decoration-color: var(--accent); }
.mark-note { border-bottom: 2px dashed color-mix(in srgb, var(--accent) 60%, transparent); }
.mark-text-box { outline: 1px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 2px; }
.composer {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) 0;
  border-top: 1px solid var(--border);
}
.selection {
  margin: 0;
  overflow: hidden;
  font-size: var(--text-sm);
  color: var(--muted-strong);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.selection b { font-weight: 500; color: var(--text-strong); }
.composer-fields {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: var(--space-2);
}
.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: var(--text-xs);
  color: var(--muted);
}
.field input,
.field textarea,
.edit-form textarea {
  font: inherit;
  font-size: var(--text-md);
  padding: 6px 8px;
  color: var(--text-strong);
  background: var(--field-bg);
  border: 1px solid var(--control-border);
  border-radius: var(--radius-sm);
}
.field textarea { resize: vertical; }
.field input::placeholder,
.field textarea::placeholder { color: var(--muted); opacity: 1; }
.composer-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
}
.field-error {
  flex: 1;
  margin: 0;
  font-size: var(--text-sm);
  color: var(--danger);
}
.field-error:empty { display: none; }
.doc-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: var(--space-3);
  border-top: 1px solid var(--border);
}
#revision-history { overflow: auto; max-height: 24vh; overflow-wrap: anywhere; }
#revision-history pre { white-space: pre-wrap; }
.actions-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.export { display: flex; align-items: center; gap: var(--space-1); margin-left: auto; }
.export-label { font-size: var(--text-xs); color: var(--muted); }
.export button { font-size: var(--text-sm); }
.action-note { margin: 0; font-size: var(--text-sm); color: var(--muted-strong); }
.action-error { color: var(--danger); }
.action-error:empty { display: none; }
.live-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--border);
}
.live-toggle {
  padding: 6px 12px;
  font-weight: 500;
  color: var(--accent-fg);
  background: var(--accent-fill);
  border-color: transparent;
}
.live-toggle:hover:not(:disabled) { background: var(--accent-fill-hover); border-color: transparent; }
.live-toggle[aria-pressed="true"] {
  color: var(--danger);
  background: var(--danger-subtle);
  border-color: color-mix(in srgb, var(--danger) 70%, transparent);
}
.live-toggle[aria-pressed="true"]:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 18%, transparent);
  border-color: var(--danger);
}
.rec-dot { flex: none; width: 8px; height: 8px; border-radius: var(--radius-full); background: currentColor; }
.live-bar[data-phase="listening"] .live-toggle[aria-pressed="true"] .rec-dot {
  animation: rec-pulse 1.4s ease-in-out infinite;
}
@keyframes rec-pulse { 50% { opacity: 0.35; } }
.live-mark { font-size: var(--text-sm); color: var(--text); }
.live-mark[aria-pressed="true"] {
  color: var(--accent-text);
  background: var(--accent-subtle);
  border-color: var(--accent);
}
.live-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--text-sm);
  color: var(--muted-strong);
}
.live-meter { display: none; flex: none; align-items: flex-end; gap: 2px; height: 14px; }
.live-bar[data-phase="listening"] .live-meter { display: inline-flex; }
.live-meter i { width: 3px; height: 3px; border-radius: 1px; background: var(--control-border); transition: height 75ms ease; }
.live-meter i { background: var(--ok); }
.live-bar[data-phase="listening"] .live-state { color: var(--text-strong); }
.live-target {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  font-size: var(--text-sm);
  color: var(--muted-strong);
}
.live-target-label {
  min-width: 0;
  overflow: hidden;
  color: var(--text-strong);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.live-general { flex: none; padding: 2px 8px; font-size: var(--text-xs); color: var(--muted-strong); }
.live-interim,
.live-error {
  flex-basis: 100%;
  margin: 0;
  font-size: var(--text-sm);
}
.live-interim {
  overflow: hidden;
  font-style: italic;
  color: var(--muted-strong);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.live-error { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); color: var(--danger); }
.live-error .error-text { flex: 1; min-width: 12ch; margin: 0; }
.live-error button { padding: 3px 8px; font-size: var(--text-sm); }
.mark[data-target] { outline: 2px solid var(--accent); outline-offset: 1px; }
.mark[data-live] { position: relative; }
.mark[data-live]::after {
  content: attr(data-live);
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 2;
  width: max-content;
  max-width: min(420px, 70cqi);
  padding: 4px 8px;
  font-size: var(--text-sm);
  font-style: italic;
  line-height: 1.4;
  white-space: normal;
  color: var(--text-strong);
  background: var(--elevated);
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-md);
  pointer-events: none;
}
`,
  `
.remark-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.remark {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: var(--space-2) var(--space-3);
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.remark:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.remark[aria-busy="true"] { opacity: 0.6; }
.remark-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  font-size: var(--text-xs);
  color: var(--muted);
}
.origin {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 500;
  color: var(--muted-strong);
}
.origin::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: var(--radius-full);
  background: currentColor;
}
.origin-agent { color: var(--info); }
.remark-tool { font-weight: 500; color: var(--text-strong); }
.remark-spoken {
  padding: 0 6px;
  font-weight: 500;
  color: var(--accent-text);
  background: var(--accent-subtle);
  border-radius: var(--radius-full);
}
.remark[data-target="true"] { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.remark-quote {
  margin: 0;
  overflow: hidden;
  font-size: var(--text-sm);
  color: var(--muted-strong);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.remark-interim { margin: 0; font-size: var(--text-sm); font-style: italic; color: var(--muted-strong); }
.remark-time { margin-left: auto; white-space: nowrap; }
.remark-body { margin: 0; font-size: var(--text-md); overflow-wrap: anywhere; }
.remark-proposal { margin: 0; font-size: var(--text-sm); color: var(--muted-strong); overflow-wrap: anywhere; }
.remark-proposal b { font-weight: 500; color: var(--text-strong); }
.triage { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.triage button { padding: 3px 8px; font-size: var(--text-sm); color: var(--muted-strong); }
.triage button[aria-pressed="true"] { font-weight: 500; }
.triage button[aria-pressed="true"][data-triage="accepted"] {
  color: var(--ok);
  background: var(--ok-subtle);
  border-color: color-mix(in srgb, var(--ok) 80%, transparent);
}
.triage button[aria-pressed="true"][data-triage="rejected"] {
  color: var(--danger);
  background: var(--danger-subtle);
  border-color: color-mix(in srgb, var(--danger) 80%, transparent);
}
.triage button[aria-pressed="true"][data-triage="edited"] {
  color: var(--info);
  background: var(--info-subtle);
  border-color: color-mix(in srgb, var(--info) 80%, transparent);
}
.edit-form { display: flex; flex-direction: column; gap: 6px; }
.edit-form textarea { min-height: 64px; resize: vertical; }
.edit-form .row { display: flex; justify-content: flex-end; gap: var(--space-1); }
.verdict { display: flex; flex-direction: column; gap: var(--space-2); }
.verdict-latest { margin: 0; font-size: var(--text-sm); color: var(--muted-strong); }
.verdict-latest .decision { font-weight: 500; }
.toned-ok { color: var(--ok); }
.toned-warn { color: var(--warn); }
.toned-danger { color: var(--danger); }
.toned-muted { color: var(--muted-strong); }
.decisions { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.decisions button { font-size: var(--text-sm); color: var(--muted-strong); }
.decisions button[aria-pressed="true"] {
  font-weight: 500;
  color: var(--accent-text);
  background: var(--accent-subtle);
  border-color: var(--accent);
}
.ack { display: flex; align-items: flex-start; gap: 8px; font-size: var(--text-sm); color: var(--text); }
.ack input { flex: none; width: 14px; height: 14px; margin-top: 2px; accent-color: var(--accent); }
#verdict-record { align-self: flex-start; }
.info-popover {
  position: fixed;
  z-index: 40;
  max-width: 300px;
  padding: var(--space-2) var(--space-3);
  font-size: var(--text-sm);
  color: var(--text);
  background: var(--elevated);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-md);
}
@container (max-width: 1180px) {
  .app-shell {
    grid-template-columns: 240px minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) minmax(0, 45%);
    grid-template-areas: "docs editor" "docs remarks";
  }
  .pane-remarks { flex-direction: row; gap: var(--space-4); }
  .pane-remarks > .region { flex: 1; min-width: 0; }
}
@container (max-width: 760px) {
  .openreview { display: block; }
  .app-shell { display: block; }
  .pane { overflow: visible; }
  .pane-docs { border-right: 0; }
  .pane-editor { overflow: visible; }
  .pane-editor,
  .pane-remarks { border-top: 1px solid var(--border); }
  .doc-list { max-height: 220px; overflow: auto; }
  .doc-text,
  .doc-pages { max-height: 55vh; }
  .pane-remarks { flex-direction: column; gap: var(--space-4); }
  .composer-fields { grid-template-columns: minmax(0, 1fr); }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; animation: none !important; }
}
`,
].join("\n");

export function renderReviewBody(): string {
  const tools = TOOL_WAVE_ONE.map(
    (tool) =>
      '<button type="button" class="tool" data-tool="' +
      tool.id +
      '" aria-pressed="' +
      (tool.id === "highlight" ? "true" : "false") +
      '">' +
      icon(tool.icon) +
      "<span>" +
      tool.label +
      "</span></button>",
  ).join("");
  return `${ICON_SPRITE}
<header class="app-header">
  <h1>OpenReview</h1>
  <p class="app-status" id="app-status" role="status" aria-live="polite"></p>
</header>
<noscript><p class="noscript">This page needs JavaScript. Open it in a browser window where scripts are allowed.</p></noscript>
<div class="app-shell">
  <aside class="pane pane-docs" aria-label="Documents">
    <div class="pane-head">
      <h2 id="documents-heading">Documents</h2>
      <button type="button" id="documents-refresh" class="icon-btn" aria-label="Refresh documents" title="Refresh documents">${icon("i-refresh")}</button>
    </div>
    <form class="ingest" id="ingest-form">
      <label class="visually-hidden" for="ingest-path">File path</label>
      <input id="ingest-path" name="path" type="text" placeholder="File path to review" autocomplete="off" spellcheck="false"/>
      <button type="submit" id="ingest-submit">Ingest</button>
    </form>
    <p class="field-error ingest-error" data-slot="ingest-error" aria-live="assertive"></p>
    <div class="region" data-region="documents" data-state="loading" aria-labelledby="documents-heading" aria-busy="true">
      <p class="region-note" data-slot="loading">Loading documents\u2026</p>
      <p class="region-note" data-slot="empty" hidden>No documents yet. Ingest a file to start a review.</p>
      <div class="region-error" data-slot="error" hidden><p class="error-text"></p><button type="button" data-action="documents-retry">Retry</button></div>
      <div data-slot="ready" hidden><ul class="doc-list" id="documents"></ul></div>
    </div>
  </aside>
  <main class="pane pane-editor">
    <div class="region region-fill" data-region="review" data-state="empty" aria-busy="false">
      <p class="region-note region-center" data-slot="empty">Select a document to start a review.</p>
      <p class="region-note" data-slot="loading" hidden>Loading review\u2026</p>
      <div class="region-error" data-slot="error" hidden><p class="error-text"></p><button type="button" data-action="review-retry">Retry</button></div>
      <div class="review-body" data-slot="ready" hidden>
        <div class="doc-head">
          <div class="doc-identity">
            <h2 data-slot="document-name"></h2>
            <p class="doc-meta">
              <span data-slot="document-format"></span>
              <span aria-hidden="true">\u00b7</span>
              <span class="mono" data-slot="document-revision" title="Current revision"></span>
            </p>
          </div>
          <div class="view-switch" role="group" aria-label="Document view" data-slot="view-switch" hidden>
            <button type="button" data-view="pages" aria-pressed="true">Pages</button>
            <button type="button" data-view="text" aria-pressed="false">Text</button>
          </div>
        </div>
        <div class="live-bar" id="live-bar" role="group" aria-label="Speech" data-mode="manual" data-phase="idle">
          <button type="button" id="live-toggle" class="live-toggle" data-speech aria-pressed="false"><span class="rec-dot" aria-hidden="true"></span><span data-slot="live-toggle-label">Start live review</span></button>
          <button type="button" id="mark-toggle" class="live-mark" data-speech aria-pressed="false">${icon("i-mic")}<span>Mark &amp; speak</span></button>
          <button type="button" class="icon-btn" aria-label="About speech" data-info="speech">${icon("i-info")}</button>
          <span class="live-status"><span class="live-meter" aria-hidden="true"><i></i><i></i><i></i><i></i></span><span class="live-state" data-slot="live-state" role="status" aria-live="polite">Microphone off</span></span>
          <span class="live-target" data-slot="live-target" hidden><span class="live-target-label" data-slot="live-target-label"></span><button type="button" id="live-general" class="live-general" data-speech title="Send what you say next to general notes" hidden>General notes</button></span>
          <p class="live-interim" data-slot="live-interim" hidden></p>
          <div class="live-error" data-slot="live-error" hidden><p class="error-text" role="alert"></p><button type="button" id="live-retry" data-speech hidden>Retry saving</button></div>
        </div>
        <div class="toolbar" role="toolbar" aria-label="Annotation tools">${tools}</div>
        <div class="editor">
          <div class="doc-pages" id="pages" tabindex="0" aria-label="Document pages" hidden></div>
          <div class="doc-text" id="doc" tabindex="0" aria-label="Document text"></div>
          <p class="region-note" data-slot="no-text" hidden>No text preview for this file format. Remarks and the review record stay available.</p>
        </div>
        <div class="composer">
          <p class="selection" data-slot="selection" hidden></p>
          <div class="composer-fields">
            <label class="field" for="remark">Remark
              <textarea id="remark" rows="2" placeholder="What should change?"></textarea>
            </label>
            <label class="field" for="replacement">Replacement
              <input id="replacement" type="text" placeholder="Suggested text (optional)"/>
            </label>
          </div>
          <div class="composer-actions">
            <p class="field-error" data-slot="annotate-error" aria-live="assertive"></p>
            <button type="button" id="annotate">Add remark</button>
          </div>
        </div>
        <footer class="doc-actions">
          <div class="actions-row">
            <button type="button" id="revise" class="btn-primary" aria-describedby="agent-note">Einarbeiten</button>
            <button type="button" id="refresh-review" data-action="refresh-review">Refresh</button>
            <button type="button" id="stop-waiting" data-action="stop-waiting" hidden>Stop auto-refresh</button>
            <button type="button" id="writeback">Write back revision</button>
            <button type="button" class="icon-btn" aria-label="About write-back" data-info="writeback">${icon("i-info")}</button>
            <div class="export" role="group" aria-label="Export review">
              <span class="export-label">Export</span>
              <button type="button" data-export="markdown">Markdown</button>
              <button type="button" data-export="json">JSON</button>
            </div>
          </div>
          <p class="action-note" id="agent-note" data-slot="agent-note" aria-live="polite"></p>
          <details id="revision-history" class="action-note">
            <summary data-slot="revision-note"></summary>
            <div data-slot="history"></div>
          </details>
          <p class="action-note action-error" data-slot="writeback-error" aria-live="assertive"></p>
        </footer>
      </div>
    </div>
  </main>
  <aside class="pane pane-remarks">
    <section class="region" data-region="remarks" data-state="empty" aria-labelledby="remarks-heading" aria-busy="false">
      <div class="pane-head">
        <h2 id="remarks-heading">Remarks</h2>
        <p class="pane-meta" data-slot="remarks-count"></p>
      </div>
      <div class="preannotation" data-slot="preannotation" hidden>
        <p class="action-note" data-slot="preannotation-state" aria-live="polite"></p>
        <button type="button" id="preannotate">Vorschl\u00e4ge erzeugen</button>
      </div>
      <p class="region-note" data-slot="empty">Select a document to review its remarks.</p>
      <p class="region-note" data-slot="loading" hidden>Loading remarks\u2026</p>
      <div class="region-error" data-slot="error" hidden><p class="error-text"></p><button type="button" data-action="remarks-retry">Retry</button></div>
      <div data-slot="ready" hidden><ul class="remark-list" id="annotations"></ul></div>
    </section>
    <section class="region" data-region="verdict" data-state="empty" aria-labelledby="verdict-heading" aria-busy="false">
      <div class="pane-head">
        <h2 id="verdict-heading">Verdict</h2>
        <button type="button" class="icon-btn" aria-label="About verdicts" data-info="verdict">${icon("i-info")}</button>
      </div>
      <p class="region-note" data-slot="empty">Select a document to record a verdict.</p>
      <p class="region-note" data-slot="loading" hidden>Loading verdict\u2026</p>
      <div class="region-error" data-slot="error" hidden><p class="error-text"></p><button type="button" data-action="verdict-retry">Retry</button></div>
      <div class="verdict" data-slot="ready" hidden>
        <p class="verdict-latest" data-slot="verdict-latest"></p>
        <div class="decisions" role="group" aria-label="Verdict decision">
          <button type="button" data-decision="accept" aria-pressed="false">Accept</button>
          <button type="button" data-decision="rework" aria-pressed="false">Rework</button>
          <button type="button" data-decision="reject" aria-pressed="false">Reject</button>
          <button type="button" data-decision="hold" aria-pressed="false">Hold</button>
        </div>
        <label class="field" for="verdict-note">Note
          <input id="verdict-note" type="text" placeholder="Optional note"/>
        </label>
        <label class="ack" data-slot="ack" hidden>
          <input type="checkbox" id="verdict-ack"/>
          <span data-slot="ack-text"></span>
        </label>
        <p class="field-error" data-slot="verdict-error" aria-live="assertive"></p>
        <button type="button" id="verdict-record">Record verdict</button>
      </div>
    </section>
  </aside>
</div>
<div class="info-popover" id="info-popover" role="tooltip" hidden></div>
`;
}
