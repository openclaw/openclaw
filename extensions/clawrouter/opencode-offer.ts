import type { ClawRouterCapabilityOffer } from "./capability-offers.js";

export const OPEN_CODE_TRANSPORTS = [
  {
    api: "openai-responses",
    capability: "llm.responses",
    format: "openai.responses",
    suffix: "/responses",
  },
  {
    api: "openai-completions",
    capability: "llm.chat",
    format: "openai.chat_completions",
    suffix: "/chat/completions",
  },
  {
    api: "anthropic-messages",
    capability: "llm.messages",
    format: "anthropic.messages",
    suffix: "/v1/messages",
  },
] as const;

/** Select only offers already validated against this credential's catalog origin. */
export function selectOpenCodeProxyOffer(
  providerId: string,
  modelId: string,
  upstream: string,
  capabilities: readonly string[],
  offers: readonly ClawRouterCapabilityOffer[],
) {
  if (
    (providerId !== "opencode" && providerId !== "opencode-go") ||
    !modelId.startsWith(`${providerId}/`) ||
    modelId.length === providerId.length + 1 ||
    !upstream
  ) {
    return undefined;
  }
  for (const transport of OPEN_CODE_TRANSPORTS) {
    if (!capabilities.includes(transport.capability)) {
      continue;
    }
    const eligible = offers.filter(
      (offer) =>
        offer.providerId === providerId &&
        offer.model?.id === modelId &&
        offer.model.upstream === upstream &&
        offer.methods.includes("POST") &&
        offer.requestFormat === transport.format &&
        offer.responseFormat === transport.format &&
        offer.url.endsWith(transport.suffix) &&
        (offer.routeKind === "native" ||
          (offer.routeKind === "unified" && modelId === `${providerId}/${upstream}`)),
    );
    const native = eligible.filter((offer) => offer.routeKind === "native");
    const selected = native.length > 0 ? native : eligible;
    // Multiple distinct endpoint declarations are not ordered routing policy.
    if (selected.length !== 1) {
      if (selected.length > 1) {
        return undefined;
      }
      continue;
    }
    const offer = selected[0]!;
    return {
      providerId,
      modelId,
      upstream,
      api: transport.api,
      endpoint: offer.endpoint,
      url: offer.url,
      routeKind: offer.routeKind,
      baseUrl: offer.url.slice(0, -transport.suffix.length),
    };
  }
  return undefined;
}
