import { Headers as UndiciHeaders } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { collectRequestHeaderSecretValues } from "../infra/request-header-secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import {
  prepareCaptureRequestHeaders,
  redactCaptureText,
  redactedCaptureHeaders,
} from "./header-redaction.js";
import { attachCaptureRequestSecretValues } from "./request-secret-values.js";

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
    registerSecretValueForRedaction("super-secret-value");
    const redacted = redactedCaptureHeaders({ "x-trace-note": "ctx super-secret-value end" });
    expect(redacted?.["x-trace-note"]).not.toContain("super-secret-value");
  });

  it("redacts reflected provider gateway credentials without caller-declared names", () => {
    const { headers, contentType, redactHeaderValues } = prepareCaptureRequestHeaders({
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
        redactHeaderValues,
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

  it("redacts configured values only in the request that uses them", () => {
    const value = "example-route/α";
    const headers = { "x-route": `Vision::${value}`, Cookie: 'a="mint"; b=v=2' };
    const { redactHeaderValues } = prepareCaptureRequestHeaders(
      attachCaptureRequestSecretValues({ ...headers }, [value]),
      ["x-route"],
    );
    const unattached = prepareCaptureRequestHeaders(headers, ["x-route"]).redactHeaderValues;
    const encoded = [...Buffer.from(value)]
      .map((byte) => "%" + byte.toString(16).padStart(2, "0"))
      .join("");
    for (const form of [
      value,
      `Vision::${value}`,
      encoded,
      encodeURIComponent(encoded),
      encodeURIComponent(encodeURIComponent(encodeURIComponent(encoded))),
      encodeURIComponent(value.replace("-", String.raw`\u002d`)),
      value.replace("-", "%2d"),
      value.replace("/", "\\/"),
      "mint",
      "v=2",
    ]) {
      const message = "keep %2d: " + form + "!";
      expect(redactCaptureText(message, redactHeaderValues)).toBe("keep %2d: ***!");
      expect(redactCaptureText(message)).toBe(message);
    }
    expect(redactCaptureText(value, unattached)).toBe(value);
    const clipped = "keep %2d: " + encodeURIComponent(value).slice(0, -1);
    expect(redactCaptureText(clipped, redactHeaderValues, true)).toBe("keep %2d: ***");
    expect(redactCaptureText(clipped, redactHeaderValues)).toBe(clipped);
    expect(redactCaptureText(clipped, unattached, true)).toBe(clipped);
    expect(Object.getOwnPropertySymbols(headers)).toHaveLength(0);
  });

  it("masks mixed form and JSON spellings without rewriting unrelated escapes", () => {
    const { redactHeaderValues } = prepareCaptureRequestHeaders({ "x-api-key": "m +/α" });
    const ordinary = String.raw`keep %2d \u002e \/: `;
    for (const reflection of ["%6d+%2B%2f%Ce%b1", String.raw`\u006d +\/\u03B1`]) {
      expect(redactCaptureText(ordinary + reflection, redactHeaderValues)).toBe(ordinary + "***");
    }
    const literalPlus = ordinary + "%6d%2b%2B%2f%Ce%b1";
    expect(redactCaptureText(literalPlus, redactHeaderValues)).toBe(literalPlus);
    expect(redactCaptureText("%6d+%2B%2f%Ce%b1")).toBe("%6d+%2B%2f%Ce%b1");
  });

  it("masks a clipped escape only when it continues the reflected credential", () => {
    const { redactHeaderValues } = prepareCaptureRequestHeaders({ "x-api-key": "m +/α" });
    const prefix = "keep %2d: ";
    for (const reflection of [
      "%6d+%2B/%",
      "%6d+%2B/%ce%b",
      String.raw`%6d+%2B/\u03B`,
      encodeURIComponent("%6d%20%2b%2f"),
    ]) {
      expect(redactCaptureText(prefix + reflection, redactHeaderValues, true)).toBe(prefix + "***");
      expect(redactCaptureText(prefix + reflection, redactHeaderValues)).toBe(prefix + reflection);
    }
    for (const ordinary of [String.raw`m +/\u002`, "m +/%ce%a", "m +/%25", "not a credential %"]) {
      const message = prefix + ordinary;
      expect(redactCaptureText(message, redactHeaderValues, true)).toBe(message);
    }
  });

  it("distinguishes an unfinished outer escape from an unrelated literal percent", () => {
    const { redactHeaderValues } = prepareCaptureRequestHeaders({ "x-api-key": "abc" });
    const encodedPrefix = "%2561%2562";
    for (const ending of ["", "%", "%2", "%25", "%256"]) {
      const clipped = encodedPrefix + ending;
      expect(redactCaptureText(clipped, redactHeaderValues, true)).toBe("***");
      expect(redactCaptureText(clipped, redactHeaderValues)).toBe(clipped);
    }
    const ordinary = "%2521; ab%25";
    expect(redactCaptureText(ordinary, redactHeaderValues, true)).toBe(ordinary);
  });

  it("collects bare Cookie values for capture, not for global registration", () => {
    const headers = { Cookie: 'theme="blue"; id=x=1', Authorization: "Bearer mint" };
    expect(collectRequestHeaderSecretValues(headers)).toEqual([
      headers.Cookie,
      "Bearer mint",
      "mint",
    ]);
    const { redactHeaderValues } = prepareCaptureRequestHeaders(headers);
    expect(redactCaptureText("blue x=1 mint", redactHeaderValues)).toBe("*** *** ***");
    expect(redactCaptureText("blue x=1 mint")).toBe("blue x=1 mint");
  });

  it("masks reflected header names without losing values when masked names coincide", () => {
    const { redactHeaderValues } = prepareCaptureRequestHeaders({
      Authorization: "Bearer private",
    });
    expect(
      redactedCaptureHeaders(
        { "x-private": "first", "x-***": "second", via: "proxy" },
        redactHeaderValues,
      ),
    ).toEqual({ "x-***": "first, second", via: "proxy" });
  });

  it("flattens node's array-valued headers instead of dropping them", () => {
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
