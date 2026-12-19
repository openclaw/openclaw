import { describe, expect, it } from "vitest";
import { OcEmitSentinelError, REDACTED_SENTINEL, guardSentinel } from "../../sentinel.js";

describe("sentinel-guard", () => {
  it("guardSentinel passes non-string types", () => {
    expect(() => guardSentinel(42, "oc://X.md")).not.toThrow();
    expect(() => guardSentinel(null, "oc://X.md")).not.toThrow();
    expect(() => guardSentinel(undefined, "oc://X.md")).not.toThrow();
    expect(() => guardSentinel({}, "oc://X.md")).not.toThrow();
  });

  it("guardSentinel throws on substring matches (sentinel embedded in larger string)", () => {
    expect(() => guardSentinel(`prefix${REDACTED_SENTINEL}suffix`, "oc://X.md")).toThrow(
      OcEmitSentinelError,
    );
  });
});
