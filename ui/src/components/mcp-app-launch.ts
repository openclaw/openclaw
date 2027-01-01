import type {
  McpAppDiscoveredEntrypoint,
  McpAppExtensionTarget,
} from "../../../src/shared/mcp-app-extensions.js";
import type { ApplicationGateway } from "../app/gateway.ts";

export type McpAppDisplayModeDetail = {
  sessionKey: string;
  present: (
    owner: Pick<
      import("../pages/chat/chat-pane-mcp-app.ts").ChatPaneMcpAppOwner,
      "state" | "openAppPanel"
    >,
  ) => void;
};

export type McpAppPanelRetirement = (retire: () => void) => () => void;

export const MCP_APP_OPEN_EVENT = "openclaw-mcp-app-open";
export type McpAppOpenDetail = McpAppExtensionTarget & {
  owner: ApplicationGateway["snapshot"]["client"];
  serverName: string;
  entrypoint: McpAppDiscoveredEntrypoint;
  deepLink?: string;
  filePath?: string;
  settings?: boolean;
  quickAction?: boolean;
};

export type McpAppOpenEventDetail = McpAppOpenDetail | McpAppDisplayModeDetail;

export function requestMcpAppOpen(element: HTMLElement, detail: McpAppOpenDetail): boolean {
  return !element.dispatchEvent(
    new CustomEvent<McpAppOpenDetail>(MCP_APP_OPEN_EVENT, {
      detail,
      bubbles: true,
      composed: true,
      cancelable: true,
    }),
  );
}
