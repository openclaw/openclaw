import { isIncognitoSessionKey } from "../../../src/shared/incognito-session-key.js";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import type { ConnectPlan, GatewayBrowserClientOptions } from "./gateway-connect-plan.ts";

type Target = ConnectPlan["params"]["modelCatalog"];

export function eligibleHelloTarget(target: Target): boolean {
  if (target) {
    return !("shortId" in target) && !isIncognitoSessionKey(target.sessionKey);
  }
  const route = sessionRefFromPath(globalThis.location?.pathname ?? "");
  return (
    route?.kind === "main" ||
    (route?.kind === "literal" && !isIncognitoSessionKey(route.sessionKey))
  );
}

export function helloStorageKey(digest: Uint8Array) {
  return "openclaw.control.helloFeatures.v1:" + encodeHelloDigest(digest);
}

export function encodeHelloDigest(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");
}

export async function restoreHelloCatalog(
  options: GatewayBrowserClientOptions,
  params: ConnectPlan["params"],
) {
  try {
    if (eligibleHelloTarget(params.modelCatalog)) {
      const bytes = new TextEncoder().encode(
        JSON.stringify([location.origin, new URL(options.url).href]),
      );
      const key = helloStorageKey(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
      const raw = getSafeLocalStorage()?.getItem(key);
      if (raw && raw.length <= 64 * 1024) {
        const { GatewayHelloFeatureCatalog } = await import("./gateway-hello-feature-catalog.ts");
        return GatewayHelloFeatureCatalog.open(options, params, raw);
      }
    }
  } catch {}
  return undefined;
}
