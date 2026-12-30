import { APIError } from "openai/core/error";
import { describe, expect, it } from "vitest";
import { rejectedModelRequestError } from "../transports/model-request-body.js";
import { configureProviderErrorRedactor, projectProviderError } from "./provider-error.js";
import { captureApiRejection, linkProviderFailure } from "./provider-failure.js";

describe("projectProviderError", () => {
  it("preserves the header budget reason through an SDK connection wrapper", () => {
    const reason = "Model response headers timed out after 2000ms (retry.provider.timeoutMs).";
    const cause = Object.assign(new Error(reason), {
      code: Symbol.for("openclaw.provider_headers_timeout"),
    });
    const wrapped = new Error("Connection error.", { cause });
    expect(projectProviderError(wrapped)).toMatchObject({
      errorMessage: reason,
      errorCode: "openclaw.provider_headers_timeout",
    });
  });

  it("does not trust a provider's string claim to the owned header-timeout code", () => {
    const projected = projectProviderError({
      message: "untrusted provider message",
      code: "openclaw.provider_headers_timeout",
    });
    expect(projected.errorCode).toBe("provider_error");
  });

  it("preserves a gateway's machine error label before clipping verbose instructions", () => {
    const errorBody = {
      error: "credential_not_found",
      hostname: "api.example.test",
      message: "Verbose setup instructions. ".repeat(300),
      secret_url: "https://untrusted.example/private-workspace",
    };
    const projected = projectProviderError(
      Object.assign(new Error("401 status code (no body)"), { status: 401, errorBody }),
    );
    expect(projected.errorCode).toBe("gateway_credential_missing");
    expect(projected.errorBody).toContain("[truncated]");
    expect(projected.errorMessage).toContain("[truncated]");
  });

  const response = (status: number, body: unknown) => ({
    response: { status, data: JSON.stringify(body) },
  });
  const missing = { error: "no_service" };
  const requested = (error: string) => ({
    status: 401,
    errorBody: { error, request_command: "x request y" },
  });
  it.each([
    [response(401, missing), "gateway_credential_missing"],
    [response(403, { error: "credential_not_found" }), "gateway_credential_missing"],
    [response(401, { ...missing, code: "invalid_api_key" }), "401"],
    [response(401, { error: { code: "no_service" } }), "401"],
    [response(503, missing), "503"],
    [requested("no_service"), "gateway_credential_missing"],
    [requested("not_in_session"), "gateway_provider_not_in_session"],
    [{ status: 401, errorBody: missing, code: "invalid_api_key" }, "invalid_api_key"],
    [{ status: 429, errorBody: missing }, "429"],
    [{ status: 500, errorBody: missing }, "500"],
    [{ status: 503, errorBody: missing }, "503"],
    [{ status: 401, errorBody: { error: "authentication_error" } }, "401"],
    [{ status: 401, errorBody: { error: "Private setup instructions" } }, "401"],
  ])("projects %j as %s", (input, expected) => {
    expect(projectProviderError(input).errorCode).toBe(expected);
  });

  it.each(["ERR_BAD_REQUEST", "ERR_BAD_RESPONSE"])(
    "keeps a gateway label over generic SDK code %s",
    (code) => {
      const errorBody = { error: "no_service", message: "verbose instructions ".repeat(300) };
      const projected = projectProviderError({ status: 401, code, errorBody });
      expect(projected.errorCode).toBe("gateway_credential_missing");
      expect(projected.errorBody).toContain("[truncated]");
    },
  );
  it("retains only a compatible gateway label in a message-only response before clipping", () => {
    const body = { message: "setup instructions ".repeat(250), error: "credential_not_found" };
    const json = JSON.stringify(body);
    for (const prefix of [
      "",
      "401 ",
      "HTTP 403: ",
      "Anthropic API error (401): ",
      "Example Service API error HTTP 401: ",
      "Example Service API error 403: ",
    ]) {
      const projected = projectProviderError(new Error(prefix + json));
      expect(projected.errorMessage).toContain("[truncated]");
      expect(projected.errorCode).toBe("gateway_credential_missing");
    }
    const message = "401 " + json;
    for (const fields of [
      { message: "unrelated prose " + json },
      { message: "HTTP 503: " + json },
      { message: "Example Service API error HTTP 503: " + json },
      { message, status: 503 },
      { message, code: "invalid_api_key" },
      { message, errorBody: { error: { code: "invalid_api_key" } } },
      { message: JSON.stringify({ ...body, code: "invalid_api_key" }) },
      { message: json.slice(0, -1) },
    ]) {
      expect(projectProviderError(fields).errorCode).not.toBe("gateway_credential_missing");
    }
  });

  const malformed = "[Malformed diagnostic JSON redacted]";
  const projectBody = (body: unknown) => projectProviderError({ status: 500, body });
  const serialize = (error: unknown) => JSON.stringify(projectProviderError(error));
  const sdkError = (status: number, headers: Record<string, string>) =>
    new APIError(status, { message: "rate limited" }, undefined, new Headers(headers));
  it("preserves streamed response.failed error semantics without response content", () => {
    const error = Object.assign(new Error("invalid_prompt: rejected"), {
      code: "invalid_prompt",
      response: {
        id: "resp_fixture",
        status: "failed",
        error: { code: "invalid_prompt", type: "invalid_request_error", message: "rejected" },
        output: [{ type: "message", content: "unrelated generated text" }],
      },
    });
    expect(projectProviderError(error)).toMatchObject({
      errorCode: "invalid_prompt",
      errorType: "invalid_request_error",
      errorBody: '{"code":"invalid_prompt","message":"rejected","type":"invalid_request_error"}',
    });
  });
  it("requires a complete redaction marker before preserving prose", () => {
    expect(
      projectProviderError("[2 ordinary lines remain] token=<redacted>=short-secret").errorMessage,
    ).toBe(malformed);
  });
  it.each([
    "[1 note token=short-secret]",
    "[1 note data=QUJDRA== type=image]",
    "[1 note status=b64_json=QUJDRA==]",
    '[[2 ordinary lines remain],"sk-synthetic-secret-value"]',
  ])("keeps structured admission around prose: %s", (error) => {
    expect(projectProviderError(error).errorMessage).toBe(malformed);
  });
  it("fails closed for nonnumeric structured fragments", () => {
    const error =
      '[note "-----BEGIN PRIVATE KEY-----\\nQUJDRA==\\n-----END PRIVATE KEY-----"] {"ok":true}';
    expect(projectProviderError(error).errorMessage).toBe(malformed);
  });
  it.each([0, 2000, Number.MAX_SAFE_INTEGER + 1])(
    "keeps a transport wait through projection and replay (%s ms)",
    (retryAfterMs) => {
      const error = Object.assign(new Error("Synthetic unavailable"), { status: 503 });
      const projected = projectProviderError(error, undefined, retryAfterMs);
      const expected = Number.isSafeInteger(retryAfterMs) ? retryAfterMs : null;
      expect(projected.retryAfterMs).toBe(expected);
      const replay = linkProviderFailure(new Error(projected.errorMessage), projected);
      expect(projectProviderError(replay).retryAfterMs).toBe(expected);
    },
  );

  it("leaves an unowned transport wait and a stopped attempt unchanged", () => {
    const error = Object.assign(new Error("Synthetic unavailable"), {
      status: 503,
      retryAfterMs: 2000,
    });
    expect(projectProviderError(error).retryAfterMs).toBeUndefined();
    const stopped = projectProviderError(error, AbortSignal.abort(), 2000);
    expect(stopped.stopReason).toBe("aborted");
    expect(stopped.retryAfterMs).toBeUndefined();
  });

  it("preserves SDK retry timing without exposing unrelated headers", () => {
    const error = sdkError(429, {
      "retry-after": "7",
      "retry-after-ms": "335",
      authorization: "Bearer synthetic-credential",
    });
    const projection = projectProviderError(error);
    expect(projection.retryAfterMs).toBe(7_000);
    expect(projection.errorMessage).toContain("Retry-After: 7 seconds");
    expect(projection.errorBody).toBe('{"message":"rate limited"}');
    expect(JSON.stringify(projection)).not.toContain("synthetic-credential");
  });
  it.each([
    { status: 429, remaining: "0", retryAfter: "7", retryAfterMs: 7_000 },
    { status: 429, remaining: "0", retryAfter: undefined, retryAfterMs: 62_500 },
    { status: 429, remaining: "1", retryAfter: "7", retryAfterMs: 7_000 },
    { status: 503, remaining: "0", retryAfter: "7", retryAfterMs: 7_000 },
  ])(
    "projects native quota headers before redaction: $status/$remaining/$retryAfter",
    ({ status, remaining, retryAfter, retryAfterMs }) => {
      const projection = projectProviderError(
        sdkError(status, {
          ...(retryAfter ? { "retry-after": retryAfter } : {}),
          "x-ratelimit-remaining-tokens": remaining,
          "x-ratelimit-reset-tokens": "1m2.5s",
          authorization: "Bearer synthetic-credential",
        }),
      );
      expect(projection.retryAfterMs).toBe(retryAfterMs);
      expect(JSON.stringify(projection)).not.toContain("synthetic-credential");
    },
  );
  it.each([
    [429, 75_000],
    [503, 2_000],
  ])(
    "uses matching retry metadata across SDK carriers (response.data.status %i)",
    (dataStatus, expected) => {
      const message = "Resource exhausted";
      const error = {
        status: 429,
        headers: { "retry-after": "2" },
        errorBody: message,
        ...(dataStatus === 429 && {
          error: { message, details: [{ "@type": "type.googleapis.com/google.rpc.Help" }] },
        }),
        response: {
          data: {
            status: dataStatus,
            error: {
              message,
              details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
            },
          },
        },
      };
      expect(projectProviderError(error).retryAfterMs).toBe(expected);
    },
  );

  it.each([
    [503, 503, 75_000],
    [503, 429, 2_000],
    [429, undefined, 2_000],
  ])(
    "selects retry timing from the primary SDK response.error (response %s, diagnostic %s)",
    (responseStatus, diagnosticStatus, expected) => {
      const message = "Provider temporarily unavailable";
      const error = Object.assign(new Error(message), {
        status: 503,
        headers: { "retry-after": "2" },
        response: {
          status: responseStatus,
          error: {
            ...(diagnosticStatus !== undefined && { status: diagnosticStatus }),
            message,
            details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
          },
        },
      });
      const projected = projectProviderError(error);
      expect(projected.retryAfterMs).toBe(expected);
      expect(projected.errorBody).toContain('"retryDelay":"75s"');
    },
  );

  it.each(
    (["body", "data"] as const).flatMap((carrier) =>
      [
        { status: 503, diagnosticStatus: 503, expected: 75_000 },
        { status: 503, diagnosticStatus: 429, expected: 2_000 },
        { status: 429, diagnosticStatus: undefined, expected: 2_000 },
      ].map((test) => Object.assign({ carrier }, test)),
    ),
  )(
    "binds primary SDK response.$carrier to the active HTTP status ($status/$diagnosticStatus)",
    ({ carrier, status, diagnosticStatus, expected }) => {
      const message = "Provider temporarily unavailable";
      const error = Object.assign(new Error(message), {
        status: 503,
        headers: { "retry-after": "2" },
        response: {
          status,
          [carrier]: {
            ...(diagnosticStatus !== undefined && { status: diagnosticStatus }),
            error: {
              message,
              details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
            },
          },
        },
      });
      const projected = projectProviderError(error);
      expect(projected.retryAfterMs).toBe(expected);
      expect(projected.errorBody).toContain('"retryDelay":"75s"');
    },
  );

  it("keeps timing from a separate primary body when the SDK response preview is stale", () => {
    const message = "Provider temporarily unavailable";
    const error = Object.assign(new Error(message), {
      status: 503,
      headers: { "retry-after": "2" },
      errorBody: {
        status: 503,
        error: {
          message,
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
        },
      },
      response: { status: 429, data: { message } },
    });
    expect(projectProviderError(error).retryAfterMs).toBe(75_000);
  });

  it.each(
    (["error", "body", "data"] as const).flatMap((carrier) =>
      [
        { responseStatus: 429, attemptStatus: 503, expected: 2_000 },
        { responseStatus: 503, attemptStatus: 503, expected: 75_000 },
        { responseStatus: 503, attemptStatus: 429, expected: 75_000 },
        { responseStatus: 503, attemptStatus: 429, direct: true, expected: 2_000 },
      ].map((test) => Object.assign({ carrier }, test)),
    ),
  )(
    "reconciles SDK response.$carrier timing for its active transport and attempt ($responseStatus/$attemptStatus, direct $direct)",
    ({ carrier, responseStatus, attemptStatus, direct, expected }) => {
      const message = "Provider temporarily unavailable";
      const primary = { message, status: 503 };
      const attempt = { status: attemptStatus, message };
      const timing = {
        ...attempt,
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
      };
      const error = Object.assign(new Error(message), {
        status: 503,
        headers: { "retry-after": "2" },
        errorBody:
          attemptStatus === 503
            ? primary
            : { ...primary, attempts: [{ ...attempt, details: attempt }] },
        response: {
          status: responseStatus,
          [carrier]: direct ? timing : { attempts: [{ ...attempt, details: timing }] },
        },
      });
      const projection = projectProviderError(error);
      expect(projection.retryAfterMs).toBe(expected);
      expect(projection.errorBody).toContain(message);
    },
  );

  it("reserves room for retry timing after truncating a long SDK message", () => {
    const error = new APIError(
      429,
      undefined,
      "x".repeat(5000),
      new Headers({ "retry-after": "7" }),
    );
    const projection = projectProviderError(error);
    expect(projection.errorMessage).toHaveLength(4096);
    expect(projection.errorMessage).toMatch(/; Retry-After: 7 seconds$/);
  });
  it("normalizes string and finite-number provider error fields", () => {
    const error = { message: "  provider failure  ", code: 12.5, type: "  upstream  " };
    expect(projectProviderError(error)).toMatchObject({
      errorMessage: "provider failure",
      errorCode: "12.5",
      errorType: "upstream",
    });
    expect(
      projectProviderError({ message: "failed", code: Number.POSITIVE_INFINITY }),
    ).not.toHaveProperty("errorCode");
  });
  it("bounds repeated aliases without expanding the shared graph", () => {
    const shared = { detail: "safe" };
    expect(projectProviderError({ first: shared, second: shared }).errorMessage).toBe(
      '{"first":{"detail":"safe"},"second":"[Circular]"}',
    );
  });
  it.each(["sdk", "wrapped", "json", "redacted"] as const)(
    "selects a redacted upstream failure independently of the display preview (%s)",
    (shape) => {
      const message = "All target providers failed.";
      const last = {
        status: 503,
        details: { error: { message: "Invalid value", code: 503, param: "reasoning.effort" } },
      };
      const error = {
        message,
        trace: "x".repeat(600),
        attempts: [
          { status: 400, details: { error: { message: "x".repeat(600) } } },
          shape === "json"
            ? last
            : { ...last, request: { headers: { authorization: "Bearer synthetic-credential" } } },
        ],
      };
      const headers = new Headers({ "retry-after": "7" });
      const source =
        shape === "sdk"
          ? new APIError(400, error, undefined, headers)
          : {
              status: 400,
              message,
              body:
                shape === "wrapped" ? { error, trace: "y".repeat(600) } : JSON.stringify({ error }),
              headers,
            };
      const projection = projectProviderError(source);
      expect(projection).toMatchObject({ errorCode: "400", retryAfterMs: 7000 });
      expect(projection.errorMessage).toContain(message);
      expect(projection.errorBody?.length).toBeLessThanOrEqual(515);
      const serialized = JSON.stringify(projection);
      expect(serialized).not.toContain("synthetic-credential");
      if (shape === "redacted") {
        expect(projection.errorBody).toBe(malformed);
        expect(captureApiRejection(projection.errorMessage, projection).rejection).toEqual({
          message: "",
        });
        return;
      }
      expect(projection.errorBody).toMatch(/\.\.\. \[truncated\]$/);
      expect(serialized).not.toContain("Invalid value");
      const failure = captureApiRejection(projection.errorMessage, projection);
      expect(failure.rejection).toEqual({
        message: "Invalid value",
        code: "503",
        param: "reasoning.effort",
        upstreamStatus: 503,
      });
      expect(captureApiRejection("400 Unrelated error", projection).rejection).toBeUndefined();
      expect(
        captureApiRejection(projection.errorMessage, JSON.parse(serialized)).rejection,
      ).toBeUndefined();
    },
  );
  it.each([{ code: 503 }, { type: "overloaded_error" }])(
    "retains both labels of one failure through copy and replay (%j)",
    (labels) => {
      const error = {
        param: "reasoning.effort",
        message: "Invalid value",
        code: "invalid_value",
        type: "invalid_request_error",
      };
      const details = { ...labels, error };
      const message = JSON.stringify({ attempts: [{ details: { error } }] });
      for (const source of [
        new APIError(422, details, undefined, new Headers()),
        new APIError(400, { message, attempts: [{ details }] }, undefined, new Headers()),
        { status: 422, message: error.message, ...details },
      ]) {
        const projected = projectProviderError(source);
        const failure = captureApiRejection(projected.errorMessage, { ...projected });
        const replay = projectProviderError(rejectedModelRequestError(failure.message, failure));
        for (const current of [
          captureApiRejection(source.message, source),
          failure,
          captureApiRejection(replay.errorMessage, replay),
        ]) {
          expect(current.rejection).toMatchObject({
            ...error,
            additionalLabels: [String(Object.values(labels)[0])],
          });
        }
      }
    },
  );

  it.each([400, 503])(
    "preserves a matching upstream status alongside rendered JSON (%i)",
    (status) => {
      const attempts = [
        { status: 503, details: "Earlier failure" },
        {
          status: 422,
          details: { error: { message: "Invalid value", param: "reasoning.effort" } },
        },
      ];
      const message = JSON.stringify({ attempts });
      const error = { message, response: { status } };
      const source = new APIError(400, error, undefined, new Headers());
      const projected = projectProviderError(source);
      const wrapped = projectProviderError({
        status: 400,
        error,
        message,
        body: { message, attempts },
      });
      for (const failure of [
        captureApiRejection(source.message, source),
        captureApiRejection(projected.errorMessage, projected),
        captureApiRejection(wrapped.errorMessage, wrapped),
        captureApiRejection(source.message, { errorBody: error }),
      ]) {
        expect(failure.rejection).toEqual({
          message: "Invalid value",
          param: "reasoning.effort",
          upstreamStatus: status === 503 ? 503 : 422,
        });
      }
      const unrelated = { ...error, message: "Another failure" };
      expect(
        captureApiRejection(source.message, { errorBody: unrelated }).rejection?.upstreamStatus,
      ).toBe(422);
    },
  );

  it.each([
    [{}, { code: 503 }, { code: "503" }],
    [{}, { type: "overloaded_error" }, { type: "overloaded_error" }],
    [{}, { code: "invalid_api_key" }, { code: "invalid_api_key" }],
    [{}, { message: "Other failure", code: 503 }, {}],
    [{}, { param: "service_tier", code: 503 }, {}],
    [{ code: "invalid_value" }, { code: 503 }, { additionalLabels: ["503"] }],
    [
      { type: "invalid_request_error" },
      { type: "overloaded_error" },
      { additionalLabels: ["overloaded_error"] },
    ],
  ] as const)(
    "pairs rendered JSON only with its own final labels (%j, %j)",
    (shown, extra, expected) => {
      const detail = { message: "Invalid value", param: "reasoning.effort" };
      const last = (fields: object) => ({
        status: 422,
        details: { error: { ...detail, ...fields } },
      });
      const message = JSON.stringify({ attempts: [last(shown)] });
      const error = { message, attempts: [last({ code: "server_error" }), last(extra)] };
      const source = new APIError(400, error, undefined, new Headers());
      const projected = projectProviderError(source);
      const failure = captureApiRejection(projected.errorMessage, { ...projected });
      const replay = projectProviderError(rejectedModelRequestError(failure.message, failure));
      for (const record of [
        captureApiRejection(source.message, source),
        failure,
        captureApiRejection(replay.errorMessage, replay),
      ]) {
        expect(record.rejection).toEqual({ ...detail, upstreamStatus: 422, ...shown, ...expected });
      }
    },
  );

  it.each([
    [{}, 400, 503],
    [{ param: "service_tier" }, 400, 422],
    [{ message: "Different offer" }, 400, 422],
    [{ param: "service_tier" }, 429, 429],
  ] as const)(
    "separates response and final attempt status (%j, %i)",
    (extra, responseStatus, expected) => {
      const detail = { message: "Invalid value", param: "reasoning.effort" };
      const message = JSON.stringify({ attempts: [{ status: 422, details: detail }] });
      const error = {
        message,
        response: { status: responseStatus },
        attempts: [{ status: 503, details: { error: { ...detail, ...extra } } }],
      };
      const source = new APIError(400, error, undefined, new Headers());
      const projected = projectProviderError(source);
      for (const record of [
        captureApiRejection(source.message, source),
        captureApiRejection(source.message, JSON.stringify({ error })),
        captureApiRejection(projected.errorMessage, projected),
      ]) {
        expect(record.rejection).toEqual({ ...detail, upstreamStatus: expected });
      }
    },
  );

  it.each([undefined, "The request could not be processed."])(
    "keeps a typed rejection independent of a wrapper offer (%s)",
    (message) => {
      const error = { param: "reasoning.effort", code: "invalid_value", message };
      const wrapper = {
        error,
        message: "Unsupported reasoning effort. Supported values are: low.",
      };
      const source = new APIError(422, wrapper, undefined, new Headers());
      const projected = projectProviderError(source);
      const failure = captureApiRejection(projected.errorMessage, projected);
      const replay = projectProviderError(rejectedModelRequestError(failure.message, failure));
      for (const record of [
        captureApiRejection(source.message, source),
        captureApiRejection(source.message, JSON.stringify(wrapper)),
        failure,
        captureApiRejection(replay.errorMessage, replay),
      ]) {
        expect(record.rejection).toMatchObject({ ...error, message: message ?? "" });
      }
    },
  );

  it.each([0, 600, 5000, 17000])(
    "keeps the final attempt when the SDK displays the whole proxy body (%i extra bytes)",
    (length) => {
      const error = {
        trace: "x".repeat(length),
        attempts: [
          { status: 400, details: "Unsupported reasoning_effort. Supported values are: high." },
          { status: 503, details: "Invalid reasoning_effort" },
        ],
      };
      const source = new APIError(400, error, undefined, new Headers());
      const projected = projectProviderError(source);
      expect(captureApiRejection(projected.errorMessage, projected).rejection).toEqual({
        upstreamStatus: 503,
        message: "Invalid reasoning_effort",
      });
      expect(captureApiRejection("400 Unrelated error", projected).rejection).toBeUndefined();
    },
  );
  it.each([{ code: 503 }, { type: "overloaded_error" }])(
    "keeps the final proxy label when its message exceeds the preview (%j)",
    (label) => {
      const error = {
        message: "Proxy failed",
        attempts: [{ details: { error: { ...label, message: "x".repeat(600) } } }],
      };
      const projected = projectProviderError(new APIError(400, error, undefined, new Headers()));
      expect(projected.errorBody).toContain("[truncated]");
      expect(captureApiRejection(projected.errorMessage, projected).rejection).toMatchObject(
        "code" in label ? { code: "503" } : label,
      );
    },
  );
  it.each(["text", "json"])(
    "replays a %s rejection with its original preview and retry delay",
    (format) => {
      const error = {
        message: "Unsupported reasoning_effort. Supported values are: low.",
        trace: "x".repeat(600),
      };
      const headers = new Headers({ "retry-after": "5" });
      const first = projectProviderError(
        format === "json"
          ? new APIError(400, error, undefined, headers)
          : new APIError(400, undefined, error.message, headers),
      );
      if (format === "json") {
        expect(first.errorBody).toContain("[truncated]");
      } else {
        expect(first.errorBody).toBeUndefined();
      }
      expect(first.retryAfterMs).toBe(5000);
      const rejection = captureApiRejection(first.errorMessage, first);
      const replay = rejectedModelRequestError(rejection.message, {
        ...rejection,
        errorBody: first.errorBody,
      });
      expect(projectProviderError(replay)).toEqual(first);
    },
  );
  it("retains the upstream status when the last detail alone exceeds the preview", () => {
    const error = {
      message: "Proxy failed",
      attempts: [
        { status: 400, details: { error: { message: "first" } } },
        { status: 503, details: { error: { message: "x".repeat(600) } } },
      ],
    };
    const projected = projectProviderError(new APIError(400, error, undefined, new Headers()));
    expect(projected.errorBody?.length).toBeLessThanOrEqual(515);
    expect(captureApiRejection(projected.errorMessage, projected).rejection?.upstreamStatus).toBe(
      503,
    );
    const long = { ...error, message: "y".repeat(600) };
    const clipped = projectProviderError(new APIError(400, long, undefined, new Headers()));
    expect(clipped.errorBody).toContain("... [truncated]");
    expect(clipped.errorBody?.length).toBeLessThanOrEqual(515);
    const failure = captureApiRejection(clipped.errorMessage, clipped);
    expect(failure.rejection?.upstreamStatus).toBe(503);
    const replay = projectProviderError(
      rejectedModelRequestError(failure.message, {
        ...failure,
        errorBody: clipped.errorBody,
      }),
    );
    expect(captureApiRejection(replay.errorMessage, replay)).toEqual(failure);
    expect(replay.errorBody).toBe(clipped.errorBody);
  });
  it("does not split surrogate pairs when truncating response bodies", () => {
    const body = `${"x".repeat(499)}😀tail`;
    const error = Object.assign(new Error("502 status code (no body)"), { status: 502, body });
    expect(projectProviderError(error).errorBody).toBe(`${"x".repeat(499)}... [truncated]`);
  });
  it("keeps the rejection reason when bounding a redacted structured response body", () => {
    const projection = projectProviderError({
      status: 400,
      body: {
        error: { message: "Cache control limit exceeded" },
        trace: "x".repeat(5000),
      },
    });
    expect(projection.errorCode).toBe("400");
    expect(projection.errorMessage).toContain("400:");
    expect(projection.errorMessage).toContain("Cache control limit exceeded");
    expect(projection.errorMessage?.length).toBeLessThanOrEqual(4111);
    expect(projection.errorBody?.length).toBeLessThanOrEqual(515);
  });
  it("preserves known HTTP status with a short message and a response body", () => {
    const error = Object.assign(new Error("Provider request failed"), {
      status: 429,
      body: { error: { message: "Try later" } },
    });
    expect(projectProviderError(error)).toMatchObject({
      errorMessage: "429: Provider request failed",
      errorCode: "429",
    });
  });
  it("bounds repeated structured diagnostic fragments before extraction", () => {
    expect(projectProviderError("{}".repeat(8193)).errorMessage).toBe(
      "[Oversized diagnostic JSON redacted]",
    );
  });
  it.each([
    [
      "credential in a JSON message prefix",
      new Error('Provider token=abcdefghijklmnop : {"b64_json":"QUJDRA=="}'),
      'Provider token=<redacted> : {"b64_json":"<redacted>"}',
    ],
    [
      "harmless JSON before sensitive JSON",
      new Error('meta {"ok":true} payload {"type":"video","data":"QUJDRA=="}'),
      'meta {"ok":true} payload {"data":{"bytes":4,"redacted":"<redacted>"},"type":"video"}',
    ],
  ])("redacts media from %s", (_name, error, expected) => {
    expect(projectProviderError(error).errorMessage).toBe(expected);
  });
  it("redacts media arrays containing string chunks", () => {
    expect(JSON.stringify(projectBody({ videoFrames: ["QUJDRA=="] }))).not.toMatch(
      /QUJDRA==|65,66,67,68/u,
    );
  });
  it.each([
    [
      "MIME-qualified file URI",
      '{"mimeType":"video/mp4","fileUri":"https://media.invalid/signed"}',
      "https://media.invalid/signed",
    ],
    ["audio wrapper bytes", '{"audio":{"bytes":[65,66,67,68]}}', "[65,66,67,68]"],
    ["array following a JSON literal", '[true,{"b64_json":"QUJDRA=="}]', "QUJDRA=="],
  ])("redacts %s from a JSON response-body string", (_name, body, leaked) => {
    expect(JSON.stringify(projectBody(body))).not.toContain(leaked);
  });
  it("canonicalizes sensitive JSON with duplicate credential values", () => {
    const body = '{"name":"password","value":"actual-secret","value":"<redacted>"}';
    expect(projectBody(body).errorBody).toBe('{"name":"password","value":"<redacted>"}');
  });
  it("fails closed for a malformed payload in bracketed diagnostic text", () => {
    expect(projectBody('[ERROR] payload "type":"video","data":"QUJDRA=="').errorBody).toBe(
      malformed,
    );
  });
  it("fails closed for malformed JSON response-body strings", () => {
    const projected = projectBody('{"type":"video","data":"QUJDRA=="');
    expect(JSON.stringify(projected)).not.toContain("QUJDRA==");
    expect(projected.errorBody).toBe(malformed);
  });
  it("does not invoke hostile terminal-field accessors without a host", () => {
    const error = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(error, "safe", { enumerable: true, value: "connection failed" });
    for (const key of ["status", "body", "message"]) {
      Object.defineProperty(error, key, {
        enumerable: true,
        get: () => {
          throw new Error(`${key} getter`);
        },
      });
    }
    expect(projectProviderError(error).errorMessage).toContain("connection failed");
  });
  it("never throws when a proxy revokes itself after descriptor collection", () => {
    const revocable = Proxy.revocable([], {
      ownKeys: Reflect.ownKeys,
      getOwnPropertyDescriptor(target, key) {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (key === "length") {
          revocable.revoke();
        }
        return descriptor;
      },
    });
    const projected = projectProviderError(revocable.proxy);
    expect(projected.stopReason).toBe("error");
    expect(projected.errorMessage).toBe("[Unserializable]");
  });
  it("caps descriptor reads from hostile objects", () => {
    let descriptorReads = 0;
    const keys = Array.from({ length: 1_000 }, (_, index) => `field${index}`);
    const error = new Proxy(
      {},
      {
        ownKeys: () => keys,
        getOwnPropertyDescriptor: (_target, key) => {
          descriptorReads += 1;
          return { configurable: true, enumerable: true, value: String(key) };
        },
      },
    );
    expect(projectProviderError(error).stopReason).toBe("error");
    expect(descriptorReads).toBe(64 + 7);
  });
  it("caps descriptor reads across a branching hostile graph", () => {
    let descriptorReads = 0;
    const keys = Array.from({ length: 64 }, (_, index) => `field${index}`);
    const createNode = (): object =>
      new Proxy(
        {},
        {
          ownKeys: () => keys,
          getOwnPropertyDescriptor: () => {
            descriptorReads += 1;
            return { configurable: true, enumerable: true, value: createNode() };
          },
        },
      );
    expect(projectProviderError(createNode()).stopReason).toBe("error");
    expect(descriptorReads).toBe(64 * 64 + 13);
  });
  it.each([
    ["value", "late-discriminator-secret", "name", "api_key"],
    ["data", "QUJDRA==", "type", "video"],
  ])("redacts %s when its discriminator falls beyond the field cap", (field, value, key, kind) => {
    const error: Record<string, unknown> = { [field]: value };
    for (let index = 0; index < 63; index += 1) {
      error[`field${index}`] = index;
    }
    error[key] = kind;
    expect(serialize(error)).not.toContain(value);
  });
  it("redacts ArrayBuffer media bytes without an installed host", () => {
    const error = Object.assign(new Error("502 status code (no body)"), {
      status: 502,
      body: { type: "video", data: new Uint8Array([7, 8, 9]).buffer },
    });
    const projected = projectProviderError(error);
    const serialized = JSON.stringify(projected);
    expect(projected.errorMessage).toContain("502:");
    expect(serialized).toContain("<redacted>");
    expect(serialized).not.toMatch(/"[0-9]+":(?:[0-9]+|\{)/u);
  });
  it("redacts a bare Buffer response body by value", () => {
    const projected = projectBody(Buffer.from([1, 2, 3]));
    const summary = '{"bytes":3,"redacted":"<redacted>"}';
    expect(projected.errorMessage).toBe(`500: ${summary}`);
    expect(projected.errorBody).toBe(summary);
    expect(JSON.stringify(projected)).not.toMatch(/"[0-9]+":(?:[0-9]+|\{)/u);
  });
  it("redacts credentials from terminal fields without an installed host", () => {
    const bearer = ["not", "a", "bearer", "credential"].join("-");
    const apiKey = ["not", "an", "api", "key"].join("-");
    const jwt = [
      "eyJub3QiLCJhIjoicmVhbCIsImp3dCI6dHJ1ZX0",
      "bm90LXJlYWwtc2lnbmF0dXJl",
      "bm90LXJlYWwtc2lnbmF0dXJl",
    ].join(".");
    const cookie = ["not", "a", "session", "cookie", "value"].join("-");
    const projected = projectProviderError({
      status: 400,
      body: {
        authorization: `Bearer ${bearer}`,
        apiKey,
        details: [`Bearer ${bearer}`, jwt, `session=${cookie}`],
      },
    });
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain(bearer);
    expect(serialized).not.toContain(apiKey);
    expect(serialized).not.toContain(jwt);
    expect(serialized).not.toContain(cookie);
    expect(serialized).toContain("Bearer <redacted>");
    expect(serialized).toContain("<redacted-jwt>");
    expect(serialized).toContain("session=<redacted>");
  });
  it("keeps the package-safe snapshot when host strengthening throws", () => {
    const secret = "package-owned-fallback-secret";
    const previous = configureProviderErrorRedactor(() => {
      throw new Error("redactor failed");
    });
    try {
      const projected = projectProviderError({
        message: "provider failed",
        body: { apiKey: secret },
      });
      expect(projected.errorMessage).toBe("provider failed");
      expect(JSON.stringify(projected)).not.toContain(secret);
    } finally {
      configureProviderErrorRedactor(previous);
    }
  });
  it.each(["JSESSIONID=0123456789abcdef", 'token="abcdefghijklmnop"'])(
    "redacts loose credential pair in %s",
    (value) => {
      expect(projectProviderError(value).errorMessage).not.toMatch(
        /0123456789abcdef|sk-0123456789012345|abcdefghijklmnop/u,
      );
    },
  );
  it("redacts arbitrary credential names inside cookie headers", () => {
    expect(projectProviderError("Cookie: sid=abc123").errorMessage).toMatch(
      /^(?:Set-)?Cookie: <redacted>$/u,
    );
  });
  it.each(["x-api-key: sk-0123456789012345", "{'Authorization': 'ApiKey 0123456789abcdef'}"])(
    "redacts credential header %s",
    (header) => {
      expect(projectProviderError(header).errorMessage).not.toMatch(
        /sk-0123456789012345|0123456789abcdef/u,
      );
    },
  );
});
