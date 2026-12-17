import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import type { TlsOptions } from "node:tls";

export function resolvePortalTlsHostname(
  tlsOptions: TlsOptions,
  gatewayOrigins: readonly string[],
  fallbackHost: string,
): string {
  const material = Array.isArray(tlsOptions.cert) ? tlsOptions.cert[0] : tlsOptions.cert;
  if (!material) {
    return fallbackHost;
  }
  const certificate = new X509Certificate(material);
  const candidates: string[] = [];
  for (const origin of gatewayOrigins) {
    const url = URL.parse(origin);
    if (url) {
      candidates.push(url.hostname.replace(/^\[|\]$/gu, ""));
    }
  }
  candidates.push(fallbackHost.replace(/^\[|\]$/gu, ""));
  for (const match of (certificate.subjectAltName ?? "").matchAll(
    /(?:^|, )DNS:([a-z0-9.-]+)(?=, |$)/giu,
  )) {
    if (match[1]) {
      candidates.push(match[1]);
    }
  }
  for (const candidate of candidates) {
    const matches = isIP(candidate)
      ? certificate.checkIP(candidate)
      : certificate.checkHost(candidate, { subject: "never" });
    if (matches) {
      return candidate.includes(":") ? `[${candidate}]` : candidate;
    }
  }
  return fallbackHost;
}
