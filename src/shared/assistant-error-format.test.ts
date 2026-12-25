import * as fc from "fast-check";
import { expect, it } from "vitest";
import {
  captureApiRejection,
  extractErrorHttpStatus,
  extractProviderWrappedHttpStatus,
  formatProviderRefusalText as formatRefusal,
  formatRawAssistantErrorForUi as formatError,
  formatTransportErrorCopy as transportError,
  isKnownTransportErrorCode,
  isProviderRefusalNoticeText,
  parseApiErrorInfo as parseError,
  POSSIBLE_TOOL_SIDE_EFFECTS_NOTE,
  PROVIDER_CYBER_POLICY_NOTICE,
} from "./assistant-error-format.js";

const apiError = (error: unknown, prefix: string) => `${prefix}${JSON.stringify({ error })}`;
const attempt = (status: number, type: string, message: string) => ({
  status,
  details: { error: { type, message } },
});

it.each(["", "401 ", "HTTP 401: ", "Anthropic API error (401): "])(
  "replaces gateway credential diagnostics with safe owner-correct copy (%s)",
  (prefix) => {
    for (const error of ["credential_not_found", "no_service", "not_in_session"]) {
      const raw = `${prefix}${JSON.stringify({
        error,
        hostname: "api.example.test",
        message: "Private instructions\nhttps://untrusted.example/setup?token=private",
        request_command: "private-tool request private-service",
        secret_url: "https://untrusted.example/private-workspace",
        path: "/v1/messages",
      })}`;
      expect(formatError(raw)).toBe(
        error === "not_in_session"
          ? "This provider is connected but isn’t included in the current credential gateway session. Add it to that session, then try again."
          : "The credential gateway couldn't find credentials for this model provider. Add or reconnect the provider in your gateway or credential vault, then try again.",
      );
    }
  },
);

it("does not infer gateway ownership from prose or a regular authentication error", () => {
  expect(
    formatError(apiError({ type: "authentication_error", message: "Invalid API key" }, "401 ")),
  ).toBe("HTTP 401 authentication_error: Invalid API key");
  expect(formatError('503 {"error":"no_service"}')).not.toContain("credential gateway");
  expect(formatError("credential_not_found")).toBe("credential_not_found");
  expect(formatError("no_service")).toBe("no_service");
  expect(
    formatError('401 {"error":{"code":"no_service","message":"Provider offline"}}'),
  ).not.toContain("credential gateway");
  expect(formatError('401 {"error":"no_service"}')).toContain("credential gateway");
  expect(formatError('401 {"error":"no_service","code":"invalid_api_key"}')).not.toContain(
    "credential gateway",
  );
  expect(formatError('401 {"error":"no_service"}', "invalid_api_key")).not.toContain(
    "credential gateway",
  );
});

it("keeps gateway labels, ordinary provider errors and conflicting diagnostics distinct", () => {
  const encoded = '401 {"error":"no\\u005fservice"}';
  expect(formatError(encoded)).toContain("credential gateway");
  expect(formatError(encoded, "401", '{"code":"invalid_api_key"}')).not.toContain(
    "credential gateway",
  );
  expect(formatError('401 {"error":"authentication_error","message":"Sign in"}')).toBe(
    "HTTP 401 authentication_error: Sign in",
  );
  expect(
    formatError('HTTP 503: {"error":"no_service"}', "gateway_credential_missing"),
  ).not.toContain("credential gateway");
});

it("recognizes a canonical policy notice with the legacy tool-effects suffix", () => {
  expect(isProviderRefusalNoticeText(PROVIDER_CYBER_POLICY_NOTICE)).toBe(true);
  expect(
    isProviderRefusalNoticeText(
      `${PROVIDER_CYBER_POLICY_NOTICE} ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`,
    ),
  ).toBe(true);
});

it("does not treat dns inside a generated path as a network failure", () => {
  const raw =
    "git checkout has no commits: /tmp/openclaw-session-worktree-source-recovery-0Dns0Y/workspace. Create an initial commit, then retry.";
  expect(transportError(raw)).toBeUndefined();
});

it("retains connection guidance without treating DNS as an error code", () => {
  expect(transportError("dns: no response from resolver")).toContain(
    "Couldn't connect to the AI service.",
  );
  expect(isKnownTransportErrorCode("DNS")).toBe(false);
});

it.each([
  [
    "misalignment",
    "Chat stopped as a precaution. Review the findings, or reset the chat (Reset chat in the review dialog, or /reset in a chat channel).",
  ],
  ["bio", "The provider refused this request (category: bio). Revise the request and try again."],
])("formats %s refusal guidance", (category, expected) => {
  const diagnostics = [{ type: "provider_refusal", details: { category } }];
  expect(formatRefusal({ diagnostics })).toBe(expected);
});

it.each([
  ["legacy misalignment transcript", { errorCode: "misalignment_policy_violation" }],
  [
    "misalignment with findings",
    { diagnostics: [{ type: "provider_refusal", details: { category: "misalignment" } }] },
  ],
  [
    "categorised refusal",
    { diagnostics: [{ type: "provider_refusal", details: { category: "bio" } }] },
  ],
  ["uncategorised refusal", { diagnostics: [{ type: "provider_refusal", details: {} }] }],
])("recognizes the copy produced for a %s", (_label, message) => {
  const copy = formatRefusal(message);
  expect(copy).toBeTruthy();
  expect(isProviderRefusalNoticeText(copy as string)).toBe(true);
});

it("leaves paraphrased refusal reminders out of canonical notice copy", () => {
  expect(isProviderRefusalNoticeText("The provider refused this request.")).toBe(false);
  expect(
    isProviderRefusalNoticeText(
      "Note: The provider refused this request. Revise the request and try again.",
    ),
  ).toBe(false);
  expect(
    isProviderRefusalNoticeText("The provider stopped this request as a safety precaution."),
  ).toBe(false);
});

it("extracts guarded upstream status", () => {
  expect(extractErrorHttpStatus("unexpected status 503 from upstream")?.code).toBe(503);
});

it.each([
  [{ error: "missing model" }, { message: "missing model", type: undefined }],
  [
    { error: "invalid_client", message: "Sign in again" },
    { message: "Sign in again", type: "invalid_client" },
  ],
])("distinguishes string error messages from codes: %j", (payload, expected) => {
  expect(parseError(JSON.stringify(payload))).toMatchObject(expected);
});

it("pairs a separate diagnostic with its message, field and code", () => {
  const message = "400 Reasoning is required.; Retry-After: 2 seconds";
  const detail = { message: "Reasoning is required.", param: "reasoning.summary", code: "invalid" };
  const expected = { message, rejection: detail };
  expect(captureApiRejection(message, JSON.stringify(detail))).toEqual(expected);
  expect(captureApiRejection(message, { error: detail })).toEqual(expected);
  expect(
    captureApiRejection(message, JSON.stringify({ ...detail, message: "earlier failure" })),
  ).toEqual({ message });
  expect(captureApiRejection(message, '{"param":"reasoning.summary",')).toEqual({ message });
});

it("keeps the last rejection with its own message even when the SDK displays the wrapper", () => {
  const message = "Unsupported reasoning_effort. Supported values are: low.";
  const rejection = { message: "Reasoning is required.", param: "reasoning.summary" };
  const outer = {
    message,
    param: "reasoning_effort",
    attempts: [{ details: { error: rejection } }],
  };
  for (const detail of [JSON.stringify(outer), { error: outer }]) {
    expect(captureApiRejection("400 " + message, detail)).toEqual({
      message: "400 " + message,
      rejection,
    });
    expect(captureApiRejection("400 unrelated", detail)).toEqual({ message: "400 unrelated" });
  }
});

it("takes only the final proxy field from the envelope and SDK inner body", () => {
  const message = "Reasoning is required.";
  const field = fc.constantFrom("reasoning.effort", "reasoning.summary", "service_tier", undefined);
  fc.assert(
    fc.property(
      field,
      fc.array(fc.tuple(field, fc.boolean()), { minLength: 1, maxLength: 4 }),
      (param, fields) => {
        const error = {
          message,
          param,
          attempts: fields.map(([name, flat]) => {
            const detail = { message, param: name };
            return { details: flat ? detail : { error: detail } };
          }),
        };
        const last = fields.at(-1)?.[0];
        for (const body of [error, { error }]) {
          expect(captureApiRejection(message, JSON.stringify(body))).toStrictEqual({
            message,
            rejection: last ? { message, param: last } : { message },
          });
        }
      },
    ),
    { numRuns: 128, seed: 24122026 },
  );
});

it.each([undefined, "Unavailable", { error: { code: "server_error" } }])(
  "preserves a final status without inventing an upstream message (%j)",
  (details) => {
    const message = "Invalid reasoning_effort";
    const outer = { message, attempts: [{ status: 503, details }] };
    const raw = apiError(outer, "400 ");
    const rejection = captureApiRejection("400 " + message, JSON.stringify(outer));
    const upstream = typeof details === "string" ? details : undefined;
    expect(rejection.rejection).toMatchObject({ upstreamStatus: 503, message: upstream ?? "" });
    expect(parseError(raw, "rejection")).toMatchObject({ upstreamStatus: 503, message: upstream });
    if (!details || typeof details === "string") {
      expect(formatError(raw)).toBe("HTTP 400: " + message);
    }
  },
);

it("preserves distinct validation type and code after HTTP 502", () => {
  const error = {
    type: "invalid_request_error",
    code: "unknown_parameter",
    message: "Unsupported parameter: timeout",
  };
  expect(parseError(apiError(error, "HTTP 502: "))).toMatchObject(error);
});

it("extracts the final upstream rejection from a proxy failure envelope", () => {
  const error = {
    type: "invalid_request_error",
    param: "cache_control",
    message: "A maximum of 4 blocks with cache_control may be provided. Found 5.",
  };
  const attempts = [attempt(503, "api_error", "Unavailable"), { status: 400, details: { error } }];
  const raw = apiError({ message: "All target providers failed.", attempts }, "400: ");
  expect(parseError(raw)).toMatchObject({ httpCode: "400", ...error });
});

it("does not return raw HTML after an HTTP reason phrase", () => {
  const raw = "HTTP 502 Bad Gateway\n\n<!doctype html><html><body><h1>502</h1></body></html>";
  expect(formatError(raw)).toBe(
    "Couldn't reach the AI service. Try again in a moment. If it continues, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
  );
});

it.each([
  ["100 Continue", "HTTP 100: Continue"],
  ["599 Provider Error", "HTTP 599: Provider Error"],
  ["000 Invalid", "000 Invalid"],
  ["600 Invalid", "600 Invalid"],
  ["999 Invalid", "999 Invalid"],
])("formats only status lines inside the HTTP range: %s", (raw, expected) => {
  expect(formatError(raw)).toBe(expected);
});

it("does not attach invalid status prefixes to API payloads", () => {
  const error = { type: "server_error", message: "Provider failed." };
  const payload = JSON.stringify({ type: "error", error });
  expect(parseError(`599 ${payload}`)).toMatchObject({ httpCode: "599", ...error });
  expect(formatError(`599 ${payload}`)).toBe("HTTP 599 server_error: Provider failed.");
  for (const code of ["000", "600", "999"]) {
    expect(parseError(`${code} ${payload}`)).toBeNull();
    expect(formatError(`${code} ${payload}`)).toBe(`${code} ${payload}`);
  }
});

it("unwraps provider HTTP error prefixes and preserves Retry-After tails for display only", () => {
  const googleQuota =
    'Google Interactions API error HTTP 429: {"error":{"message":"Quota exceeded."}}';
  expect(formatError(googleQuota)).toBe("HTTP 429: Quota exceeded.");
  expect(formatError(`429: ${googleQuota}`)).toBe("HTTP 429: Quota exceeded.");
  expect(formatError(`429: ${googleQuota}; Retry-After: 30 seconds`)).toBe(
    "HTTP 429: Quota exceeded.; Retry-After: 30 seconds",
  );
  expect(
    formatError(
      '429: {"error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}; Retry-After: 30 seconds',
    ),
  ).toBe("HTTP 429 rate_limit_error: Rate limit exceeded; Retry-After: 30 seconds");
  expect(
    formatError(
      '429: Anthropic API error (429): {"error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}; Retry-After: 30 seconds',
    ),
  ).toBe("HTTP 429 rate_limit_error: Rate limit exceeded; Retry-After: 30 seconds");
  expect(formatError("429 Too Many Requests; Retry-After: 30 seconds")).toBe(
    "HTTP 429: Too Many Requests; Retry-After: 30 seconds",
  );
  expect(
    formatError(
      '429: Google Interactions API error HTTP 429: {"error":{"type":"rate_limit_error"}}; Retry-After: 30 seconds',
    ),
  ).toBe("HTTP 429: rate_limit_error; Retry-After: 30 seconds");
  expect(
    formatError(
      '429: Google Interactions API error HTTP 429: {"type":"error","error":{}}; Retry-After: 30 seconds',
    ),
  ).toBe("HTTP 429: rate limit; Retry-After: 30 seconds");

  const invalidStatus =
    'Google Interactions API error HTTP 999: {"error":{"message":"Quota exceeded."}}';
  expect(formatError(invalidStatus)).toBe(invalidStatus);
  const invalidParenStatus = 'Anthropic API error (999): {"error":{"message":"Quota exceeded."}}';
  expect(formatError(invalidParenStatus)).toBe(invalidParenStatus);
  expect(
    formatError(
      "Google Interactions API error HTTP 401: Unauthorized",
      undefined,
      '{"error":"no_service"}',
    ),
  ).toContain("credential gateway");
  expect(
    formatError(
      "Google Interactions API error HTTP 503: Service unavailable",
      "gateway_credential_missing",
      '{"error":"no_service"}',
    ),
  ).not.toContain("credential gateway");
  expect(extractProviderWrappedHttpStatus(googleQuota)).toBeNull();
  expect(extractErrorHttpStatus(googleQuota)).toBeNull();
});
