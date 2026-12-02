import { createHash } from "node:crypto";
import type { Model, ModelRequestHeaders } from "../llm/types.js";
import { looksLikeSecretSentinel } from "../secrets/sentinel.js";
import { isNonSecretApiKeyMarker } from "./model-auth-markers.js";
import { getModelProviderRequestTransport } from "./provider-request-config.js";

/** Correlate responses only when one known key accounts for authentication on the wire. */
export function getProviderRequestCredentialDigest(
  model: Model,
  key: string | undefined,
  headers?: ModelRequestHeaders,
): string | undefined {
  if (!key || looksLikeSecretSentinel(key) || isNonSecretApiKeyMarker(key)) {
    return undefined;
  }
  const transport = getModelProviderRequestTransport(model);
  if (transport?.auth && transport.auth.mode !== "provider-default") {
    return undefined;
  }
  for (const source of [model.headers, transport?.headers, headers]) {
    for (const [name, value] of Object.entries(source ?? {})) {
      switch (name.toLowerCase()) {
        case "authorization":
          if (value !== "Bearer " + key) {
            return undefined;
          }
          break;
        case "api-key":
        case "x-api-key":
        case "x-goog-api-key":
          if (value !== key) {
            return undefined;
          }
          break;
        case "cookie":
          if (value) {
            return undefined;
          }
          break;
      }
    }
  }
  return createHash("sha256")
    .update(JSON.stringify([model.provider, key]))
    .digest("hex");
}
