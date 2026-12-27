import { describe, expect, it, vi } from "vitest";
import {
  parseGoogleRetryDelaySeconds as googleDelay,
  parseRetryAfterErrorSeconds as errorSeconds,
  parseRetryAfterHeadersSeconds as headerSeconds,
  parseRetryAfterTextSeconds as textSeconds,
  resolveProviderErrorRetrySeconds as providerSeconds,
  parseRetryAfterHttpDateMs as parseDate,
  resolveHttpResponseRetryFloorSeconds as responseFloor,
} from "./retry-after.js";

const EXAMPLE_TIMESTAMP = Date.UTC(1994, 10, 6, 8, 49, 37);
const quotaHeaders = (dimension: string, remaining: string, reset: string) => ({
  [`x-ratelimit-remaining-${dimension}`]: remaining,
  [`x-ratelimit-reset-${dimension}`]: reset,
});
const anthropicQuotaHeaders = (dimension: string, remaining: string, reset: string) => ({
  [`anthropic-ratelimit-${dimension}-remaining`]: remaining,
  [`anthropic-ratelimit-${dimension}-reset`]: reset,
});
const exhausted = { status: 429, headers: quotaHeaders("tokens", "0", "5m") };

describe("retry header floors", () => {
  it.each<[Record<string, string | number>, number | undefined]>([
    [{ "retry-after": "7", "retry-after-ms": "335" }, 7],
    [{ "Retry-After": 7, "retry-after-ms": 8500 }, 8.5],
    [{ "retry-after": "7", "retry-after-ms": "invalid" }, 7],
    [{ "retry-after": "Sun, 06 Nov 1994 08:49:37 GMT", "retry-after-ms": "335" }, 7],
    [{ "retry-after": "9007199254740993", "retry-after-ms": "335" }, Infinity],
    [{ "retry-after-ms": "9007199254740993" }, Infinity],
    [{ "retry-after": "120 seconds", "retry-after-ms": "90000ms" }, undefined],
    [quotaHeaders("tokens", "0", "1m2.5s"), 62.5],
    [quotaHeaders("requests", "0", "250ms"), 0.25],
    [quotaHeaders("project-tokens", "0", "2s"), 2],
    [quotaHeaders("tokens", "1", "1m"), undefined],
    [{ "x-ratelimit-reset-tokens": "1m" }, undefined],
    [quotaHeaders("tokens", "0", "tomorrow"), undefined],
    [{ "retry-after": "7", ...quotaHeaders("tokens", "0", "9s") }, 7],
    [anthropicQuotaHeaders("output-tokens", "0", "1994-11-06T08:49:42Z"), 12],
    [anthropicQuotaHeaders("requests", "0", "1994-11-06T08:49:31.5Z"), 1.5],
    [anthropicQuotaHeaders("input-tokens", "0", "later"), undefined],
  ])("keeps the greatest valid header floor: %j", (headers, expected) => {
    expect(headerSeconds(headers, EXAMPLE_TIMESTAMP - 7000, 429)).toBe(expected);
  });

  it.each([undefined, 503])("does not infer a quota wait from HTTP %s", (status) => {
    expect(headerSeconds(exhausted.headers, EXAMPLE_TIMESTAMP, status)).toBeUndefined();
  });

  it("reads native Headers without calling an overridden get method", () => {
    const headers = new Headers({ "retry-after": "7", "retry-after-ms": "8500" });
    headers.get = () => {
      throw new Error("overridden get called");
    };
    expect(headerSeconds(headers)).toBe(8.5);
  });

  it.each(["retry-after", "retry-after-ms"])("fails closed on unsafe numeric %s values", (key) => {
    expect(headerSeconds({ [key]: 1e30 })).toBe(Infinity);
    expect(headerSeconds({ [key]: Infinity })).toBe(Infinity);
  });

  it("reads only own timing data without invoking metadata accessors", () => {
    const get = vi.fn(() => {
      throw new Error("getter called");
    });
    const headers = Object.defineProperties(
      { "Retry-After": 7 },
      {
        "retry-after-ms": { get },
        unrelated: { get },
        toJSON: { get },
      },
    );
    expect(headerSeconds(headers)).toBe(7);
    expect(errorSeconds(Object.defineProperty({}, "headers", { get }))).toBeUndefined();
    expect(errorSeconds(Object.create({ headers }))).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it("combines SDK and response header floors", () => {
    const error = {
      status: 429,
      headers: new Headers({ "retry-after": "7", ...quotaHeaders("tokens", "0", "5m") }),
      response: { headers: { "Retry-After-Ms": 8500 } },
    };
    expect(errorSeconds(error)).toBe(8.5);
  });

  it("ignores malformed and revoked metadata", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const headers of [undefined, null, 42, "retry-after: 7", proxy]) {
      expect(headerSeconds(headers)).toBeUndefined();
      expect(errorSeconds({ headers })).toBeUndefined();
    }
    expect(errorSeconds(proxy)).toBeUndefined();
  });
});

describe("provider error retry authority", () => {
  it.each<[object, number | undefined]>([
    [{}, 300],
    [{ response: { headers: { "retry-after": "4" } } }, 4],
    [{ message: "Please try again in 6s." }, undefined],
    [{ message: "Please retry in 32.5s." }, undefined],
    [{ message: "Retry-After: 2" }, undefined],
    [{ message: "Retry-After: Sun, 06 Nov 1994 08:49:37 GMT" }, undefined],
    [{ message: "Please try again later." }, 300],
    [{ message: "Please try again in a moment." }, 300],
    [{ message: "Please try again in 6 attempts." }, 300],
    [{ message: "Please try again in 6s.", body: '{"details":[{"retryDelay":"8s"}]}' }, 8],
  ])("prioritizes explicit instructions over bucket refills: %j", (extra, expected) => {
    expect(providerSeconds({ ...exhausted, ...extra })).toBe(expected);
  });

  it("parses retry-text durations with the same grammar the failover path uses", () => {
    expect(textSeconds("6s")).toBe(6);
    expect(textSeconds("250ms")).toBe(0.25);
    expect(textSeconds("2 minutes")).toBe(120);
    expect(textSeconds("1.5 hours")).toBe(5400);
    expect(textSeconds("7")).toBe(7);
    expect(textSeconds("Sun, 06 Nov 1994 08:49:44 GMT", EXAMPLE_TIMESTAMP)).toBe(7);
    for (const invalid of ["6 attempts", "a moment", "-1s", ""]) {
      expect(textSeconds(invalid)).toBeUndefined();
    }
  });
  it("uses only selected RetryInfo and ignores rejected input in a proxy response", () => {
    const info = (retryDelay: string) => ({
      "@type": "type.googleapis.com/google.rpc.RetryInfo",
      retryDelay,
    });
    const discarded = { status: 422, details: { received: info("75s") } };
    const selected = { status: 429, details: { error: { details: [info("7s"), info("12s")] } } };
    for (const details of [
      selected,
      { status: 429, details: { attempts: [discarded, selected] } },
    ]) {
      const body = { error: { attempts: [discarded, details] } };
      for (const value of [body, JSON.stringify(body), "503 " + JSON.stringify(body)]) {
        expect(googleDelay(value)).toBe(12);
      }
    }
    expect(googleDelay(JSON.stringify({ error: { received: info("75s") } }))).toBeUndefined();
    expect(googleDelay(JSON.stringify({ attempts: [discarded, null] }))).toBeUndefined();
  });

  it.each(["", "event: error\r\ndata: "])(
    "reads an HTTP API error frame without scanning its submitted values (%j)",
    (prefix) => {
      const response = (error: object) =>
        "Interactions API error HTTP 429: " + prefix + JSON.stringify({ error });
      const info = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" };
      expect(googleDelay(response({ details: [info] }))).toBe(1);
      expect(googleDelay(response({ received: info, trace: [info] }))).toBeUndefined();
      expect(
        googleDelay(response({ attempts: [{ details: [info] }, { status: 429 }] })),
      ).toBeUndefined();
      expect(
        googleDelay("Invalid value for 'mode': " + response({ details: [info] })),
      ).toBeUndefined();
    },
  );

  it.each(["\n", "\r\n", "\r"])("reads one SSE error with multiple data lines (%j)", (newline) => {
    const info = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" };
    const data = JSON.stringify({ error: { details: [info] } });
    const frame = "Google Interactions API error HTTP 429: ";
    const split = data.replace("[{", "[" + newline + "data: {");
    expect(googleDelay(frame + "data: " + data)).toBe(75);
    expect(googleDelay(frame + "event: error" + newline + "data: " + split)).toBe(75);
    const metadata = ["id: 42", "retry: 100", "event: error", "data: " + split].join(newline);
    expect(googleDelay(frame + metadata)).toBe(75);
    const keepalive = [": ping", "", metadata, "", ": pong"].join(newline);
    expect(googleDelay(frame + keepalive)).toBe(75);
    expect(googleDelay(frame + newline + keepalive)).toBe(75);
    expect(googleDelay("429: data: " + data)).toBe(75);
    expect(googleDelay("429 Too Many Requests" + newline + metadata)).toBe(75);
    expect(googleDelay(frame + "Too Many Requests: " + keepalive)).toBe(75);
    expect(googleDelay("Too Many Requests" + newline + metadata)).toBeUndefined();
    expect(googleDelay("429 Invalid value for mode: " + metadata)).toBeUndefined();
    expect(googleDelay("HTTP 503:" + newline + keepalive)).toBe(75);
    expect(googleDelay("200: data: " + data)).toBeUndefined();
    expect(googleDelay("Invalid value: data: " + data)).toBeUndefined();
    expect(googleDelay("data: " + data)).toBeUndefined();
    for (const event of ["data: " + data, "event: error" + newline + "data: " + data]) {
      const failure = { status: 429, headers: new Headers({ "retry-after": "2" }), message: event };
      expect(providerSeconds(failure)).toBe(75);
      expect(
        providerSeconds({ ...failure, message: "event: update" + newline + "data: " + data }),
      ).toBe(2);
      expect(googleDelay({ response: { statusCode: 429, body: event } })).toBe(75);
      expect(googleDelay({ status: 200, response: { statusCode: 429, body: event } })).toBe(75);
      expect(
        providerSeconds({
          headers: failure.headers,
          response: { statusCode: 429, body: "Too Many Requests: " + event },
        }),
      ).toBe(75);
      expect(googleDelay({ status: 200, message: "Too Many Requests: " + event })).toBeUndefined();
      expect(googleDelay({ status: 200, message: event })).toBeUndefined();
      expect(googleDelay({ status: 429, message: "Invalid value: " + event })).toBeUndefined();
      expect(googleDelay({ status: 429, message: "200: " + event })).toBeUndefined();
    }
    expect(googleDelay(frame + metadata.replace("event: error", "event: update"))).toBeUndefined();
    expect(googleDelay(frame + "event: update" + newline + "data: " + data)).toBeUndefined();
    expect(googleDelay(frame + "data: {}" + newline + newline + "data: " + data)).toBeUndefined();
  });

  it("honors a typed response wait beside the selected attempt", () => {
    const info = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" };
    const earlier = { status: 503, details: { details: [{ ...info, retryDelay: "75s" }] } };
    const selected = { status: 503, details: "Service unavailable." };
    const attempts = [earlier, selected];
    const body = { details: [info], attempts };
    for (const value of [body, { error: body }]) {
      expect(googleDelay(value)).toBe(12);
      expect(googleDelay("503 " + JSON.stringify(value))).toBe(12);
      expect(googleDelay("503 " + JSON.stringify([{}, value]))).toBe(12);
    }
    expect(
      googleDelay(JSON.stringify({ details: [{ retryDelay: "12s" }], attempts })),
    ).toBeUndefined();
    expect(googleDelay(JSON.stringify({ received: body, attempts }))).toBeUndefined();
    expect(
      googleDelay(JSON.stringify([{ details: [{ retryDelay: "75s" }], attempts }])),
    ).toBeUndefined();
    expect(
      googleDelay(JSON.stringify([...Array.from({ length: 16 }, () => null), body])),
    ).toBeUndefined();
  });

  it("keeps delays on selected attempts but skips intervening proxy headlines", () => {
    const details = [{ retryDelay: "12s" }];
    const attempts = [
      { status: 422, details: [{ retryDelay: "75s" }] },
      { status: 429, message: "Too many requests" },
    ];
    const delay = (attempt: object) => googleDelay(JSON.stringify({ attempts: [attempt] }));
    expect(delay({ status: 429, details, attempts })).toBe(12);
    expect(delay({ status: 429, details, error: { attempts } })).toBe(12);
    expect(delay({ status: 429, details: { details, attempts } })).toBeUndefined();
    expect(delay({ response: { statusCode: 429, body: { details } } })).toBe(12);
    expect(delay({ status: 429, data: { details } })).toBeUndefined();
    expect(googleDelay({ attempts: [{ status: 429, details, attempts }] })).toBeUndefined();
  });

  it("honors serialized lists of retry diagnostics without reading earlier attempts", () => {
    const earlier = { error: { details: [{ retryDelay: "75s" }] } };
    const current = { error: { details: [{ retryDelay: "12s" }] } };
    expect(googleDelay(JSON.stringify([current]))).toBe(12);
    expect(googleDelay("503 " + JSON.stringify([current, earlier]))).toBe(75);
    expect(googleDelay(JSON.stringify([{ attempts: [earlier, current] }]))).toBe(12);
    expect(googleDelay(JSON.stringify([{ received: earlier }, current]))).toBe(12);
  });

  it("reads RetryInfo in any key order without invoking getters", () => {
    const retryInfo = (retryDelay: unknown) => ({
      error: { details: [{ retryDelay, "@type": "type.googleapis.com/google.rpc.RetryInfo" }] },
    });
    expect(googleDelay(retryInfo("1.25s"))).toBe(1.25);
    expect(googleDelay(JSON.stringify(retryInfo("7s")))).toBe(7);
    for (const invalid of ["soon", "7", 7, "-1s"]) {
      expect(googleDelay(retryInfo(invalid))).toBeUndefined();
    }
    const get = vi.fn(() => [
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "9s" },
    ]);
    expect(googleDelay(Object.defineProperty({}, "details", { get }))).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });
});

describe("parseRetryAfterHttpDateMs", () => {
  it.each<[string, number | undefined, number?]>([
    ["Sun, 06 Nov 1994 08:49:37 GMT", EXAMPLE_TIMESTAMP, Date.UTC(1994, 0, 1)],
    ["Sunday, 06-Nov-94 08:49:37 GMT", EXAMPLE_TIMESTAMP, Date.UTC(1994, 0, 1)],
    ["Sun Nov  6 08:49:37 1994", EXAMPLE_TIMESTAMP],
    ["Sun Nov 06 08:49:37 1994", EXAMPLE_TIMESTAMP],
    ["Sunday, 31-Feb-27 00:00:00 GMT", undefined],
    ["Thu, 29 Feb 2027 00:00:00 GMT", undefined],
    ["Mon, 06 Nov 1994 08:49:37 GMT", undefined],
    ["sun, 06 Nov 1994 08:49:37 GMT", undefined],
    ["Sun, 06 Nov 1899 08:49:37 GMT", undefined],
    ["Sun, 06 Nov 1994 24:00:00 GMT", undefined],
    ["Sun, 06 Nov 1994 08:60:00 GMT", undefined],
    ["Sun, 06 Nov 1994 08:49:61 GMT", undefined],
    ["Sun, 6 Nov 1994 08:49:37 GMT", undefined],
    ["Sun Nov 6 08:49:37 1994", undefined],
    ["Sat, 31 Dec 2016 23:59:60 GMT", Date.UTC(2017, 0, 1)],
    ["Sunday, 06-Nov-50 00:00:00 GMT", Date.UTC(2050, 10, 6)],
    ["Sunday, 06-Nov-77 00:00:00 GMT", Date.UTC(1977, 10, 6)],
  ])("validates HTTP dates: %s", (value, expected, now = Date.UTC(2026, 10, 6)) => {
    expect(parseDate(value, now)).toBe(expected);
  });
});

describe("resolveHttpResponseRetryFloorSeconds", () => {
  const retryInfo = (delay: string) =>
    JSON.stringify({
      error: {
        message: "Resource exhausted.",
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: delay }],
      },
    });

  it("recovers only complete typed waits from a bounded error response", () => {
    const headers = new Headers({ "retry-after": "1" });
    const clipped = retryInfo("75s").slice(0, -3) + ',{"message":"quota';
    const read = (bodyText: string, bodyTruncated = true, status = 429) =>
      responseFloor({ headers, status, bodyText, bodyTruncated });
    expect(read(clipped)).toBe(75);
    expect(read("event: error\ndata: " + clipped, true, 503)).toBe(75);
    expect(read(clipped, false)).toBe(1);
    expect(read(clipped, true, 200)).toBe(1);
    expect(read(clipped.slice(0, clipped.indexOf("75s") + 3))).toBe(1);
    expect(read(clipped.replace("google.rpc.RetryInfo", "google.rpc.QuotaFailure"))).toBe(1);
    expect(read('{"request":' + clipped)).toBe(1);
    expect(read("[{}, " + clipped)).toBe(75);
    expect(read("event: error\ndata: [{}, " + clipped)).toBe(75);
    expect(read("[{}, " + clipped, false)).toBe(1);
    expect(read("[" + retryInfo("85s") + ", " + clipped)).toBe(85);
    expect(read("[" + retryInfo("3s") + ", " + clipped)).toBe(75);
    expect(read("[" + retryInfo("3s") + ", " + retryInfo("75s") + "]", false)).toBe(75);
    expect(read('[{}, {"error":{"message":"Retry in 75 seconds.","quota":"')).toBe(75);
    expect(read('[{}, {"error":{"message":"Retry in 75 seconds.')).toBe(1);
    expect(read(clipped.replace("quota", "Retry in 90 seconds."))).toBe(75);
    expect(read('{"request":{"message":"Retry in 90 seconds."}}', false)).toBe(1);
    expect(read('[{}, {"request":{"message":"Retry in 90 seconds.","quota":"')).toBe(1);
    expect(read("200: " + clipped)).toBe(1);
    expect(read("event: update\ndata: " + clipped)).toBe(1);
    expect(read("[" + "{},".repeat(16) + clipped)).toBe(1);
    expect(read("[" + "{},".repeat(15) + clipped)).toBe(75);
  });

  it("uses the HTTP response status for a single framed retry instruction", () => {
    const headers = new Headers({ "retry-after": "1" });
    const frame = "event: error\r\ndata: " + retryInfo("75s") + "\r\n\r\n";
    for (const status of [429, 503]) {
      expect(responseFloor({ headers, status, bodyText: frame })).toBe(75);
      expect(responseFloor({ headers, status, bodyText: "data: " + retryInfo("12s") })).toBe(12);
      for (const bodyText of [
        frame.replace("event: error", "event: update"),
        "Invalid value: " + frame,
        frame + frame,
        JSON.stringify({ error: { message: frame } }),
      ]) {
        expect(responseFloor({ headers, status, bodyText })).toBe(1);
      }
    }
    expect(responseFloor({ headers, status: 200, bodyText: frame })).toBe(1);
    expect(responseFloor({ headers, bodyText: frame })).toBe(1);
  });

  it.each([
    ["no evidence", {}, "", undefined],
    ["Retry-After header", { "retry-after": "1" }, "", 1],
    ["RetryInfo body", {}, retryInfo("1.2s"), 1.2],
    ["error.message prose", {}, JSON.stringify({ error: { message: "Retry after 3s" } }), 3],
    ["plain-text prose", {}, "please try again in 2 seconds", 2],
    [
      "bracketed quota",
      { "retry-after": "1" },
      "Quota exhausted [requests]. Retry in 75 seconds.",
      75,
    ],
    ["leading quota label", { "retry-after": "1" }, "[requests] Retry in 75 seconds.", 75],
    [
      "leading count",
      { "retry-after": "1" },
      "200 requests per minute allowed. Retry in 75 seconds.",
      75,
    ],
    ["embedded success", { "retry-after": "1" }, "HTTP 200 OK Retry in 75 seconds.", 1],
    ["explicit delay before reset", exhausted.headers, retryInfo("6s"), 6],
    ["explicit prose before reset", exhausted.headers, "Retry in 6s.", 6],
    ["reset alone", exhausted.headers, "Quota exhausted.", 300],
    [
      "both instructions before reset",
      { ...exhausted.headers, "retry-after": "12" },
      retryInfo("6s"),
      12,
    ],
    ["largest source wins", { "retry-after": "1" }, retryInfo("32s"), 32],
  ])("reads %s", (_label, headers, bodyText, expected) => {
    expect(responseFloor({ headers: new Headers(headers), status: 429, bodyText })).toBe(expected);
  });
});
