import type { ProviderResponseModelEquivalenceContext } from "openclaw/plugin-sdk/provider-model-types";

const DATED_SNAPSHOT_SUFFIX = /^-(?:\d{4}-\d{2}-\d{2}|\d{8})$/u;

export function isResponseModelEquivalent({
  provider,
  requestedModelId,
  responseModelId,
}: ProviderResponseModelEquivalenceContext) {
  if (provider.trim().toLowerCase() !== "requesty") {
    return undefined;
  }
  const requested = requestedModelId.trim();
  const response = responseModelId.trim();
  if (!response) {
    return undefined;
  }
  if (requested === response || requested.endsWith(`/${response}`)) {
    return true;
  }
  const separator = requested.indexOf("/");
  const upstream = separator === -1 ? requested : requested.slice(separator + 1);
  return (
    upstream === response ||
    (response.startsWith(upstream) && DATED_SNAPSHOT_SUFFIX.test(response.slice(upstream.length)))
  );
}
