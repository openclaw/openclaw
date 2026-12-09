import { describe, expect, it } from "vitest";
import { normalizeTlsFingerprint, parseHostForAddressChecks } from "./client-address-utils.js";

const CANONICAL_FINGERPRINT = "ab".repeat(32);
const COLON_FINGERPRINT = CANONICAL_FINGERPRINT.match(/.{2}/gu)?.join(":") ?? "";

it("checks long interior dot runs in hostnames promptly", () => {
  const hostname = `a${".".repeat(100_000)}b`;
  const started = performance.now();
  const parsed = parseHostForAddressChecks(hostname);
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(parsed).toEqual({ isLocalhost: false, unbracketedHost: hostname });
  expect(parseHostForAddressChecks(" LOCALHOST... ")).toEqual({
    isLocalhost: true,
    unbracketedHost: "localhost",
  });
});

describe("TLS fingerprint normalization", () => {
  it.each([CANONICAL_FINGERPRINT.toUpperCase(), `ShA256:${COLON_FINGERPRINT.toUpperCase()}`])(
    "canonicalizes %s",
    (fingerprint) => {
      expect(normalizeTlsFingerprint(fingerprint)).toBe(CANONICAL_FINGERPRINT);
    },
  );

  it.each([
    "",
    "g".repeat(64),
    `${CANONICAL_FINGERPRINT}:`,
    `sha256:${CANONICAL_FINGERPRINT.slice(2)}`,
  ])("rejects invalid fingerprint %s", (fingerprint) => {
    expect(normalizeTlsFingerprint(fingerprint)).toBe("");
  });
});
