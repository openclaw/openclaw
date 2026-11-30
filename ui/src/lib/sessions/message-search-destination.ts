import { sessionNavigationTarget } from "./route-navigation.ts";
import type { MessageSearchHit } from "./transcript-search.ts";

// Search-result links load with their views, not the startup search capability.
export function messageSearchDestination(
  hit: MessageSearchHit,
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
  // Only the destination pane needs these words; fragments stay out of HTTP requests.
  const hash = hit.role === "assistant" ? `#${new URLSearchParams({ match: hit.query })}` : "";
  return {
    href: target.options.pathname + search + hash,
    options: { pathname: target.options.pathname, search, hash },
  };
}
