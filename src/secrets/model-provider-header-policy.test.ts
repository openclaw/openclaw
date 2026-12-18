import { describe, expect, it } from "vitest";
import { isLikelySensitiveModelProviderHeaderName } from "./model-provider-header-policy.js";

describe("isLikelySensitiveModelProviderHeaderName", () => {
  it.each([
    "authorization",
    "proxy-authorization",
    "cf-aig-authorization",
    " CF-AIG-AUTHORIZATION ",
    "Ocp-Apim-Subscription-Key",
    "x-api-key",
    "x-portkey-api-key",
    "apikey",
    "x-auth-token",
    "x-client-secret",
    "x-password",
    "x-credential",
  ])("treats %s as credential-bearing", (name) => {
    expect(isLikelySensitiveModelProviderHeaderName(name)).toBe(true);
  });

  it.each(["content-type", "x-request-id", "x-proxy-region", "x-key-id", "", " "])(
    "leaves %s non-sensitive",
    (name) => {
      expect(isLikelySensitiveModelProviderHeaderName(name)).toBe(false);
    },
  );
});
