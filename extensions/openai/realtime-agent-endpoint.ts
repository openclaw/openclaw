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

/** Voice identifiers are opaque to the Gateway and belong to a specific router model. */
export function parseAgentCallsVoices(raw: unknown): Record<string, string[]> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("agentCallsVoices must map model selectors to arrays of voice IDs");
  }
  const catalog: [string, string[]][] = [];
  for (const [model, voices] of Object.entries(raw)) {
    if (
      !Array.isArray(voices) ||
      !voices.every(
        (voice): voice is string =>
          typeof voice === "string" && voice.trim() !== "" && voice === voice.trim(),
      )
    ) {
      throw new Error("agentCallsVoices must list nonempty voice IDs for each model");
    }
    if (new Set(voices.map((voice) => voice.toLowerCase())).size !== voices.length) {
      throw new Error("agentCallsVoices contains ambiguous voice IDs for a model");
    }
    catalog.push([model, voices]);
  }
  return Object.fromEntries(catalog);
}
