import type { IncomingMessage, ServerResponse } from "node:http";
import { getRuntimeConfig } from "../config/io.js";
import { normalizeSessionKeyPreservingOpaquePeerIds } from "../sessions/session-key-utils.js";
import {
  sendInvalidRequest,
  sendJson,
  sendMethodNotAllowed,
  sendMissingScopeForbidden,
} from "./http-common.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import {
  authorizeGatewayHttpRequestOrReply,
  resolveTrustedHttpOperatorScopes,
} from "./http-utils.js";
import { ADMIN_SCOPE, authorizeOperatorScopesForRequiredScope } from "./method-scopes.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  forceKillSession,
  SessionForceKillAccessLostError,
  SessionForceKillReadError,
  type SessionForceKillReceipt,
} from "./session-force-kill.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";

export async function handleSessionForceKillHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: GatewayHttpRequestAuthOptions & {
    getGatewayRequestContext?: () => GatewayRequestContext | undefined;
  },
): Promise<boolean> {
  const cfg = opts.cfg ?? getRuntimeConfig();
  const url = new URL(req.url ?? "/", "http://localhost");
  const match = url.pathname.match(/^\/sessions\/([^/]+)\/force-kill$/);
  if (!match) {
    return false;
  }
  let sessionKey: string;
  try {
    sessionKey = normalizeSessionKeyPreservingOpaquePeerIds(decodeURIComponent(match[1] ?? ""));
  } catch {
    sendInvalidRequest(res, "invalid session key");
    return true;
  }
  if (!sessionKey) {
    sendInvalidRequest(res, "invalid session key");
    return true;
  }
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, "POST");
    return true;
  }
  const requestAuth = await authorizeGatewayHttpRequestOrReply({
    ...opts,
    req,
    res,
    cfg,
    trustedProxies: opts.trustedProxies ?? cfg.gateway?.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
  });
  if (!requestAuth) {
    return true;
  }
  const scopeAuth = authorizeOperatorScopesForRequiredScope(
    ADMIN_SCOPE,
    resolveTrustedHttpOperatorScopes(req, requestAuth),
  );
  if (!scopeAuth.allowed) {
    sendMissingScopeForbidden(res, scopeAuth.missingScope);
    return true;
  }
  const requestedAgent = resolveRequestedSessionAgentId(
    cfg,
    sessionKey,
    url.searchParams.get("agentId") ?? undefined,
    "read",
  );
  if (!requestedAgent.ok) {
    sendInvalidRequest(res, requestedAgent.error.message);
    return true;
  }
  const context = opts.getGatewayRequestContext?.();
  if (!context) {
    sendJson(res, 503, {
      ok: false,
      error: { type: "unavailable", message: "The Gateway is still starting. Try again." },
    });
    return true;
  }
  let result: SessionForceKillReceipt;
  try {
    ({ receipt: result } = await forceKillSession({
      context,
      sessionKey,
      agentId: requestedAgent.agentId,
      assertCurrent: () => {
        if (requestAuth.hasCurrentClientAuthority?.() === false) {
          throw new SessionForceKillAccessLostError();
        }
      },
    }));
  } catch (error) {
    if (error instanceof SessionForceKillAccessLostError) {
      sendJson(res, 403, {
        ok: false,
        error: { type: "forbidden", message: error.message },
      });
      return true;
    }
    if (error instanceof SessionForceKillReadError) {
      sendJson(res, 503, { ok: false, error: { type: "unavailable", message: error.message } });
      return true;
    }
    throw error;
  }
  if (!result.found) {
    sendJson(res, 404, {
      ok: false,
      error: {
        type: "not_found",
        message: `No session ${result.sessionKey} is running on this Gateway.`,
      },
    });
    return true;
  }
  sendJson(res, 200, { ok: true, ...result });
  return true;
}
