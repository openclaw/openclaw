import { GATEWAY_CLIENT_CAPS } from "../../../../packages/gateway-protocol/src/client-info.js";
import type { ConnectParams, HelloOk } from "../../../../packages/gateway-protocol/src/index.js";
import { sha256Base64Url } from "../../../infra/crypto-digest.js";

const capability = GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG;
const prefix = `${capability}:`;

export function takeHelloFeatureCatalogOffer(connect: ConnectParams): string | undefined {
  const caps = connect.caps;
  if (!caps?.some((cap) => cap === capability || cap.startsWith(prefix))) {
    return undefined;
  }
  connect.caps = caps.filter((cap) => cap !== capability && !cap.startsWith(prefix));
  if (!caps.includes(capability)) {
    return undefined;
  }
  return caps.find((cap) => cap.startsWith(prefix))?.slice(prefix.length) ?? "";
}

export function projectHelloFeatures(
  offeredRevision: string | undefined,
  features: HelloOk["features"],
): HelloOk["features"] {
  if (offeredRevision === undefined) {
    return features;
  }
  const { methods, events, capabilities } = features;
  const catalogRevision = sha256Base64Url(JSON.stringify([methods, events, capabilities]));
  if (offeredRevision === catalogRevision) {
    return { methods: [], events: [], catalogRevision, catalogUnchanged: true };
  }
  return { methods, events, ...(capabilities ? { capabilities } : {}), catalogRevision };
}
