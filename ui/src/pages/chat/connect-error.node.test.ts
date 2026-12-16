// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatConnectError } from "./connect-error.ts";

describe("formatConnectError", () => {
  it.each([
    [
      "formats pairing scope upgrades with the richer contract",
      "pairing required: device is asking for more scopes than currently approved",
      { reason: "scope-upgrade", requestId: "req-123" },
      "gateway pairing required: device is asking for more scopes than currently approved",
    ],
    [
      "formats unapproved devices with the richer contract",
      "pairing required: device is not approved yet",
      { reason: "not-paired" },
      "gateway pairing required: device is not approved yet",
    ],
    [
      "preserves surfaced pending approvals",
      "scope upgrade pending approval (requestId: req-123)",
      { reason: "scope-upgrade", requestId: "req-123" },
      "scope upgrade pending approval (requestId: req-123)",
    ],
  ])("%s", (_name, message, details, expected) => {
    expect(formatConnectError({ message, details: { code: "PAIRING_REQUIRED", ...details } })).toBe(
      expected,
    );
  });
});
