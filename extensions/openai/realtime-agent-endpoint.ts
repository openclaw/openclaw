/** An operator-selected signaling endpoint; the router credential stays at the Gateway. */
export function parseAgentCallsEndpoint(raw: unknown): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const url = typeof raw === "string" ? URL.parse(raw) : null;
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname.endsWith("/")
  ) {
    throw new Error(
      "agentCallsUrl must be an HTTPS calls endpoint without credentials, query, or fragment",
    );
  }
  return url.href;
}
