import { openClawWordmarkSvg } from "./openclaw-wordmark.js";

// These data-free frames can paint before the app, its styles, or even its
// assets are available. Mirror the live rail's fixed items, without profile pins or selection.
function railIcon(name: string, body: string): string {
  return `<span class="status-sidebar__slot" data-status-rail-item="${name}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg></span>`;
}

const rail = [
  '<span class="status-sidebar__slot" data-status-rail-item="agent"><span class="status-sidebar__avatar"></span></span>',
  railIcon(
    "sessions",
    '<path d="M19.95 10.05a7 7 0 011.412 7.872 1 1 0 00-.058.787l.675 2.089a1 1 0 01-1.236 1.168l-2.155-.631a1 1 0 00-.745.06 7 7 0 01-7.793-1.445"/><path d="M2.696 12.708a1 1 0 00-.058-.785 7 7 0 113.518 3.473 1 1 0 00-.744-.061l-2.155.63a1 1 0 01-1.236-1.167z"/>',
  ),
  railIcon(
    "people",
    '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  ),
  railIcon(
    "pages",
    '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  ),
  railIcon("search", '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>'),
  railIcon(
    "home",
    '<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
  ),
  railIcon(
    "inbox",
    '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="m5.45 5.11-3.45 6.89v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89a2 2 0 0 0-1.79-1.11h-9.52a2 2 0 0 0-1.79 1.11z"/>',
  ),
  '<span class="status-sidebar__slot" data-status-rail-item="profile"><span class="status-sidebar__avatar"></span></span>',
].join("");

// One document-level symbol lets the runtime clone the decorative markup without duplicate IDs.
export const controlUiStatusSidebarBrand = openClawWordmarkSvg
  .replace(/^<svg[^>]*>/u, '<symbol id="status-sidebar-brand" viewBox="15 12 757 142">')
  .replace("</svg>", "</symbol>")
  .replaceAll("openclaw-wordmark-shell", "status-sidebar-brand-gradient");

export const controlUiStatusSidebarContent = `<div class="status-sidebar__rail">${rail}</div><div class="status-sidebar__panel"><svg class="status-sidebar__brand" viewBox="15 12 757 142" focusable="false"><use href="#status-sidebar-brand"/></svg><div class="status-sidebar__rows">${'<span class="status-sidebar__row"><span></span></span>'.repeat(4)}</div></div>`;

export const controlUiStatusSidebarStyles = `
.status-sidebar {
  --status-sidebar-panel: light-dark(#f4f4f4, #121419);
  --status-sidebar-rail: light-dark(#f0f0f0, #15171c);
  --status-sidebar-ink: light-dark(#353535, #bcbcc0);
  --status-sidebar-muted: light-dark(#5e5e5e, #8e8e97);
  --status-sidebar-rail-ink: light-dark(rgb(53 53 53 / 0.6), rgb(188 188 192 / 0.484));
  --status-sidebar-divider: light-dark(#ededed, #1d1f24);
  display: flex;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  pointer-events: none;
  background: var(--status-sidebar-rail);
}
.status-sidebar__rail {
  box-sizing: border-box;
  display: flex;
  flex: 0 0 52px;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 8px 4px;
  color: var(--status-sidebar-rail-ink);
}
.status-sidebar__slot {
  display: grid;
  flex: none;
  place-items: center;
  width: 36px;
  height: 36px;
}
.status-sidebar__slot svg {
  display: block;
  width: 19px;
  height: 19px;
}
.status-sidebar__slot[data-status-rail-item="search"] {
  margin-block-start: auto;
}
.status-sidebar__slot:is([data-status-rail-item="home"], [data-status-rail-item="inbox"]) {
  opacity: 0.4;
}
.status-sidebar__avatar {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--status-sidebar-muted) 20%, transparent);
}
[data-status-rail-item="profile"] > .status-sidebar__avatar {
  width: 30px;
  height: 30px;
  background: color-mix(in srgb, var(--status-sidebar-muted) 16%, transparent);
}
.status-sidebar__panel {
  box-sizing: border-box;
  flex: 1;
  min-width: 0;
  padding: 12px 8px;
  border-inline-end: 1px solid var(--status-sidebar-divider);
  border-start-start-radius: calc(18px * var(--openclaw-corner-radius-scale, 1));
  border-end-start-radius: calc(18px * var(--openclaw-corner-radius-scale, 1));
  corner-shape: superellipse(1.5);
  box-shadow: inset 1px 0 0 color-mix(in srgb, var(--status-sidebar-ink) 4.5%, transparent);
  background: var(--status-sidebar-panel);
}
.status-sidebar__brand {
  display: block;
  width: auto;
  height: 20px;
  margin-inline-start: 4px;
  color: var(--text-strong, light-dark(#202020, #f4f4f5));
}
.status-sidebar__rows {
  display: grid;
  margin-block-start: 16px;
}
.status-sidebar__row {
  display: flex;
  align-items: center;
  gap: 9px;
  height: 32px;
  padding-inline: 5px 8px;
}
.status-sidebar__row::before {
  content: "";
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--status-sidebar-muted) 12%, transparent);
}
.status-sidebar__row > span {
  width: 68%;
  height: 10px;
  border-radius: 9999px;
  background: color-mix(in srgb, var(--status-sidebar-muted) 10%, transparent);
}
.status-sidebar__row:nth-child(2) > span { width: 50%; }
.status-sidebar__row:nth-child(3) > span { width: 78%; }
.status-sidebar__row:nth-child(4) > span { width: 58%; }
`;
