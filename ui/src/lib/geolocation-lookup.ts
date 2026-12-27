import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { pruneMapToMaxSize } from "../../../src/infra/map-size.ts";
import {
  fetchGatewayContextResource,
  readAvatarGatewayContext,
  registerAvatarGatewayReset,
} from "./identity-avatar-context.ts";
import { resolveUiTimeoutMs } from "./ui-timeouts.ts";

export type ClientGeolocation = {
  city?: string;
  region?: string;
  country?: string;
  attribution?: { text: string; url: string };
};

type ClientGeolocationResult =
  | { status: "located"; location: ClientGeolocation }
  | { status: "absent" }
  | { status: "unavailable" };

const LOOKUP_TIMEOUT_MS = 15_000;
const LOOKUP_CACHE_MAX_ENTRIES = 256;

const lookupCache = new Map<string, Promise<ClientGeolocationResult>>();

registerAvatarGatewayReset(() => lookupCache.clear());

function readLocation(payload: unknown): ClientGeolocationResult {
  const record = asOptionalRecord(payload);
  if (record?.found !== true) {
    return { status: "absent" };
  }
  const attribution = asOptionalRecord(record.attribution);
  const attributionText = readNonBlankString(attribution?.text);
  const attributionUrl = readNonBlankString(attribution?.url);
  const city = readNonBlankString(record.city);
  const region = readNonBlankString(record.region);
  const country = readNonBlankString(record.country);
  const location: ClientGeolocation = {
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(country ? { country } : {}),
    ...(attributionText && attributionUrl
      ? { attribution: { text: attributionText, url: attributionUrl } }
      : {}),
  };
  return Object.keys(location).length > 0 ? { status: "located", location } : { status: "absent" };
}

async function requestGeolocation(ip: string): Promise<ClientGeolocationResult> {
  const { origin } = readAvatarGatewayContext();
  try {
    const response = await fetchGatewayContextResource(
      `${origin ?? ""}/plugins/geolocation/lookup?ip=${encodeURIComponent(ip)}`,
      resolveUiTimeoutMs("ui.geolocation.lookup", LOOKUP_TIMEOUT_MS),
    );
    return response.ok ? readLocation(await response.json()) : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export function lookupClientGeolocation(ip: string): Promise<ClientGeolocationResult> {
  const cached = lookupCache.get(ip);
  if (cached) {
    return cached;
  }
  const pending = requestGeolocation(ip).then((result) => {
    if (result.status === "unavailable" && lookupCache.get(ip) === pending) {
      lookupCache.delete(ip);
    }
    return result;
  });
  pruneMapToMaxSize(lookupCache, LOOKUP_CACHE_MAX_ENTRIES - 1);
  lookupCache.set(ip, pending);
  return pending;
}
