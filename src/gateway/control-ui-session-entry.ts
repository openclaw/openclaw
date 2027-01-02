import type { IncomingMessage, ServerResponse } from "node:http";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/index.js";
import { isRetryableGatewayStartupUnavailableError } from "../../packages/gateway-protocol/src/startup-unavailable.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { AgentDatabaseAdmissionError } from "../state/agent-database-admission.js";
import type { AgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { parseControlUiSessionReturnPath } from "./control-ui-session-entry-path.js";
import { resolveControlUiSessionPath } from "./control-ui-session-path-resolve.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { authorizeControlUiReadRequestOrReply } from "./http-auth-utils.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { SessionRowProjection } from "./session-row-projection.js";

export async function serveControlUiSessionEntry(
  params: GatewayHttpRequestAuthOptions & {
    req: IncomingMessage;
    res: ServerResponse;
    basePath: string;
    projection?: SessionRowProjection;
    agentDatabaseStartup?: AgentDatabasePreparation;
    serveApp: (path: string, isCurrent?: () => boolean) => Promise<boolean>;
  },
): Promise<true> {
  const { req, res, basePath, projection } = params;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.searchParams.get("path") ?? "";
  const target = parseControlUiSessionReturnPath(path, basePath);
  const probe = url.searchParams.get("probe") === "1";
  if (
    req.method !== "GET" ||
    !target ||
    url.searchParams.getAll("path").length !== 1 ||
    url.searchParams.getAll("probe").length > 1 ||
    [...url.searchParams.keys()].some((key) => key !== "path" && key !== "probe") ||
    (url.searchParams.has("probe") && !probe)
  ) {
    res.statusCode = 404;
    res.end("Not found");
    return true;
  }
  const allowsClientAuth = params.auth.mode === "token" || params.auth.mode === "password";
  const requestAuth = await authorizeControlUiReadRequestOrReply({
    ...params,
    requiredOperatorMethod: "chat.history",
    replyOnFailure: !allowsClientAuth,
  });
  if (!requestAuth) {
    if (allowsClientAuth) {
      if (probe) {
        res.statusCode = 200;
        res.setHeader("X-OpenClaw-Session-Entry-Auth", "client");
        res.end();
      } else {
        await params.serveApp(path);
      }
    }
    return true;
  }
  const client: GatewayClient = {
    connect: {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        version: "internal",
        platform: "web",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
      role: "operator",
      scopes: requestAuth.operatorScopes,
    },
    authenticatedUserProfile: requestAuth.authenticatedUserProfile,
    internal: {
      operatorRoleActor: requestAuth.operatorRoleActor,
      operatorAccessAuthority: requestAuth.operatorAccessAuthority,
    },
  };
  if (projection) {
    prepareGatewayRecipientProfile(client);
  }
  let selected: Awaited<ReturnType<typeof resolveControlUiSessionPath>> = null;
  if (projection) {
    for (;;) {
      let preparation: Promise<void> | undefined;
      try {
        selected = await resolveControlUiSessionPath({ target, projection, client });
        break;
      } catch (error) {
        if (isRetryableGatewayStartupUnavailableError(error)) {
          res.statusCode = 503;
          res.setHeader("Retry-After", "1");
          res.end(probe ? undefined : "Sessions are still loading; retry shortly.");
          return true;
        }
        if (
          !(error instanceof AgentDatabaseAdmissionError) ||
          error.refusal.code !== "agent-database-inspection-pending"
        ) {
          throw error;
        }
        preparation = params.agentDatabaseStartup?.waitForAgentPreparation(error.refusal.agentId, {
          forWrite: false,
          signal: getAsyncWorkSignal(),
        });
        if (!preparation) {
          throw error;
        }
      }
      await preparation;
    }
  }
  if (!selected || !projection) {
    res.statusCode = 403;
    res.end(probe ? undefined : "Session unavailable. Reload the conversation or log in again.");
    return true;
  }
  const isCurrent = selected.isCurrent;
  if (probe) {
    res.statusCode = isCurrent() ? 204 : 403;
    res.end();
  } else {
    res.setHeader("X-OpenClaw-Session-Entry", "1");
    await params.serveApp(path, isCurrent);
  }
  return true;
}
