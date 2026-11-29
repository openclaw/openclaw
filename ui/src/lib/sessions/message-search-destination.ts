import type { SessionsSearchHit } from "../../../../packages/gateway-protocol/src/index.js";
import {
  SESSION_MESSAGE_PARAM,
  SESSION_TRANSCRIPT_PARAM,
  sessionNavigationTarget,
} from "./route-navigation.ts";

// Search-result links load with their views, not the startup search capability.
export function messageSearchDestination(
  hit: SessionsSearchHit,
  scope: { basePath: string; fallbackAgentId: string; mainKey?: string | null },
) {
  const target = sessionNavigationTarget({
    ...scope,
    face: "chat",
    exactKey: true,
    sessionKey: hit.sessionKey,
  });
  const query = new URLSearchParams(target.options.search);
  query.set(SESSION_MESSAGE_PARAM, hit.messageId);
  query.set(SESSION_TRANSCRIPT_PARAM, hit.sessionId);
  const search = "?" + query.toString();
  return {
    href: target.options.pathname + search,
    options: { pathname: target.options.pathname, search },
  };
}
