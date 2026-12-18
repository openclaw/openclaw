import {
  controlUiStatusSidebarBrand,
  controlUiStatusSidebarContent,
  controlUiStatusSidebarStyles,
} from "../../src/shared/control-ui-status-sidebar.js";

const sidebarBrand = controlUiStatusSidebarBrand.replace(
  /(<g fill="currentColor" transform="[^"]+">).*?(?=<\/g><\/symbol>$)/u,
  '$1<use href="#openclaw-wordmark-letters"/>',
);

export function inlineControlUiStatusSidebar(html: string): string {
  return html
    .replace("/* control-ui-status-sidebar-styles */", controlUiStatusSidebarStyles)
    .replace("<!-- control-ui-status-sidebar-brand -->", sidebarBrand)
    .replaceAll("<!-- control-ui-status-sidebar -->", controlUiStatusSidebarContent);
}
