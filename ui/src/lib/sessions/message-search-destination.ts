import type { SessionsSearchHit } from "../../../../packages/gateway-protocol/src/index.js";
import { sessionNavigationTarget } from "./route-navigation.ts";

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
  query.set("message", hit.messageId);
  query.set("transcript", hit.sessionId);
  const search = "?" + query.toString();
  // Keep excerpts and search terms out of copied links.
  const location = new URLSearchParams({ hit: "entry" });
  for (const line of hit.matchLines ?? []) {
    location.append("line", String(line));
  }
  const hash = hit.role === "assistant" ? `#${location}` : "";
  return {
    href: target.options.pathname + search + hash,
    options: { pathname: target.options.pathname, search, hash },
  };
}
