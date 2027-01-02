import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export function findMcpStrictScopeIssue(server: Record<string, unknown>): string | undefined {
  const oauth = isRecord(server.oauth) ? server.oauth : undefined;
  if (oauth?.strictScope === undefined || oauth.strictScope === false) {
    return undefined;
  }
  if (oauth.strictScope !== true) {
    return "oauth.strictScope must be true or false";
  }
  if (server.command !== undefined || server.transport === "stdio") {
    return 'oauth.strictScope cannot be combined with a command or "stdio" transport';
  }
  if (!normalizeOptionalString(server.url)) {
    return "oauth.strictScope requires an HTTP server URL";
  }
  if (server.auth !== "oauth") {
    return 'oauth.strictScope requires auth: "oauth"';
  }
  if (oauth.authProfileId !== undefined) {
    return "oauth.strictScope cannot be used with oauth.authProfileId; limit the scopes of the auth profile's own sign-in instead";
  }
  if (!normalizeOptionalString(oauth.scope)) {
    return "oauth.strictScope requires oauth.scope to list every allowed scope";
  }
  return undefined;
}
