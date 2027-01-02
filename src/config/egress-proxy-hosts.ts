import { normalizeExactAllowedHost } from "../secrets/exact-hostname.js";

export function isEgressProxyHostListPath(path: string): boolean {
  return path === "secrets.egressProxy.allowedHosts" || path === "secrets.egressProxy.bypassHosts";
}

export function isExactEgressProxyHost(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  try {
    normalizeExactAllowedHost(value);
    return true;
  } catch {
    return false;
  }
}
