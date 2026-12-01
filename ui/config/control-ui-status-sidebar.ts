import {
  controlUiStatusSidebarBrand,
  controlUiStatusSidebarContent,
  controlUiStatusSidebarStyles,
} from "../../src/shared/control-ui-status-sidebar.js";

// The app document already embeds the lettering for its mobile recovery header.
const sidebarBrand = controlUiStatusSidebarBrand.replace(
  /(<g fill="currentColor" transform="[^"]+">).*?(?=<\/g><\/symbol>$)/u,
  '$1<use href="#openclaw-wordmark-letters"/>',
);

// Both placeholders must be present even when the entry script or style never loads.
export function inlineControlUiStatusSidebar(html: string): string {
  return html
    .replace("/* control-ui-status-sidebar-styles */", controlUiStatusSidebarStyles)
    .replace("<!-- control-ui-status-sidebar-brand -->", sidebarBrand)
    .replaceAll("<!-- control-ui-status-sidebar -->", controlUiStatusSidebarContent);
}
