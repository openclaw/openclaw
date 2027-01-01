import { projectProviderError } from "@openclaw/ai/internal/shared";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { prepareThinkingPolicy } from "../../auto-reply/thinking.js";
import { captureApiRejection } from "../../shared/assistant-error-format.js";
import { withLocalServiceResponseDiagnostics } from "../provider-local-service-response.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { pickFallbackThinkingLevel, resolveThinkingRetry } from "./thinking.js";

const example = makeProviderModelFixture<"openai-completions">({
  provider: "example",
  api: "openai-completions",
  id: "example",
  baseUrl: "https://example.invalid/v1",
  reasoning: true,
});

describe("pickFallbackThinkingLevel", () => {
  it.each([
    ["large object", 400, "medium"],
    ["large object", 503, undefined],
    ["opaque JSON", 400, undefined],
    ["opaque JSON", 503, undefined],
    ["truncated history", 503, undefined],
    ["truncated list", 503, undefined],
  ] as const)("never borrows a wrapper offer from a %s (%s)", (shape, status, expected) => {
    const message = "Unsupported reasoning_effort. Supported values are: low.";
    const detail = {
      message: "Unsupported value. Supported values are: medium.",
      param: "reasoning.effort",
    };
    const earlier =
      shape === "truncated history"
        ? Array.from({ length: 66 }, () => ({ status: 400, details: { message } }))
        : [];
    const error = {
      message,
      trace:
        shape === "truncated list"
          ? Array.from({ length: 66 }, () => ({}))
          : shape === "truncated history"
            ? ""
            : "x".repeat(17_000),
      attempts: [...earlier, { status, details: { error: detail } }],
    };
    const projection = projectProviderError({
      status: 400,
      message,
      body: shape === "opaque JSON" ? JSON.stringify({ error }) : { error },
    });
    if (shape === "large object" || shape === "opaque JSON") {
      expect(projection.errorBody).toBe("[Oversized diagnostic JSON redacted]");
    }
    expect(
      pickFallbackThinkingLevel({
        ...captureApiRejection(projection.errorMessage, projection),
        attempted: new Set(["high"]),
      }),
    ).toBe(expected);
  });

  it("keeps the last plain-text offer before a transport retry delay", () => {
    const message = "400 Unsupported reasoning_effort. Supported values are: medium, low.";
    expect(
      pickFallbackThinkingLevel({
        message: message + "; Retry-After: 5 seconds",
        attempted: new Set(["high", "medium"]),
      }),
    ).toBe("low");
  });

  it.each([
    [{ code: 503 }, undefined],
    [{ code: "429" }, undefined],
    [{ type: "overloaded_error" }, undefined],
    [{ code: "invalid_api_key" }, undefined],
    [{ code: 422 }, { level: "low" }],
  ] as const)("honors all labels of the selected failure (%j)", (labels, expected) => {
    const error = {
      param: "reasoning.effort",
      code: "invalid_value",
      type: "invalid_request_error",
      message: "Invalid value. Supported values are: low.",
    };
    const earlier = { code: 503, details: { error } };
    for (const last of [{ ...labels, details: { error } }, { details: { ...labels, error } }]) {
      const body = { code: "server_error", attempts: [earlier, last] };
      const message = JSON.stringify(body);
      const projected = projectProviderError({ status: 400, message, body });
      for (const failure of [
        { message },
        { message: JSON.stringify({ ...labels, error }) },
        captureApiRejection(projected.errorMessage, projected),
      ]) {
        expect(resolveThinkingRetry({ ...failure, attempted: new Set(["high"]) })).toEqual(
          expected,
        );
      }
    }
  });

  it("honors failure labels from either copy of the same effort rejection", async () => {
    const validation = { code: "invalid_value", type: "invalid_request_error" };
    const attempt = (labels: object) => ({
      status: 422,
      details: {
        error: {
          ...labels,
          param: "reasoning.effort",
          message: "Unsupported value. Supported values are: low.",
        },
      },
    });
    await fc.assert(
      fc.property(
        fc.constantFrom(503, "429", "invalid_api_key", "server_error", "invalid_prompt"),
        fc.constantFrom("invalid_request_error", "overloaded_error", "authentication_error"),
        (code, type) => {
          const other = { code, type };
          const expected =
            code === "invalid_prompt" && type === "invalid_request_error"
              ? { level: "low" }
              : undefined;
          for (const [shown, attached] of [
            [validation, other],
            [other, validation],
          ] as const) {
            const message = JSON.stringify({ attempts: [attempt(shown)] });
            const body = { message, attempts: [attempt({ code: 503 }), attempt(attached)] };
            const projected = projectProviderError({ status: 400, message, body });
            for (const failure of [
              captureApiRejection(message, { errorBody: body }),
              captureApiRejection(projected.errorMessage, projected),
            ]) {
              expect(resolveThinkingRetry({ ...failure, attempted: new Set(["high"]) })).toEqual(
                expected,
              );
            }
          }
        },
      ),
      { numRuns: 64, seed: 25122026 },
    );
  });

  it("uses the selected proxy path independently of nested traces and routing notes", async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.constantFrom(400, 422, 401, 429, 503),
            fc.constantFrom("attempt", "details", "error"),
            fc.constantFrom("status", "statusCode"),
            fc.boolean(),
          ),
          { minLength: 1, maxLength: 4 },
        ),
        fc.constantFrom("reasoning.effort", "reasoning.summary"),
        fc.integer({ min: 0, max: 1024 }),
        fc.boolean(),
        (statuses, param, size, note) => {
          const message = "Unsupported reasoning_effort. Supported values are: low.";
          let error: Record<string, unknown> = {
            message: "Unsupported value. Supported values are: low.",
            param,
          };
          for (const [status, source, field, response] of statuses.toReversed()) {
            const details: Record<string, unknown> = { error };
            const attempt: Record<string, unknown> = { details };
            if (source !== "attempt") {
              attempt.status = 400;
            }
            const targets = { attempt, details, error };
            // A validation wrapper can share a record with the upstream response.
            Object.assign(
              targets[source],
              response
                ? { status: 400, response: { [field]: status } }
                : { [field]: status, response: { statusCode: 422 } },
            );
            error = { message, trace: "x".repeat(size), attempts: [{ status: 503 }, attempt] };
          }
          const projection = projectProviderError({
            status: 400,
            message,
            error: { ...error, ...(note ? { metadata: { raw: "Routing note" } } : {}) },
          });
          const retry = pickFallbackThinkingLevel({
            ...captureApiRejection(projection.errorMessage, projection),
            attempted: new Set(["high"]),
          });
          const valid =
            param === "reasoning.effort" && statuses.every(([s]) => s === 400 || s === 422);
          expect(retry).toBe(valid ? "low" : undefined);
        },
      ),
      { numRuns: 512, seed: 25122027 },
    );
  });

  it("preserves the rejected field and status independently of unrelated metadata", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom("reasoning.effort", "reasoning.summary", "service_tier"),
        fc.constantFrom(400, 422, 429, 503),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 1_024 }),
        (param, status, proxy, nested, length) => {
          const trace = "x".repeat(length);
          const detail = {
            param,
            message: "Reasoning is required. Supported values are: low.",
            trace,
          };
          const error = proxy
            ? {
                message: "Proxy rejected request.",
                trace,
                attempts: [{ status, details: { error: detail } }],
              }
            : detail;
          const projection = projectProviderError({
            status: proxy ? 400 : status,
            message: error.message,
            body: nested ? { error, trace } : error,
          });
          const decision = resolveThinkingRetry({
            ...captureApiRejection(projection.errorMessage, projection),
            attempted: new Set(["off"]),
          });
          const retry = param === "reasoning.effort" && (status === 400 || status === 422);
          expect(decision).toEqual(retry ? { level: "low" } : undefined);
        },
      ),
      { numRuns: 256, seed: 25122026 },
    );
  });

  it.each([
    [400, 422, "low"],
    [503, 400, undefined],
    [400, 429, undefined],
  ] as const)("checks both proxy statuses (%s and %s)", (outer, inner, expected) => {
    const error = {
      param: "reasoning.effort",
      message: "Unsupported value. Supported values are: low.",
    };
    const nested = { error: { attempts: [{ status: inner, details: { error } }] } };
    const proxy = { message: "Proxy failed", attempts: [{ status: outer, details: nested }] };
    for (const failure of [
      { message: JSON.stringify({ error: proxy }) },
      { message: "400 " + JSON.stringify({ attempts: proxy.attempts }) },
      { message: "API error (400): " + JSON.stringify({ error: { attempts: proxy.attempts } }) },
      captureApiRejection(proxy.message, JSON.stringify(proxy)),
    ]) {
      expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) })).toBe(
        expected,
      );
    }
  });

  it.each([
    { status: 400, response: { status: 503 } },
    { status: 200, statusCode: 429 },
    { status: 401, response: { statusCode: 422 } },
  ])("keeps an upstream HTTP failure on the matching response body (%j)", (fields) => {
    const message = "Unsupported reasoning_effort. Supported values are: low.";
    const attempt = { status: 400, details: { message } };
    for (const body of [
      { ...fields, error: { message, attempts: [attempt] } },
      { error: { ...fields, message } },
    ]) {
      const projected = projectProviderError({ status: 400, message, body });
      for (const failure of [
        { message: "400 " + JSON.stringify(body) },
        captureApiRejection("400 " + message, JSON.stringify(body)),
        captureApiRejection(projected.errorMessage, projected),
      ]) {
        expect(resolveThinkingRetry({ ...failure, attempted: new Set(["high"]) })).toBeUndefined();
      }
    }
  });

  it.each([
    [{ status: 429 }, undefined],
    [{ statusCode: 503 }, undefined],
    [{ response: { status: 502 } }, undefined],
    [{ status: 400, response: { status: 503 } }, undefined],
    [{ status: 422, statusCode: 429 }, undefined],
    [{ status: 503, response: { statusCode: 400 } }, undefined],
    [{ status: 400, response: { statusCode: 422 } }, "low"],
    [{ status: 422 }, "low"],
  ] as const)("respects the SDK error status %j when the message omits it", (fields, expected) => {
    const message = "Unsupported value. Supported values are: low.";
    const error = Object.assign(new Error(message), { param: "reasoning.effort", ...fields });
    const projected = projectProviderError(error);
    for (const failure of [
      captureApiRejection(message, error),
      captureApiRejection(projected.errorMessage, projected),
    ]) {
      expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) })).toBe(
        expected,
      );
    }
  });

  it.each([
    ["429 ", { status: 400, param: "reasoning_effort" }, undefined],
    ["", { status: 503 }, undefined],
    ["", { status: 422 }, "low"],
    ["", { status: 503, message: "unrelated" }, "low"],
  ] as const)("matches status to the displayed error (%s%j)", (prefix, fields, expected) => {
    const message = "Unsupported reasoning_effort. Supported values are: low.";
    const detail = JSON.stringify({ message, ...fields });
    expect(
      pickFallbackThinkingLevel({
        ...captureApiRejection(prefix + message, detail),
        attempted: new Set(["high"]),
      }),
    ).toBe(expected);
  });

  it.each([
    ["invalid_prompt: ", "low"],
    ["Error Code invalid_prompt: ", "low"],
    ["different_code: ", undefined],
  ] as const)("matches only the diagnostic's own Responses code (%s)", (prefix, expected) => {
    const message = "Unsupported value. Supported values are: low.";
    const error = { code: "invalid_prompt", param: "reasoning.effort", message };
    const failure = captureApiRejection(prefix + message, JSON.stringify(error));
    expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) })).toBe(expected);
  });

  it.each([
    ["reasoning.effort", "invalid_value", 422, true],
    ["reasoning_effort", "invalid_value", 400, true],
    ["thinking.level", "invalid_value", 422, true],
    ["reasoning.effort", "invalid_api_key", 400, false],
    ["reasoning.effort", "invalid_value", 503, false],
    ["reasoning", "invalid_value", 422, false],
    ["reasoning.summary", "invalid_value", 422, false],
    ["service_tier", "invalid_value", 422, false],
  ] as const)(
    "records only typed effort rejections without an offer (%s, %s, %i)",
    (param, code, status, rejected) => {
      for (const message of ["The request could not be processed.", undefined]) {
        const error = { param, code, message };
        for (const body of [{ error }, { attempts: [{ status, details: { error } }] }]) {
          const failure = {
            message: status + " " + JSON.stringify(body),
            attempted: new Set(["high"] as const),
          };
          expect(resolveThinkingRetry(failure)).toStrictEqual(
            rejected ? { level: undefined } : undefined,
          );
        }
      }
    },
  );

  it("does not change effort for a code-prefixed summary failure", () => {
    const message = "Reasoning is required.";
    const error = { code: "invalid_prompt", param: "reasoning.summary", message };
    const failure = captureApiRejection("Error Code invalid_prompt: " + message, {
      errorBody: JSON.stringify(error),
      errorCode: error.code,
    });
    expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["off"]) })).toBeUndefined();
  });

  it.each([
    { code: "invalid_api_key" },
    { type: "authentication_error" },
    { code: "model_not_found" },
    { code: "insufficient_quota" },
    { message: "Invalid API key. Requested reasoning_effort: high." },
    { message: "Unknown model. Requested reasoning_effort: high. Supported values are: low." },
  ])("never records an account or model refusal as an effort rejection (%j)", (fields) => {
    const error = {
      message: "Invalid reasoning_effort. Supported values are: low.",
      ...fields,
    };
    const proxy = { message: "Proxy failed", attempts: [{ details: { error } }] };
    for (const diagnostic of [error, proxy]) {
      const projected = projectProviderError({
        status: 400,
        message: diagnostic.message,
        error: diagnostic,
      });
      for (const failure of [
        { message: "400 " + JSON.stringify({ error: diagnostic }) },
        captureApiRejection(projected.errorMessage, projected),
      ]) {
        expect(resolveThinkingRetry({ ...failure, attempted: new Set(["high"]) })).toBeUndefined();
      }
    }
  });

  it.each([
    { code: "server_error" },
    { code: "rate_limit_exceeded" },
    { type: "overloaded_error" },
  ])("keeps transient diagnostics out of the effort retry chain (%j)", (fields) => {
    const message = "Unsupported value. Supported values are: low.";
    const error = { message, param: "reasoning.effort", ...fields };
    for (const info of [
      captureApiRejection(message, JSON.stringify({ error })),
      { message: JSON.stringify({ error }) },
    ]) {
      expect(pickFallbackThinkingLevel({ ...info, attempted: new Set(["high"]) })).toBeUndefined();
    }
  });

  it.each([
    ["The requested parameter is not supported for this model", undefined],
    ["Unsupported value: high. Supported values are: low.", "low"],
  ] as const)(
    "uses only explicit offers with an unsupported_parameter code (%s)",
    (message, expected) => {
      const error = { message, param: "reasoning.effort", code: "unsupported_parameter" };
      for (const info of [
        captureApiRejection(message, { error }),
        { message: JSON.stringify({ error }) },
      ]) {
        expect(pickFallbackThinkingLevel({ ...info, attempted: new Set(["high"]) })).toBe(expected);
      }
    },
  );

  it.each([
    ["glm-5.1", "low"],
    ["glm-5.2", undefined],
    ["glm-5.3", undefined],
  ] as const)("uses the active %s offer for an on-only retry", (id, expected) => {
    const model = { ...example, provider: "zai", id };
    const policy = prepareThinkingPolicy({
      provider: model.provider,
      model: id,
      catalog: [model],
      agentRuntime: "openclaw",
    });
    const pick = (attempt: "off" | "low", offered: string) =>
      pickFallbackThinkingLevel({
        model,
        message: `Unsupported reasoning_effort. Supported values are: ${offered}.`,
        attempted: new Set([attempt]),
        canRetry: policy.canRetry,
        retryOnLevel: policy.retryOnLevel,
      });
    expect(pick("off", "on")).toBe(expected);
    expect(pick("low", "on")).toBeUndefined();
    // GLM 5.2 encodes low and high alike. Max is distinct on both scalar routes.
    expect(pick("low", "max")).toBe(expected ? undefined : "max");
  });

  it("returns undefined for undefined message", () => {
    expect(pickFallbackThinkingLevel({ message: undefined, attempted: new Set() })).toBeUndefined();
  });

  it("never opts into a turn mode from a provider's suggested alternatives", () => {
    expect(
      pickFallbackThinkingLevel({
        message:
          'Unsupported reasoning_effort. Supported values are: "persistent", "ultra", "medium"',
        attempted: new Set(),
      }),
    ).toBe("medium");
  });

  it("recognizes an unquoted effort followed by punctuation", () => {
    expect(
      pickFallbackThinkingLevel({
        message: "Unsupported reasoning_effort. Supported values are: low;",
        attempted: new Set(["high"]),
      }),
    ).toBe("low");
  });

  it("reads the supported efforts from a structured API error", () => {
    const error = {
      message: "Reasoning is mandatory for this endpoint. Supported values are: low.",
      type: "invalid_request_error",
      code: "bad_input",
    };
    expect(
      pickFallbackThinkingLevel({
        message: `400 ${JSON.stringify({ error })}`,
        attempted: new Set(["high"]),
        canRetry: (level) => level === "high" || level === "low",
      }),
    ).toBe("low");
  });

  it("uses the rejected parameter when the structured message only lists values", () => {
    const pick = (param: string) =>
      pickFallbackThinkingLevel({
        message: `400 ${JSON.stringify({ error: { param, message: "Unsupported value. Supported values are: low." } })}`,
        attempted: new Set(["high"]),
      });
    expect(pick("reasoning_effort")).toBe("low");
    expect(pick("service_tier")).toBeUndefined();
  });

  it.each([
    ["reasoning", "reasoning.effort", "low"],
    ["reasoning", "reasoning effort 'high' for reasoning summaries", "low"],
    ["reasoning", "reasoning summaries for reasoning effort 'high'", undefined],
    ["thinking", "thinking.level", "low"],
    ["think", "think value", "low"],
    ["reasoning", "value", undefined],
    ["reasoning.summary", "reasoning.effort", undefined],
    ["service_tier", "reasoning.effort", undefined],
  ] as const)("checks %s against its own message about %s", (param, field, expected) => {
    const error = { param, message: `Unsupported ${field}. Supported values are: low.` };
    expect(
      pickFallbackThinkingLevel({
        message: `400 ${JSON.stringify({ error })}`,
        attempted: new Set(["high"]),
      }),
    ).toBe(expected);
  });

  it.each([
    ["reasoning.summary", "Reasoning is mandatory", undefined],
    ["service_tier", "Reasoning is required", undefined],
    ["reasoning", "Reasoning summaries cannot be disabled", undefined],
    ["thinking", "This endpoint requires reasoning summaries", undefined],
    ["reasoning", "This model requires reasoning.summary, not reasoning effort.", undefined],
    ["reasoning.summary", "This model requires reasoning.", undefined],
    ["reasoning", "Reasoning is mandatory", "minimal"],
    ["reasoning.effort", "Reasoning cannot be disabled", "minimal"],
    ["reasoning.enabled", "Reasoning is required", "minimal"],
    ["thinking.type", "Reasoning is mandatory", "minimal"],
    ["chat_template_kwargs.enable_thinking", "Reasoning cannot be disabled", "minimal"],
  ] as const)("scopes a mandatory rejection to %s (%s)", (param, message, expected) => {
    expect(
      pickFallbackThinkingLevel({
        message: `400 ${JSON.stringify({ error: { param, message } })}`,
        attempted: new Set(["off"]),
      }),
    ).toBe(expected);
  });

  it.each(["400 Reasoning summaries cannot be disabled", "This model requires reasoning_summary"])(
    "leaves effort alone for a summary-only error: %s",
    (message) => {
      expect(pickFallbackThinkingLevel({ message, attempted: new Set(["off"]) })).toBeUndefined();
    },
  );

  it.each(["Unsupported parameter: 'reasoning_effort'.", "reasoning_effort is not supported"])(
    "never offers another value for a rejected parameter (%s)",
    (message) => {
      expect(pickFallbackThinkingLevel({ message, attempted: new Set(["high"]) })).toBeUndefined();
    },
  );

  it.each([
    "The 'reasoning.effort' parameter is not supported",
    "Reasoning summaries cannot be disabled for models with reasoning effort enabled",
    "Reasoning summaries are not supported for this reasoning effort.",
    "Reasoning summaries are unsupported for this reasoning effort. Supported values are: low.",
    "The provided summary is invalid for this reasoning effort. Supported values are: low.",
    "The summary is not supported with this reasoning effort.",
    "Models with reasoning effort enabled require reasoning summaries. Supported values are: low.",
    "429 Rate limit exceeded for reasoning effort. Supported values are: low.",
    "503 Unsupported reasoning_effort. Supported values are: low.",
    "server_error: 503 Unsupported reasoning_effort. Supported values are: low.",
    "overloaded_error: Unsupported reasoning_effort. Supported values are: low.",
    "Rate limit exceeded for reasoning effort. Supported values are: low.",
    "Request timed out for reasoning effort. Supported values are: low.",
  ])("ignores unrelated requests to change effort (%s)", (message) => {
    expect(pickFallbackThinkingLevel({ message, attempted: new Set(["high"]) })).toBeUndefined();
  });

  it.each([
    "Invalid service tier with reasoning effort high. Summaries are optional.",
    "Invalid service tier with reasoning effort high. Supported values are: low.",
    "Unsupported region for reasoning.effort 'high'.",
    "The requested service tier for this reasoning effort is not supported.",
    "Reasoning effort high. Invalid response format.",
    "The reasoning effort is high. Reasoning summaries are unsupported.",
    "Reasoning effort is enabled. The summary is not supported.",
    "The reasoning effort is high. Unsupported summary. Supported values are: 'low'.",
  ])(
    "never records an effort rejection from a description of the current value (%s)",
    (message) => {
      expect(resolveThinkingRetry({ message, attempted: new Set(["high"]) })).toBeUndefined();
    },
  );

  it("keeps the supported offer for a template's explicit effort", () => {
    const error = {
      param: "chat_template_kwargs.reasoning_effort",
      message: "Unsupported reasoning effort. Supported values are: low.",
    };
    expect(
      pickFallbackThinkingLevel({
        message: JSON.stringify({ error }),
        attempted: new Set(["high"]),
      }),
    ).toBe("low");
  });

  it.each([
    ["Reasoning mode cannot be disabled. Summaries are optional.", "minimal"],
    ["Summaries are optional. Reasoning mode cannot be disabled.", "minimal"],
    [
      "Reasoning mode cannot be disabled. Summaries are optional. Supported values are: low.",
      "low",
    ],
  ])("keeps mandatory reasoning recovery through a summary note (%s)", (message, expected) => {
    expect(pickFallbackThinkingLevel({ message, attempted: new Set(["off"]) })).toBe(expected);
  });

  it.each([
    "Reasoning is required. Reasoning summaries are optional.",
    "Reasoning is required, while reasoning summaries are optional.",
    "Reasoning is required while reasoning summaries are optional.",
    "Reasoning summaries are optional but reasoning is required.",
    "Reasoning summaries are optional but this model requires reasoning.",
    "This model requires reasoning but reasoning summaries are optional.",
    "Reasoning summaries are optional but reasoning cannot be disabled.",
    "Reasoning summaries are optional but reasoning effort 'off' is not supported.",
    "Reasoning is required, even when reasoning summaries are disabled. Unsupported reasoning effort 'off'.",
    "Invalid value for 'reasoning.effort' with reasoning summaries enabled.",
    "Invalid value 'off' for reasoning.effort. Reasoning summaries are optional.",
    "Invalid model parameter: reasoning_effort. Summaries are optional.",
    "Unsupported value: 'off' is not supported with the 'reasoning_effort' parameter.",
    "Invalid reasoning effort for this service tier.",
    "Unsupported reasoning effort when service tier is set. Summaries are optional.",
    "Reasoning effort 'off' is not supported with reasoning summaries.",
  ])("keeps an explicit effort offer alongside a summary reference (%s)", (prefix) => {
    const error = {
      param: "reasoning",
      message: `${prefix} Supported values are: low.`,
    };
    expect(
      pickFallbackThinkingLevel({
        message: `400 ${JSON.stringify({ error })}`,
        attempted: new Set(["off"]),
      }),
    ).toBe("low");
  });

  it.each([
    "Unsupported reasoning.effort. Supported values are: low. Reasoning summaries are optional.",
    "Unsupported reasoning_effort. Supported values are: 'low' (summaries are optional).",
    "Unsupported reasoning_effort. Supported values are: low (summaries are optional).",
    "Unsupported value: 'reasoning.effort'. Supported values are: low when summaries are enabled.",
    "Invalid reasoning.effort. Supported values are: 'low' with reasoning summaries enabled.",
  ])("retains the offer when its description mentions summaries (%s)", (message) => {
    expect(
      pickFallbackThinkingLevel({
        message,
        attempted: new Set(["high"]),
        canRetry: (level) => level === "low",
      }),
    ).toBe("low");
  });

  it.each([
    { status: 400 },
    { status: 429 },
    { status: 503, details: "Unavailable" },
    { status: 429, details: { error: { code: "rate_limit_exceeded" } } },
    { details: { message: "Reasoning is required.", param: "reasoning.summary" } },
  ])("ignores a wrapper effort offer after the final failure (%j)", (last) => {
    const message = "Unsupported reasoning effort. Supported values are: low.";
    const error = { message, param: "reasoning.effort", attempts: [last] };
    for (const failure of [
      { message: JSON.stringify({ error }) },
      captureApiRejection(message, JSON.stringify(error)),
    ]) {
      expect(
        pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) }),
      ).toBeUndefined();
    }
  });

  it.each([
    [{ status: 400 }, "", "low"],
    [{ status: 503 }, "", undefined],
    [{}, "422 ", "low"],
    [{}, "503 ", undefined],
  ] as const)(
    "uses the final plain-text offer only after a validation status (%j %s)",
    (fields, prefix, expected) => {
      const message = "Unsupported reasoning effort. Supported values are: low.";
      const error = { message, attempts: [{ ...fields, details: prefix + message }] };
      for (const failure of [
        { message: JSON.stringify({ error }) },
        captureApiRejection(message, JSON.stringify(error)),
      ]) {
        expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) })).toBe(
          expected,
        );
      }
    },
  );

  it.each(["", "; Retry-After: 7 seconds"])(
    "takes both fields from the final proxy attempt with suffix %j",
    (suffix) => {
      const rejection = (param: string, value: string) => ({
        details: {
          error: { param, message: `Unsupported value. Supported values are: ${value}.` },
        },
      });
      const pick = (first: string, last: string) => {
        const attempts = [rejection(first, "high"), rejection(last, "low")];
        const error = { message: "All target providers failed.", attempts };
        return pickFallbackThinkingLevel({
          message: `400 ${JSON.stringify({ error })}${suffix}`,
          attempted: new Set(["high"]),
        });
      };
      expect(pick("reasoning_effort", "service_tier")).toBeUndefined();
      expect(pick("service_tier", "reasoning_effort")).toBe("low");
    },
  );

  it.each([
    ["off", "high"],
    ["high", "low"],
  ] as const)(
    "does not resend the agent's mapped %s when the provider suggests %s",
    (level, value) => {
      expect(
        pickFallbackThinkingLevel({
          message: `Unsupported reasoning_effort. Supported values are: ${value}.`,
          model: {
            ...example,
            thinkingLevelMap: { off: "low", low: "high" },
            compat: { supportedReasoningEfforts: ["low", "high"] },
          },
          attempted: new Set([level]),
          canRetry: (candidate) =>
            candidate === "low" || candidate === "off" || candidate === "high",
        }),
      ).toBeUndefined();
    },
  );

  it("matches an ordinary alternative to its permitted provider alias only once", () => {
    const model = {
      ...example,
      id: "test-model",
      thinkingLevelMap: { minimal: "on", low: "on" },
    } as const;
    const pick = (attempted: Set<"low" | "high">) =>
      pickFallbackThinkingLevel({
        message: "Unsupported reasoning_effort. Supported values are: on.",
        model,
        attempted,
        canRetry: (level) => level === "minimal" || level === "high",
      });
    expect(pick(new Set(["high"]))).toBe("minimal");
    expect(pick(new Set(["low"]))).toBeUndefined();
  });

  it.each(["openai-responses", "openai-completions"])(
    "compares a catalog effort after the %s session clamp",
    (api) => {
      const compat = {
        thinkingLevels: ["low", "high", "xhigh", "max"],
        supportedReasoningEfforts: ["low", "tier2"],
        reasoningEffortMap: { high: "tier2" },
      };
      const model = { ...example, api, compat };
      const policy = prepareThinkingPolicy({
        provider: model.provider,
        model: model.id,
        catalog: [model],
        agentRuntime: "openclaw",
      });
      for (const level of ["max", "xhigh", "high", "low"] as const) {
        expect(policy.supports(level)).toBe(true);
        const pick = (value: string) =>
          pickFallbackThinkingLevel({
            model,
            message: `Unsupported reasoning_effort. Supported values are: ${value}.`,
            attempted: new Set([level]),
            canRetry: policy.canRetry,
          });
        expect(pick("low")).toBe(level === "low" ? undefined : "low");
        expect(pick("tier2")).toBe(level === "low" ? "high" : undefined);
      }
    },
  );

  it("compares native Chat Completions attempts after the final effort projection", () => {
    const pick = (baseUrl: string, api = "openai-completions") =>
      pickFallbackThinkingLevel({
        message: "Reasoning is mandatory for this endpoint. Supported values are: xhigh.",
        model: {
          ...example,
          api,
          id: "gpt-6.2-astra",
          provider: "openai",
          baseUrl,
          compat: { supportedReasoningEfforts: ["xhigh", "max"] },
        },
        attempted: new Set(["max"]),
        canRetry: (level) => level === "xhigh" || level === "max",
      });
    expect(pick("https://api.openai.com/v1")).toBeUndefined();
    expect(pick("https://proxy.example/v1")).toBe("xhigh");
    expect(pick("https://api.openai.com/v1", "openai-responses")).toBe("xhigh");
  });

  it("never retries a disallowed level, including implicit off and minimal", () => {
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max", "off"] as const;
    for (let mask = 0; mask < 1 << levels.length; mask++) {
      const allowed = new Set<string>(levels.filter((_, index) => mask & (1 << index)));
      const attempted = new Set(["high" as const]);
      const pick = (message: string) =>
        pickFallbackThinkingLevel({
          message,
          attempted,
          canRetry: (level) => allowed.has(level),
        });
      expect(pick('Unsupported reasoning_effort. Supported values are: "high", "max", "low"')).toBe(
        allowed.has("max") ? "max" : allowed.has("low") ? "low" : undefined,
      );
      expect(pick("400 think value is not supported")).toBe(allowed.has("off") ? "off" : undefined);
      const minimum = levels.find((level) => level !== "off" && allowed.has(level));
      expect(pick("Reasoning is mandatory for this endpoint")).toBe(
        minimum === "high" ? undefined : minimum,
      );
    }
  });

  it("uses the lowest eligible enabled level when the endpoint refuses off", () => {
    expect(
      pickFallbackThinkingLevel({
        message: "Reasoning is mandatory for this endpoint",
        attempted: new Set(["off"]),
        canRetry: (level) => level === "off" || level === "low",
      }),
    ).toBe("low");
    expect(
      pickFallbackThinkingLevel({
        message: "Reasoning is mandatory for this endpoint",
        attempted: new Set(["off", "low"]),
        canRetry: (level) => level === "low" || level === "high",
      }),
    ).toBeUndefined();
  });

  it("skips already attempted values", () => {
    const result = pickFallbackThinkingLevel({
      message: 'Unsupported reasoning_effort. Supported values are: "high", "medium"',
      attempted: new Set(["high"]),
    });
    expect(result).toBe("medium");
  });

  it("deduplicates an implicit off retry for every configured off mapping", () => {
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
    for (const off of levels) {
      for (const level of [off, "off"] as const) {
        expect(
          pickFallbackThinkingLevel({
            model: {
              ...example,
              id: "mapped",
              thinkingLevelMap: { off },
            },
            message: "400 think value is not supported",
            attempted: new Set([level]),
          }),
        ).toBeUndefined();
      }
    }
  });

  it.each(["on", "low", "enable", "enabled"])(
    "matches %s to an enabled binary switch only once",
    (value) => {
      const pick = (attempted: "off" | "high", mandatory = false) =>
        pickFallbackThinkingLevel({
          model: {
            ...example,
            id: "binary",
            compat: { thinkingFormat: "qwen" },
          },
          message: `${mandatory ? "Reasoning is mandatory for this endpoint" : "Unsupported reasoning_effort"}. Supported values are: ${value}.`,
          attempted: new Set([attempted]),
          canRetry: (level) => level === "off" || level === "low" || level === "high",
        });
      expect(pick("off")).toBe("low");
      expect(pick("high")).toBeUndefined();
      expect(pick("off", true)).toBe("low");
      expect(pick("high", true)).toBeUndefined();
    },
  );

  it.each([
    ["openrouter", { thinkingFormat: "openrouter", supportsReasoningEffort: false }],
    ["openrouter", { supportedReasoningEfforts: [] }],
    ["together", {}],
    ["example", { thinkingFormat: "together", supportsReasoningEffort: false }],
    ["example", { thinkingFormat: "together", supportedReasoningEfforts: [] }],
    [
      "example",
      {
        thinkingFormat: "qwen-chat-template",
        supportsReasoningEffort: false,
        supportedReasoningEfforts: ["low"],
      },
    ],
  ] satisfies [string, NonNullable<typeof example.compat>][])(
    "retries a %s switch only once with %j",
    (provider, compat) => {
      const pick = (level: "low" | "off") =>
        pickFallbackThinkingLevel({
          message: "Unsupported reasoning_effort. Supported values are: on.",
          model: {
            ...example,
            provider,
            id: "binary",
            compat,
          },
          attempted: new Set([level]),
          canRetry: (candidate) => candidate === "low" || candidate === "off",
        });
      expect(pick("off")).toBe("low");
      expect(pick("low")).toBeUndefined();
    },
  );

  it.each([false, true])(
    "uses an eligible switch when low is absent (mandatory %s)",
    (mandatory) => {
      const message = mandatory
        ? "Reasoning is mandatory for this endpoint"
        : "Unsupported reasoning_effort";
      expect(
        pickFallbackThinkingLevel({
          model: {
            ...example,
            id: "binary",
            compat: { thinkingFormat: "qwen" },
          },
          message: message + ". Supported values are: low.",
          attempted: new Set(["off"]),
          canRetry: (level) => level === "off" || level === "high",
        }),
      ).toBe("high");
    },
  );

  it("prefers an explicit none to an omitted Responses effort", () => {
    expect(
      pickFallbackThinkingLevel({
        model: {
          ...example,
          api: "openai-responses",
          id: "custom",
          thinkingLevelMap: { low: "none" },
        },
        message: "Unsupported reasoning_effort. Supported values are: none.",
        attempted: new Set(["high"]),
        canRetry: (level) => level === "high" || level === "off" || level === "low",
      }),
    ).toBe("low");
  });

  it.each(["none", "off", "NONE", "Off"])(
    "skips %s aliases when the model requires thinking",
    (disabled) => {
      const model = {
        ...example,
        api: "openai-responses",
        thinkingLevelMap: { low: disabled },
        compat: {
          supportsReasoningEffort: true,
          thinkingLevels: ["low", "medium", "high"],
          thinkingRequired: true,
        },
      };
      const policy = prepareThinkingPolicy({
        provider: model.provider,
        model: model.id,
        catalog: [model],
        agentRuntime: "openclaw",
      });
      const pick = (values?: string) =>
        pickFallbackThinkingLevel({
          model,
          message: values
            ? `Unsupported reasoning_effort. Supported values are: ${values}.`
            : "Reasoning is mandatory for this endpoint.",
          attempted: new Set(["high"]),
          canRetry: policy.canRetry,
        });
      expect(pick()).toBe("medium");
      expect(pick(disabled)).toBeUndefined();
      expect(pick(`${disabled}, medium`)).toBe("medium");
    },
  );

  it("retries logical off when Responses encodes it as none", () => {
    expect(
      pickFallbackThinkingLevel({
        model: {
          ...example,
          api: "openai-responses",
          compat: { supportedReasoningEfforts: ["none", "high"] },
        },
        message: "Unsupported reasoning_effort. Supported values are: off.",
        attempted: new Set(["persistent"]),
        canRetry: (level) => level === "high" || level === "off",
      }),
    ).toBe("off");
  });

  it.each([
    ["minimal", "high", "xhigh"],
    ["extra-high", "high", "minimal"],
    ["extra-high", "minimal", undefined],
  ] as const)("prefers a literal %s over an alias after %s", (minimal, attempted, expected) => {
    expect(
      pickFallbackThinkingLevel({
        model: {
          ...example,
          id: "scalar",
          thinkingLevelMap: { minimal },
          compat: { supportedReasoningEfforts: [minimal, "high", "xhigh"] },
        },
        message: "Unsupported reasoning_effort. Supported values are: extra-high.",
        attempted: new Set([attempted]),
        canRetry: (level) => level === "minimal" || level === "xhigh" || level === "high",
      }),
    ).toBe(expected);
  });

  it("keeps together scalar effort names distinct from switch aliases", () => {
    const model = {
      ...example,
      provider: "together",
      id: "scalar",
      compat: { thinkingFormat: "together", supportsReasoningEffort: true },
    } as const;
    const pick = (value: string) =>
      pickFallbackThinkingLevel({
        model,
        message: `Unsupported reasoning_effort. Supported values are: ${value}.`,
        attempted: new Set(["off"]),
      });
    expect(pick("enabled")).toBeUndefined();
    expect(pick("low")).toBe("low");
  });

  it.each([
    ["openai", "off", "off"],
    ["openai", "none", undefined],
    ["qwen-chat-template", "off", undefined],
    ["together", "off", undefined],
  ] as const)(
    "compares a %s disabled %s against explicit none",
    (thinkingFormat, low, expected) => {
      expect(
        pickFallbackThinkingLevel({
          model: {
            ...example,
            id: "custom",
            thinkingLevelMap: { low, off: "none" },
            compat: {
              thinkingFormat,
              supportsReasoningEffort: true,
              supportedReasoningEfforts: ["none", "low"],
            },
          },
          message: "Unsupported reasoning_effort. Supported values are: none.",
          attempted: new Set(["low"]),
          canRetry: (level) => level === "low" || level === "off",
        }),
      ).toBe(expected);
    },
  );

  it("compares each literal disabled effort separately from an omitted field", () => {
    for (const offered of ["off", "none"]) {
      for (const first of ["off", "none"]) {
        for (const included of [false, true]) {
          const supportedReasoningEfforts = included ? [offered, "low"] : ["low"];
          const result = pickFallbackThinkingLevel({
            model: {
              ...example,
              id: "scalar",
              thinkingLevelMap: { low: first, off: offered },
              compat: { supportedReasoningEfforts },
            },
            message: `Unsupported reasoning_effort. Supported values are: ${offered}.`,
            attempted: new Set(["low"]),
            canRetry: (level) => level === "off" || level === "low",
          });
          expect(result).toBe(included && offered !== first ? "off" : undefined);
        }
      }
    }
  });

  it.each([true, false])(
    "compares a template's enabled retries with explicit choice %s",
    (thinkingExplicit) => {
      const result = pickFallbackThinkingLevel({
        model: {
          ...example,
          id: "template",
          thinkingLevelMap: { high: "tier2", low: "tier1" },
          compat: {
            thinkingFormat: "qwen-chat-template",
            supportedReasoningEfforts: ["tier1", "tier2"],
          },
        },
        message: "Unsupported reasoning_effort. Supported values are: tier1.",
        attempted: new Set(["high"]),
        canRetry: (level) => level === "high" || level === "low",
        thinkingExplicit,
      });
      expect(result).toBe(thinkingExplicit ? "low" : undefined);
    },
  );

  it("matches a mandatory effort against the endpoint's request mapping", () => {
    const model = {
      ...example,
      id: "test-model",
      thinkingLevelMap: { minimal: "ProviderLow" },
    } as const;
    const message =
      'Reasoning is mandatory for this endpoint. Supported values are: "ProviderLow".';
    expect(pickFallbackThinkingLevel({ message, model, attempted: new Set(["off"]) })).toBe(
      "minimal",
    );
    expect(
      pickFallbackThinkingLevel({ message, model, attempted: new Set(["off", "minimal"]) }),
    ).toBeUndefined();
    expect(
      pickFallbackThinkingLevel({
        message,
        model: {
          ...model,
          compat: { reasoningEffortMap: { minimal: "Other", low: "ProviderLow" } },
        },
        attempted: new Set(["off"]),
      }),
    ).toBe("low");
    expect(
      pickFallbackThinkingLevel({ message, model, attempted: new Set(), canRetry: () => false }),
    ).toBeUndefined();
  });

  it("ranks mandatory retries by wire effort and skips a previously sent alias", () => {
    const model = {
      ...example,
      id: "test-model",
      thinkingLevelMap: { minimal: "high", low: "low" },
    } as const;
    const message =
      'Reasoning is mandatory for this endpoint. Supported values are: "high", "low".';
    expect(pickFallbackThinkingLevel({ message, model, attempted: new Set(["off"]) })).toBe("low");
    expect(
      pickFallbackThinkingLevel({
        message: 'Reasoning is mandatory for this endpoint. Supported values are: "high".',
        model,
        attempted: new Set(["high"]),
      }),
    ).toBeUndefined();
  });

  it.each([
    ["on", "low", "low"],
    ["tier1", "tier1, tier2", "minimal"],
  ])(
    "matches the provider identifier %s without parsing it as a chat command",
    (minimal, values, expected) => {
      const model = {
        ...example,
        id: "test-model",
        thinkingLevelMap: { minimal },
      } as const;
      expect(
        pickFallbackThinkingLevel({
          message: `Reasoning is mandatory for this endpoint. Supported values are: ${values}.`,
          model,
          attempted: new Set(["off"]),
        }),
      ).toBe(expected);
    },
  );

  it("keeps punctuation within a quoted provider effort", () => {
    const model = {
      ...example,
      id: "test-model",
      thinkingLevelMap: { minimal: "provider.low" },
    } as const;
    expect(
      pickFallbackThinkingLevel({
        message:
          'Reasoning is mandatory for this endpoint. Supported values are: "provider.low". Use this only.',
        model,
        attempted: new Set(["off"]),
      }),
    ).toBe("minimal");
  });

  it("uses only the lowest advertised mandatory effort once", () => {
    const pick = (attempted: Set<"off" | "low" | "medium">) =>
      pickFallbackThinkingLevel({
        message:
          'Reasoning is mandatory for this endpoint. Supported values are: "high", "medium", "off".',
        attempted,
        canRetry: (level) => level !== "minimal",
      });
    expect(pick(new Set(["off"]))).toBe("medium");
    expect(pick(new Set(["off", "low", "medium"]))).toBeUndefined();
  });

  it("picks a listed level from a llama-server chat template rejection", () => {
    const message =
      '400 reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh; recent stderr: srv load: spawning server instance';
    expect(pickFallbackThinkingLevel({ message, attempted: new Set(["medium"]) })).toBe("low");
    expect(
      pickFallbackThinkingLevel({ message, attempted: new Set(["medium", "low", "high"]) }),
    ).toBe("xhigh");
  });

  it.each(["none, low, high", "low, none, high"])(
    "keeps reasoning on when a llama-server rejection lists %s",
    (levels) => {
      const message = `400 reasoning_effort "medium" is not supported by the chat template, supported levels: ${levels}; recent stderr: srv load: spawning server instance`;
      const pick = (...attempted: ("low" | "medium" | "high")[]) =>
        pickFallbackThinkingLevel({ message, attempted: new Set(attempted) });
      expect(pick("medium")).toBe("low");
      expect(pick("medium", "low")).toBe("high");
      expect(pick("medium", "low", "high")).toBe("off");
    },
  );

  it.each(["", "[truncated]\n".padEnd(2400, "x")])(
    "retries at a listed level when managed llama-server stderr repeats the error",
    async (earlier) => {
      const payload = {
        error: {
          code: 400,
          message:
            'reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh',
          type: "invalid_request_error",
        },
      };
      const response = await withLocalServiceResponseDiagnostics(
        new Response(JSON.stringify(payload), { status: 400 }),
        `; stderr: ${earlier}\nsrv operator(): got exception: ${JSON.stringify(payload)}`,
      );
      const { error } = (await response.json()) as typeof payload;
      const projection = projectProviderError(
        Object.assign(new Error(`400 ${error.message}`), { status: 400, error }),
      );
      expect(projection.errorMessage).toContain("got exception");
      const captured = captureApiRejection(projection.errorMessage, projection);
      expect(pickFallbackThinkingLevel({ ...captured, attempted: new Set(["medium"]) })).toBe(
        "low",
      );
    },
  );

  it.each([
    ['; {"attempts":[{"status":503,"details":"Unavailable"}]}', undefined],
    ['; {"error":{"code":503,"message":"Unavailable"}}', undefined],
    ["; see the model card", "low"],
  ])("lets the final failure after a llama-server offer decide the retry: %s", (suffix, level) => {
    expect(
      pickFallbackThinkingLevel({
        message: `400 reasoning_effort "medium" is not supported by the chat template, supported levels: low, high${suffix}`,
        attempted: new Set(["medium"]),
      }),
    ).toBe(level);
  });

  it("reads a llama-server offer when the status is separate from the error", () => {
    const projection = projectProviderError(
      Object.assign(
        new Error(
          'reasoning_effort "medium" is not supported by the chat template, supported levels: low, high',
        ),
        { status: 400 },
      ),
    );
    expect(projection.errorMessage).toMatch(/^400: /);
    const captured = captureApiRejection(projection.errorMessage, projection);
    expect(pickFallbackThinkingLevel({ ...captured, attempted: new Set(["medium"]) })).toBe("low");
  });

  it("does not read a llama-server rejection inside a quoted provider effort", () => {
    const effort = "vendor not supported by the chat template, supported levels: low";
    expect(
      pickFallbackThinkingLevel({
        message: `400 Unsupported reasoning_effort. Supported values are: "${effort}".`,
        model: { ...example, thinkingLevelMap: { high: effort } },
        attempted: new Set(["medium"]),
      }),
    ).toBe("high");
  });

  it("uses off when the model allows none of the levels a llama-server lists", () => {
    const pick = (...attempted: ("off" | "medium")[]) =>
      pickFallbackThinkingLevel({
        message:
          '400 reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh',
        attempted: new Set(attempted),
        canRetry: (level) => level === "off" || level === "medium",
      });
    expect(pick("medium")).toBe("off");
    expect(pick("medium", "off")).toBeUndefined();
  });

  it("does not use off after a llama-server rejection when the model disallows it", () => {
    expect(
      pickFallbackThinkingLevel({
        message:
          '400 reasoning_effort "medium" is not supported by the chat template, supported levels: low, high',
        attempted: new Set(["medium"]),
        canRetry: (level) => level === "medium",
      }),
    ).toBeUndefined();
  });

  it("keeps the offered order for other providers that list none first", () => {
    const pick = (...attempted: ("off" | "high")[]) =>
      pickFallbackThinkingLevel({
        message: "400 Unsupported reasoning_effort. Supported values are: none, low.",
        model: { ...example, thinkingLevelMap: { off: "none" } },
        attempted: new Set(attempted),
      });
    expect(pick("high")).toBe("off");
    expect(pick("high", "off")).toBe("low");
  });

  it("keeps a semicolon within a quoted provider effort", () => {
    expect(
      pickFallbackThinkingLevel({
        message: '400 Unsupported reasoning_effort. Supported values are: "provider; low".',
        model: { ...example, thinkingLevelMap: { low: "provider; low" } },
        attempted: new Set(["high"]),
      }),
    ).toBe("low");
  });

  it('falls back to "off" when error says "not supported" without listing values', () => {
    const result = pickFallbackThinkingLevel({
      message: '400 think value "low" is not supported for this model',
      attempted: new Set(),
    });
    expect(result).toBe("off");
  });

  it('falls back to "minimal" when the endpoint requires reasoning', () => {
    const result = pickFallbackThinkingLevel({
      message: "400 Reasoning is mandatory for this endpoint and cannot be disabled.",
      attempted: new Set(["off"]),
    });
    expect(result).toBe("minimal");
  });

  it('returns undefined if "off" was already attempted', () => {
    const result = pickFallbackThinkingLevel({
      message: '400 think value "low" is not supported for this model',
      attempted: new Set(["off"]),
    });
    expect(result).toBeUndefined();
  });

  it.each([
    `400 ${JSON.stringify({ error: { message: '"reasoning_effort" is not supported' } })}`,
    "The 'unavailable-reasoning.effort-model' model is not supported when using Codex with a ChatGPT account.",
  ])("does not retry failures without a supported thinking alternative: %s", (message) => {
    const result = pickFallbackThinkingLevel({
      message,
      attempted: new Set(),
    });
    expect(result).toBeUndefined();
  });
});
