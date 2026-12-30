import { X509Certificate } from "node:crypto";
import tls from "node:tls";
import { describe, expect, it } from "vitest";
import { buildTrustedCertificates } from "./proxy-server.js";

describe("buildTrustedCertificates", () => {
  it("deduplicates DER-identical certificates with different PEM wrapping (#235588)", () => {
    const sample = tls.rootCertificates[0];
    expect(sample).toBeTruthy();

    const body = sample
      .split(/\r?\n/)
      .filter((line) => !line.startsWith("-----"))
      .join("");
    const rewrapped72 = [
      "-----BEGIN CERTIFICATE-----",
      ...(body.match(/.{1,72}/g) ?? []),
      "-----END CERTIFICATE-----",
    ].join("\n");
    const rewrapped64 = [
      "-----BEGIN CERTIFICATE-----",
      ...(body.match(/.{1,64}/g) ?? []),
      "-----END CERTIFICATE-----",
    ].join("\n");

    const caPem = tls.rootCertificates[1] ?? sample;
    const deduped = buildTrustedCertificates(caPem, [rewrapped72, rewrapped64, caPem]);
    const fingerprints = deduped.map((pem) => new X509Certificate(pem).fingerprint256);

    expect(new Set(fingerprints).size).toBe(fingerprints.length);
    expect(deduped).toEqual(caPem === sample ? [caPem] : [caPem, rewrapped72]);
  });

  it("deduplicates across Node bundled and default root certificates", () => {
    const caPem = tls.rootCertificates[0];
    const deduped = buildTrustedCertificates(caPem, [
      ...tls.getCACertificates("bundled"),
      ...tls.getCACertificates("default"),
    ]);
    const fingerprints = deduped.map((pem) => new X509Certificate(pem).fingerprint256);

    expect(new Set(fingerprints).size).toBe(fingerprints.length);
    expect(deduped[0]).toBe(caPem);
  });
});
