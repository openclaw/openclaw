import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

/** Caller-safe failure; its message reaches the Control UI as written. */
export class SlackAdminError extends Error {
  constructor(
    readonly code: "INVALID_REQUEST" | "UNAVAILABLE",
    message: string,
  ) {
    super(message);
  }
}

type Params = Record<string, unknown>;
type Handler = (cfg: OpenClawConfig, params: Params) => Promise<unknown>;

/** Administrator methods behind the Slack plugin page. Slack API code loads on first use. */
export function registerSlackAdminMethods(
  api: Pick<OpenClawPluginApi, "registerGatewayMethod" | "logger">,
) {
  const admin = () => import("./admin.js");
  const handlers: Record<string, Handler> = {
    "slack.admin.overview": async (cfg) => (await admin()).describeSlackAccounts(cfg),
    "slack.admin.appScopes": async (cfg, params) =>
      await (await admin()).checkSlackAppScopes(cfg, params),
    "slack.admin.users": async (cfg, params) => await (await admin()).lookupSlackUsers(cfg, params),
    "slack.admin.members": async (cfg, params) =>
      await (await admin()).searchSlackMembers(cfg, params),
    "slack.admin.channels": async (cfg, params) =>
      await (await admin()).lookupSlackChannels(cfg, params),
    "slack.admin.verify": async (_cfg, params) =>
      await (await admin()).verifySlackCredentials(params),
  };
  for (const [method, handler] of Object.entries(handlers)) {
    api.registerGatewayMethod(
      method,
      async (request) => {
        try {
          request.respond(true, await handler(request.context.getRuntimeConfig(), request.params));
        } catch (error) {
          if (error instanceof SlackAdminError) {
            request.respond(false, undefined, { code: error.code, message: error.message });
            return;
          }
          api.logger.error(
            `Slack admin operation failed (${method}): ${error instanceof Error ? error.message : String(error)}`,
          );
          request.respond(false, undefined, {
            code: "UNAVAILABLE",
            message: "Slack operation failed. Check the Gateway logs and try again.",
          });
        }
      },
      { scope: "operator.admin" },
    );
  }
}
