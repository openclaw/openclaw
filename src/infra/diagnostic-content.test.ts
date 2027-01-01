import { expect, it } from "vitest";
import { truncateDiagnosticContent } from "./diagnostic-content.js";

const MAX_DIAGNOSTIC_CONTENT_CHARS = 128 * 1024;

it("never splits a surrogate pair when truncating a single field", () => {
  const oversized = `${"x".repeat(MAX_DIAGNOSTIC_CONTENT_CHARS - 1)}🚀tail`;
  const truncated = truncateDiagnosticContent(oversized);
  expect(truncated).toBe("x".repeat(MAX_DIAGNOSTIC_CONTENT_CHARS - 1));
});

it("redacts secret material before bounding so truncation cannot split it", () => {
  const pem =
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAwibble\n-----END RSA PRIVATE KEY-----";
  const truncated = truncateDiagnosticContent(
    `${"x".repeat(MAX_DIAGNOSTIC_CONTENT_CHARS - 64)}${pem}${"y".repeat(200)}`,
  );
  expect(truncated.includes("MIIEowIBAAKCAQEAwibble")).toBe(false);
  expect(truncated.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CONTENT_CHARS);
});
