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
  resolveSharedSecretHttpOperatorScopes,
} from "./http-utils.js";
import { ADMIN_SCOPE, authorizeOperatorScopesForRequiredScope } from "./method-scopes.js";
import { forceKillSession } from "./session-force-kill.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";

export async function handleSessionForceKillHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: GatewayHttpRequestAuthOptions,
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
    resolveSharedSecretHttpOperatorScopes(req, requestAuth),
  );
  if (!scopeAuth.allowed) {
    sendMissingScopeForbidden(res, scopeAuth.missingScope);
    return true;
  }
  const requestedAgent = resolveRequestedSessionAgentId(
    cfg,
    sessionKey,
    url.searchParams.get("agentId") ?? undefined,
  );
  if (!requestedAgent.ok) {
    sendInvalidRequest(res, requestedAgent.error.message);
    return true;
  }
  const startedAt = performance.now();
  const result = forceKillSession({ cfg, sessionKey, agentId: requestedAgent.agentId });
  sendJson(res, 200, {
    ok: true,
    sessionKey,
    ...result,
    tookMs: Math.round((performance.now() - startedAt) * 10) / 10,
  });
  return true;
}
