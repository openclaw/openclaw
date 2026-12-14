import { collectMattermostCallbackPaths } from "./mattermost/callback-host.js";

export function resolveMattermostGatewayAuthBypassPaths(params: {
  cfg: { channels?: Record<string, unknown> };
}): string[] {
  return collectMattermostCallbackPaths(params.cfg.channels?.mattermost).filter((path) =>
    path.startsWith("/api/channels/mattermost/"),
  );
}
