import { describe, expect, it, vi } from "vitest";
import { projectDiagnosticValue } from "../utils/credential-redaction.js";
import { withoutRejectedInput } from "../utils/provider-failure.js";
import {
  parseGoogleRetryDelaySeconds as googleDelay,
  parseRetryAfterErrorSeconds as errorSeconds,
  parseRetryAfterHeadersSeconds as headerSeconds,
  parseRetryAfterTextSeconds as textSeconds,
  resolveProviderErrorRetrySeconds as providerSeconds,
  parseRetryAfterHttpDateMs as parseDate,
  resolveHttpResponseRetryAdvice,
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

  it.each([
    [429, 2],
    ["429", 2],
    [503, 75],
    ["503", 75],
    [undefined, 75],
  ])("uses nested SDK headers only for the active HTTP response (%s)", (status, expected) => {
    const error = {
      status: 503,
      headers: new Headers({ "retry-after": "2" }),
      response: { status, headers: { "retry-after": "75" } },
    };
    expect(errorSeconds(error)).toBe(expected);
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

  it("retains an exhausted bucket reset when only a rejected value gives retry advice", () => {
    const quote = 'Invalid value for mode: "retry after 75 seconds"';
    for (const message of [
      quote,
      JSON.stringify({ error: "validation failed", received: quote }),
    ]) {
      const delay = (text: string) =>
        providerSeconds({ ...exhausted, message: text }, EXAMPLE_TIMESTAMP, withoutRejectedInput);
      expect(delay(message)).toBe(300);
      expect(delay(message + ". Retry in 12 seconds.")).toBeUndefined();
      expect(providerSeconds({ ...exhausted, message })).toBeUndefined();
    }
  });

  it("keeps a header and genuine RetryInfo when rejected data contains a delay", () => {
    const body = { error: "validation failed", received: { retryDelay: "75s" } };
    const headers = { "retry-after": "2" };
    const details = [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }];
    for (const field of ["message", "body", "errorBody"]) {
      const seconds = (text: string) =>
        providerSeconds({ headers, [field]: text }, EXAMPLE_TIMESTAMP, withoutRejectedInput);
      expect(seconds("429 " + JSON.stringify(body))).toBe(2);
      expect(seconds(JSON.stringify({ ...body, details }))).toBe(12);
    }
    expect(googleDelay(JSON.stringify({ error: "upstream", received: body.received }))).toBe(75);
  });

  it("keeps an independent delay after many diagnostic fragments", () => {
    const padding = "{} ".repeat(8000);
    const rejected = 'Invalid value for mode: {"retryDelay":"75s"}';
    const text = padding + rejected + padding + '{"retryDelay":"12s"}';
    expect(googleDelay(text, withoutRejectedInput)).toBe(12);
  });

  it("limits nested timing to typed diagnostics from the selected attempt", () => {
    const details = [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }];
    const delay = (body: unknown) =>
      providerSeconds(
        { body, headers: { "retry-after": "2" } },
        EXAMPLE_TIMESTAMP,
        withoutRejectedInput,
        projectDiagnosticValue(body),
      );
    const get = vi.fn(() => ({ details }));
    const cycle: Record<string, unknown> = { received: { details } };
    cycle.body = cycle;
    expect(delay(Object.defineProperty(cycle, "error", { get }))).toBe(2);
    expect(delay({ attempts: [{ details: { details } }, {}] })).toBe(2);
    const nested = { details: [{ error: { details } }] };
    expect(delay(nested)).toBe(12);
    expect(delay({ details: [{ received: nested }] })).toBe(2);
    expect(delay({ attempts: [nested, {}] })).toBe(2);
    expect(delay({ attempts: [nested], error: { attempts: [{}, {}] } })).toBe(2);
    expect(delay({ attempts: [nested], error: { attempts: [] } })).toBe(2);
    expect(delay({ attempts: [{}], error: { attempts: [nested] } })).toBe(12);
    const detail = structuredClone(nested);
    expect(delay({ attempts: [nested], error: { attempts: [] }, detail })).toBe(12);
    expect(delay({ attempts: [{}, nested] })).toBe(12);
    expect(delay({ attempts: [{}], detail: details[0] })).toBe(12);
    expect(delay({ attempts: [{}], body: { message: "notice" }, error: nested })).toBe(12);
    expect(delay({ attempts: [{}, { details: { error: { details } } }] })).toBe(12);
    expect(delay({ body: { details: [{ "@type": "other", retryDelay: "12s" }] } })).toBe(2);
    expect(get).not.toHaveBeenCalled();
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

describe("resolveHttpResponseRetryAdvice", () => {
  const retryInfo = (delay: string) =>
    JSON.stringify({
      error: {
        message: "Resource exhausted.",
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: delay }],
      },
    });

  it.each([
    ["no evidence", {}, "", undefined],
    [
      "typed wait inside a serialized error beside a headline",
      { "retry-after": "2" },
      JSON.stringify({ message: "Resource exhausted", error: retryInfo("12s") }),
      12,
    ],
    [
      "independent proxy floor",
      { "retry-after": "2" },
      JSON.stringify({
        error: {
          message: "Retry after 12s",
          attempts: [{ details: { message: "Resource exhausted" } }],
        },
      }),
      12,
    ],
    [
      "quoted proxy with selected wait",
      { "retry-after": "2" },
      JSON.stringify({
        error: {
          param: "mode",
          message: 'Invalid value: "Retry after 75s"',
          attempts: [{ details: retryInfo("12s") }],
        },
      }),
      12,
    ],
    [
      "selected prose beside wrapper floor",
      { "retry-after": "2" },
      JSON.stringify({
        error: {
          message: "Retry after 8s",
          attempts: [{ details: { error: { message: "Retry after 12s" } } }],
        },
      }),
      12,
    ],
    [
      "selected attempt",
      { "retry-after": "2" },
      JSON.stringify({
        error: {
          attempts: [
            { details: JSON.parse(retryInfo("75s")) },
            { details: JSON.parse(retryInfo("12s")) },
          ],
        },
      }),
      12,
    ],
    [
      "superseded attempt",
      { "retry-after": "2" },
      JSON.stringify({ error: { attempts: [{ details: JSON.parse(retryInfo("75s")) }, {}] } }),
      2,
    ],
    ["Retry-After header", { "retry-after": "1" }, "", 1],
    ["RetryInfo body", {}, retryInfo("1.2s"), 1.2],
    ["error.message prose", {}, JSON.stringify({ error: { message: "Retry after 3s" } }), 3],
    ["plain-text prose", {}, "please try again in 2 seconds", 2],
    ["largest source wins", { "retry-after": "1" }, retryInfo("32s"), 32],
    [
      "rejected wait",
      { "retry-after": "2" },
      JSON.stringify({ error: { message: 'Invalid value for mode: "retry in 75 seconds"' } }),
      2,
    ],
    [
      "rejected structured wait",
      { "retry-after": "2" },
      JSON.stringify({ param: "mode", message: 'Invalid value: {"retryDelay":"75s"}' }),
      2,
    ],
    [
      "real wait following a rejection",
      {},
      'Invalid value for mode: "retry in 75 seconds". Retry after 7s',
      7,
    ],
    [
      "typed wait with rejection",
      {},
      retryInfo("6s").replace(
        "Resource exhausted.",
        "Invalid value for mode: 'retry in 75 seconds'",
      ),
      6,
    ],
  ])("reads %s", (_label, headers, bodyText, expected) => {
    expect(
      resolveHttpResponseRetryAdvice({ headers: new Headers(headers), status: 429, bodyText })
        .floorSeconds,
    ).toBe(expected);
  });

  it.each(["detail", "details"])("uses the selected headline through retained %s", (field) => {
    const estimate = {
      error: {
        message: "Retry after 75s",
        [field]: {
          attempts: [{ details: { error: { message: "Retry after 2s" } } }],
        },
        ...(field === "detail" && { details: [{ reason: "CAPACITY", message: "Retry after 3s" }] }),
      },
    };
    expect(
      resolveHttpResponseRetryAdvice({
        status: 503,
        headers: { "retry-after": "2" },
        bodyText: JSON.stringify(estimate),
      }).floorSeconds,
    ).toBe(field === "details" ? 2 : 3);
  });

  it.each(["retained detail", "direct chain"])(
    "keeps the nearest selected wait without nested timing through %s",
    (route) => {
      const attempts = [{ details: { error: { message: "Resource exhausted" } } }];
      const error = {
        message: "Retry after 75s",
        attempts: [
          {
            details: {
              error: {
                message: "Retry after 2s",
                ...(route === "direct chain" ? { attempts } : { detail: { attempts } }),
              },
            },
          },
        ],
      };
      expect(
        resolveHttpResponseRetryAdvice({
          status: 503,
          headers: { "retry-after": "2" },
          bodyText: JSON.stringify({ error }),
        }).floorSeconds,
      ).toBe(2);
    },
  );

  it.each(["body", "data"])("keeps filtered retry prose under response.%s", (carrier) => {
    const floor = (message: string) =>
      resolveHttpResponseRetryAdvice({
        status: 503,
        headers: { "retry-after": "2" },
        bodyText: JSON.stringify({ response: { [carrier]: message } }),
      }).floorSeconds;
    expect(floor("Retry after 75 seconds")).toBe(75);
    expect(floor('Invalid value for mode: "Retry after 75 seconds"')).toBe(2);
  });

  it.each([undefined, "12s"])(
    "skips superseded carrier prose and keeps typed floor %s",
    (typed) => {
      const bodyText = JSON.stringify({
        error: {
          response: {
            body: "Retry after 75s",
            ...(typed && { data: JSON.parse(retryInfo(typed)) }),
          },
          attempts: [{ details: { error: { message: "Retry after 2s" } } }],
        },
      });
      expect(
        resolveHttpResponseRetryAdvice({ status: 503, headers: { "retry-after": "2" }, bodyText })
          .floorSeconds,
      ).toBe(typed ? 12 : 2);
    },
  );

  it.each(["body", "data"])("drops the structured preview from response.%s", (preview) => {
    const selected = preview === "body" ? "data" : "body";
    const bodyText = JSON.stringify({
      attempts: [
        {
          response: {
            [preview]: { message: "Retry after 75s" },
            [selected]: { attempts: [{ details: { error: { message: "Retry after 2s" } } }] },
          },
        },
      ],
    });
    expect(
      resolveHttpResponseRetryAdvice({ status: 503, headers: { "retry-after": "2" }, bodyText })
        .floorSeconds,
    ).toBe(2);
  });

  it.each(["body", "data"])(
    "keeps typed retry metadata in serialized response.%s lists",
    (carrier) => {
      const bodyText = JSON.stringify({
        response: {
          [carrier]: JSON.stringify([
            { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" },
            { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
          ]),
        },
      });
      expect(
        resolveHttpResponseRetryAdvice({ status: 503, headers: { "retry-after": "2" }, bodyText })
          .floorSeconds,
      ).toBe(75);
    },
  );

  it.each(["body", "errorBody", "message", "error"])(
    "keeps typed retry metadata in serialized %s lists",
    (carrier) => {
      const bodyText = JSON.stringify({
        [carrier]: JSON.stringify([
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" },
          { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
        ]),
      });
      expect(
        resolveHttpResponseRetryAdvice({ status: 503, headers: { "retry-after": "2" }, bodyText })
          .floorSeconds,
      ).toBe(75);
    },
  );

  it.each([false, true])(
    "keeps typed metadata with a selected nested headline (help: %s)",
    (withHelp) => {
      const message = [
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" },
        ...(withHelp ? [{ "@type": "type.googleapis.com/google.rpc.Help", links: [] }] : []),
      ];
      const bodyText = JSON.stringify({
        message: JSON.stringify(message),
        error: { message: "Unavailable. Retry after 2s" },
      });
      expect(
        resolveHttpResponseRetryAdvice({ status: 503, headers: { "retry-after": "2" }, bodyText })
          .floorSeconds,
      ).toBe(75);
    },
  );

  it.each(["body", "data"])("keeps typed retry metadata under response.%s", (carrier) => {
    const bodyText = JSON.stringify({ response: { [carrier]: JSON.parse(retryInfo("75s")) } });
    expect(
      resolveHttpResponseRetryAdvice({ status: 503, headers: { "retry-after": "2" }, bodyText })
        .floorSeconds,
    ).toBe(75);
  });

  it.each([
    ["Retry after 2s", 2],
    ["Resource exhausted", 75],
  ])("bounds the intermediate wait when the final headline says %s", (message, expected) => {
    const bodyText = JSON.stringify({
      error: {
        attempts: [
          {
            message: "Retry after 75s",
            details: { attempts: [{ details: { error: { message } } }] },
          },
        ],
      },
    });
    expect(
      resolveHttpResponseRetryAdvice({ status: 503, headers: { "retry-after": "2" }, bodyText })
        .floorSeconds,
    ).toBe(expected);
  });
});
