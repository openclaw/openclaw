import { GATEWAY_CLIENT_CAPS } from "../../../../packages/gateway-protocol/src/client-info.js";
import type { HelloOk } from "../../../../packages/gateway-protocol/src/index.js";
import { sha256Base64Url } from "../../../infra/crypto-digest.js";

export function projectHelloFeatures(
  caps: readonly string[] | undefined,
  features: HelloOk["features"],
): HelloOk["features"] {
  const capability = GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG;
  if (!caps?.includes(capability)) {
    return features;
  }
  // Hash the already projected lists. Runtime/plugin or client-specific changes
  // must miss the cache even if the process and software build did not change.
  const catalogRevision = sha256Base64Url(JSON.stringify(features));
  if (caps.includes(`${capability}:${catalogRevision}`)) {
    return { methods: [], events: [], catalogRevision, catalogUnchanged: true };
  }
  return { ...features, catalogRevision };
}
