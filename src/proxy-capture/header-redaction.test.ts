/** Canonical debug-proxy capture header redaction. */
import { Headers as UndiciHeaders } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import {
  prepareCaptureRequestHeaders,
  redactCaptureText,
  redactedCaptureHeaders,
} from "./header-redaction.js";

afterEach(() => {
  resetSecretRedactionRegistryForTest();
});

describe("redactedCaptureHeaders", () => {
  it("redacts credential-bearing header names regardless of case", () => {
    const redacted = redactedCaptureHeaders({
      Authorization: "Bearer live-token",
      COOKIE: "session=abc",
      "X-Api-Key": "sk-live",
      "CF-AIG-Authorization": "Bearer synthetic-cloudflare-token",
      "Ocp-Apim-Subscription-Key": "synthetic-subscription-key",
      "content-type": "application/json",
      "x-request-id": "synthetic-request-id",
    });
    expect(redacted).toEqual({
      Authorization: "[REDACTED]",
      COOKIE: "[REDACTED]",
      "X-Api-Key": "[REDACTED]",
      "CF-AIG-Authorization": "[REDACTED]",
      "Ocp-Apim-Subscription-Key": "[REDACTED]",
      "content-type": "application/json",
      "x-request-id": "synthetic-request-id",
    });
  });

  it("redacts a registered secret pasted into an otherwise innocuous header", () => {
    // The name check alone would pass this through; value redaction is what
    // keeps a leaked token out of the capture.
    registerSecretValueForRedaction("super-secret-value");
    const redacted = redactedCaptureHeaders({ "x-trace-note": "ctx super-secret-value end" });
    expect(redacted?.["x-trace-note"]).not.toContain("super-secret-value");
  });

  it("redacts reflected provider gateway credentials without caller-declared names", () => {
    const { headers, contentType, redactShort } = prepareCaptureRequestHeaders({
      "cf-aig-authorization": "Bearer synthetic-cloudflare-token",
      "Ocp-Apim-Subscription-Key": "synthetic-subscription-key",
      "content-type": "application/json",
      "x-request-id": "synthetic-request-id",
    });
    expect(headers).toEqual({
      "cf-aig-authorization": "[REDACTED]",
      "Ocp-Apim-Subscription-Key": "[REDACTED]",
      "content-type": "application/json",
      "x-request-id": "synthetic-request-id",
    });
    expect(contentType).toBe("application/json");
    expect(
      redactCaptureText(
        "echo Bearer synthetic-cloudflare-token synthetic-subscription-key",
        redactShort,
      ),
    ).toBe("echo *** ***");
  });

  it("redacts caller-declared sensitive header names regardless of case", () => {
    const { headers: redacted } = prepareCaptureRequestHeaders(
      {
        "X-Routing-Target": "staging-private-route",
        Accept: "text/plain",
      },
      ["x-routing-target"],
    );
    expect(redacted).toEqual({
      "X-Routing-Target": "[REDACTED]",
      Accept: "text/plain",
    });
  });

  it("flattens node's array-valued headers instead of dropping them", () => {
    // node:http exposes repeated headers as arrays; the standalone proxy feeds
    // those in directly.
    const redacted = redactedCaptureHeaders({
      "set-cookie": ["a=1", "b=2"],
      via: ["1.1 a", "1.1 b"],
    });
    expect(redacted?.["set-cookie"]).toBe("[REDACTED]");
    expect(redacted?.via).toBe("1.1 a, 1.1 b");
  });

  it.each([
    ["global", Headers],
    ["Undici", UndiciHeaders],
  ] as const)("accepts a %s Headers instance", (_name, HeadersConstructor) => {
    const redacted = redactedCaptureHeaders(
      new HeadersConstructor({ authorization: "Bearer x", accept: "text/plain" }),
    );
    expect(redacted?.authorization).toBe("[REDACTED]");
    expect(redacted?.accept).toBe("text/plain");
  });

  it("returns undefined when there are no headers", () => {
    expect(redactedCaptureHeaders(undefined)).toBeUndefined();
  });

  it("treats token-ish name fragments as sensitive", () => {
    const redacted = redactedCaptureHeaders({
      "x-vendor-access-token": "abc",
      "x-session-id": "s-1",
      "accept-language": "en-US",
    });
    expect(redacted).toEqual({
      "x-vendor-access-token": "[REDACTED]",
      "x-session-id": "[REDACTED]",
      "accept-language": "en-US",
    });
  });
});
