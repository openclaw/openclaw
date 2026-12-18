import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  buildControlUiFocusPath,
  parseControlUiFocusLocation,
} from "@openclaw/session-url-contract";
import type { RouteLocation } from "@openclaw/uirouter";
import { resolveControlUiDocumentMode } from "./approval-deep-link.ts";
import { hasEmbedderTransport, isRemoteControlUiIngress } from "./remote-ingress.ts";

export function normalizeLegacyTerminalViewLocation(
  location: RouteLocation,
  basePath: string,
): RouteLocation {
  const applicationRoot = basePath ? `${basePath}/` : "/";
  if (location.pathname !== applicationRoot) {
    return location;
  }
  const searchParams = new URLSearchParams(location.search);
  if (searchParams.get("view") !== "terminal") {
    return location;
  }
  searchParams.delete("view");
  const search = searchParams.toString();
  return {
    pathname: buildControlUiFocusPath({ kind: "terminal" }, basePath),
    search: search ? `?${search}` : "",
    hash: location.hash,
  };
}

export function projectApplicationStartup(location: RouteLocation, basePath: string) {
  const applicationLocation = normalizeLegacyTerminalViewLocation(location, basePath);
  const documentMode = resolveControlUiDocumentMode(applicationLocation.pathname, basePath);
  const focusLocation = parseControlUiFocusLocation(applicationLocation, basePath);
  const startsApplicationRouter = documentMode === null && focusLocation === null;
  const remoteIngress = isRemoteControlUiIngress();
  const url = new URL(
    `${location.pathname}${location.search}${location.hash}`,
    "http://openclaw.local",
  );
  const params = new URLSearchParams(url.search);
  const hashParams = new URLSearchParams(url.hash.slice(1));
  return {
    documentMode,
    focusLocation,
    startsApplicationRouter,
    ownsWarmBoot: startsApplicationRouter && !remoteIngress && !hasEmbedderTransport(),
    remoteIngress,
    url,
    params,
    hashParams,
    nextGatewayUrl: remoteIngress
      ? ""
      : (normalizeOptionalString(params.get("gatewayUrl") ?? hashParams.get("gatewayUrl")) ?? ""),
    token: remoteIngress
      ? undefined
      : normalizeOptionalString(hashParams.get("token") ?? params.get("token")),
    bootstrapToken: remoteIngress
      ? undefined
      : normalizeOptionalString(hashParams.get("bootstrapToken")),
  };
}
