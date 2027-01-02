import { ACPX_STALE_HANDLE, AcpRuntimeError } from "@openclaw/acp-core/runtime/errors";
import { describe, expect, it } from "vitest";
import { projectProviderError } from "../../../packages/ai/src/utils/provider-error.js";
import { appendAudienceFailureDetail } from "../../auto-reply/reply/agent-runner-failure-audience.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { decodePostgresError } from "../../infra/postgres-sync/protocol.js";
import { formatProviderRejectionMarkdown } from "../../shared/provider-rejection-text.js";
import { OVERRIDE_CODES } from "../../shared/provider-run-failure-shape.js";
import { HISTORY_SUMMARY_FAILED_MESSAGE } from "../../shared/run-failure-notice.js";
import {
  formatAssistantErrorText,
  formatUserFacingAssistantErrorText,
} from "../embedded-agent-helpers/error-text.js";
import {
  FailoverError,
  findAcpRuntimeCoordinationDetailCode,
  isNonProviderRuntimeCoordinationError,
} from "../failover-error.js";
import {
  appendFailedCandidateAttempt,
  throwFallbackFailureSummary,
} from "../model-fallback-attempt.js";
import type { FallbackAttempt } from "../model-fallback.types.js";
import { assertCompactionRequestCanFitFromTokens } from "../sessions/compaction/request-budget.js";
import { makeAssistantMessageFixture as makeAssistant } from "../test-helpers/assistant-message-fixtures.js";
import {
  appendFailoverErrorDetail,
  appendProviderErrorDetail,
  ERROR_DETAILS_HINT,
  PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  renderAssistantRequestFailureCopy,
  renderRecordedAssistantFailureCopy,
  renderRuntimeCoordinationFailureCopy,
} from "./assistant-request-failure-copy.js";
import { isAuthErrorMessage } from "./message-patterns.js";
import { resolveReplyFailoverFacts } from "./request-error-facts.js";

describe("renderAssistantRequestFailureCopy", () => {
  it("keeps gateway credential guidance after verbose HTTP diagnostics are clipped", () => {
    const projection = projectProviderError(
      Object.assign(new Error("401 status code (no body)"), {
        status: 401,
        errorBody: {
          error: "credential_not_found",
          hostname: "api.example.test",
          message: "Verbose private instructions. ".repeat(300),
          secret_url: "https://untrusted.example/private-workspace",
        },
      }),
    );
    const message = makeAssistant(projection);
    const expected =
      "The credential gateway couldn't find credentials for this model provider. Add or reconnect the provider in your gateway or credential vault, then try again.";
    expect(formatUserFacingAssistantErrorText(message)).toBe(expected);
    expect(renderRecordedAssistantFailureCopy(message)).toBe(expected);
    expect(renderAssistantRequestFailureCopy({ reason: "auth", code: projection.errorCode })).toBe(
      expected,
    );
    const error = Object.assign(new Error(projection.errorMessage), { code: projection.errorCode });
    expect(resolveReplyFailoverFacts(error, error.message).providerRequestError?.userMessage).toBe(
      expected,
    );
  });
  const runFailure =
    "⚠️ OpenClaw couldn't finish this reply. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow` in your terminal.";
  const live = (fields: Parameters<typeof makeAssistant>[0]) =>
    formatUserFacingAssistantErrorText(makeAssistant(fields));
  const copies = (assistant: ReturnType<typeof makeAssistant>) => [
    formatUserFacingAssistantErrorText(assistant),
    renderRecordedAssistantFailureCopy(assistant),
  ];
  const expectProviderCopies = (fields: Parameters<typeof makeAssistant>[0]) => {
    for (const text of copies(makeAssistant(fields))) {
      expect(text).toBeTruthy();
      expect(text).not.toContain("credential gateway");
    }
  };
  it("explains a missing history summary in the live and reopened chat", () => {
    const text = `⚠️ ${HISTORY_SUMMARY_FAILED_MESSAGE}`;
    expect(copies(makeAssistant({ errorMessage: HISTORY_SUMMARY_FAILED_MESSAGE }))).toEqual([
      text,
      text,
    ]);
  });
  it.each(["no_service", "not_in_session", "credential_not_found"])(
    "does not treat a provider SDK code as a credential gateway response: %s",
    (code) => {
      const projection = projectProviderError({
        status: 401,
        code,
        error: { code, message: "Provider offline" },
      });
      expect(projection.errorCode).toBe(code);
      expectProviderCopies(projection);
    },
  );
  it.each([
    [true, true],
    [false, true],
    [true, false],
    [false, false],
  ])(
    "checks both diagnostics before gateway guidance (code in body: %s, with label: %s)",
    (inBody, withLabel) => {
      const summary = JSON.stringify({ error: "no_service" });
      const detail = JSON.stringify({
        ...(withLabel ? { error: "no_service" } : {}),
        code: "invalid_api_key",
      });
      const errorMessage = "401 " + (inBody ? summary : detail);
      const errorBody = inBody ? detail : summary;
      const error = Object.assign(new Error(errorMessage), { errorBody });
      const reply = resolveReplyFailoverFacts(error, errorMessage).providerRequestError;
      expect(reply?.code).not.toBe("gateway_credential_missing");
      expectProviderCopies({ errorCode: "401", errorMessage, errorBody });
    },
  );
  it.each([true, false])(
    "keeps provider precedence before clipping (code in body: %s)",
    (inBody) => {
      const detail = { details: "provider diagnostic ".repeat(240), code: "invalid_api_key" };
      const summary = { error: "no_service" };
      const projection = projectProviderError({
        status: 401,
        message: "401 " + JSON.stringify(inBody ? summary : detail),
        errorBody: inBody ? detail : summary,
      });
      expect(projection.errorCode).toBe("invalid_api_key");
      expectProviderCopies(projection);
    },
  );
  it.each([
    ["invalid_api_key", { code: "invalid_api_key" }],
    ["api_key_expired", { code: "api_key_expired" }],
    ["invalid_api_key", { code: "ERR_BAD_REQUEST", cause: { code: "invalid_api_key" } }],
    ["api_key_expired", { code: "ERR_BAD_RESPONSE", error: { code: "api_key_expired" } }],
  ] as const)(
    "preserves specific provider code %s from %j over gateway-like diagnostics",
    (code, fields) => {
      const errorBody = { error: "no_service", message: "Provider rejected the key" };
      const projection = projectProviderError({
        status: 401,
        ...fields,
        message: "401 " + JSON.stringify(errorBody),
        errorBody,
      });
      expect(projection.errorCode).toBe(code);
      expectProviderCopies(projection);
      const error = Object.assign(new Error(projection.errorMessage), { code });
      expect(resolveReplyFailoverFacts(error, error.message).providerRequestError?.code).not.toBe(
        "gateway_credential_missing",
      );
    },
  );
  it("keeps genuine gateway recovery after a verbose body is clipped despite a generic SDK code", () => {
    const projection = projectProviderError({
      status: 401,
      code: "ERR_BAD_REQUEST",
      errorBody: { error: "no_service", message: "private guidance ".repeat(400) },
    });
    for (const text of copies(makeAssistant(projection))) {
      expect(text).toContain("credential gateway");
    }
  });
  it.each([
    { status: 503, errorBody: { error: "no_service", message: "offline" } },
    { message: '{"status":503,"error":"no_service"}' },
  ])("does not misdiagnose a 503 outage as a gateway credential failure: %j", (input) => {
    const projection = projectProviderError(input);
    expect(projection.errorCode).toBe("503");
    expectProviderCopies(projection);
    expect(
      resolveReplyFailoverFacts(new Error(projection.errorMessage), projection.errorMessage)
        .providerRequestError?.code,
    ).not.toBe("gateway_credential_missing");
  });
  it("preserves safe expired-key recovery in terminal output and history", () => {
    const raw = "401 PRIVATE_PROVIDER_DETAIL Authorization: Bearer synthetic-secret-canary";
    const expiredKeyCopy =
      "⚠️ Your API key has expired. Create a new key with your model provider and replace the one OpenClaw uses.";
    expectBoth(expiredKeyCopy, {
      provider: "opencode",
      stopReason: "error",
      errorCode: "api_key_expired",
      errorType: "authentication_error",
      errorMessage: raw,
      errorBody: JSON.stringify({ error: { code: "api_key_expired", message: raw } }),
    });
  });

  const loading = (fields: Parameters<typeof makeAssistant>[0]) =>
    makeAssistant({
      errorCode: "model_load_failed",
      errorMessage: "PRIVATE_DETAIL",
      errorBody: '{"requestedContextLength":49152}',
      ...fields,
    });
  function expectBoth(expected: string, fields: Parameters<typeof makeAssistant>[0]) {
    expect(copies(makeAssistant(fields))).toEqual([expected, expected]);
  }

  it("preserves approval-expiry guidance in assistant history", () => {
    const message =
      "Codex node execution approval expired before a decision. Retry the action and approve the new request.";
    const errorMessage = message + " | INVALID_REQUEST";
    expectBoth(`⚠️ ${message}`, { errorMessage, errorCode: "INVALID_REQUEST" });
    expect(isAuthErrorMessage(errorMessage)).toBe(false);
  });

  it("keeps structured failure guidance when error text is missing", () => {
    expect(renderRecordedAssistantFailureCopy({ errorCode: "context_overflow" })).toBe(
      "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.",
    );
    expect(renderRecordedAssistantFailureCopy({})).toBeUndefined();
  });

  it.each([
    [
      { errorMessage: "Invalid session transcript entry: model_change PRIVATE_CANARY" },
      "OpenClaw couldn't read this conversation's history. Ask the Gateway operator to try `openclaw doctor --fix`. If it still fails, preserve the history and contact support with the Gateway logs.",
    ],
    [
      { errorCode: "incomplete_tool_call", errorMessage: "PRIVATE_PROVIDER_DETAIL" },
      "⚠️ The task couldn't finish. Some actions may have completed; check their results before continuing.",
    ],
    [
      { errorMessage: '{"error":{"message":"database is locked PRIVATE_CANARY"}}' },
      `${runFailure}\n\nError details: database is locked PRIVATE_CANARY`,
    ],
  ])("renders safe live guidance for %j", (fields, expected) => {
    expect(live(fields)).toBe(expected);
  });

  it("gives useful storage guidance without internal details", () => {
    const copy = live({ errorMessage: "disk I/O error" });
    expect(copy).toContain("couldn't save");
    expect(copy).toContain("Check the storage");
    expect(copy).toContain("openclaw logs --follow");
    expect(copy).not.toMatch(/SQLite|openai\/test-model|I\/O/);
  });

  it("gives the same reconciliation guidance in live replies and saved history", () => {
    const assistant = makeAssistant({
      errorMessage: "Session actor requires reconciliation before another command",
    });
    const copy = formatUserFacingAssistantErrorText(assistant);
    expect(copy).toContain("reopen the conversation");
    expect(copy).toContain("restart OpenClaw");
    expect(copy).not.toContain("Session actor");
    expect(renderRecordedAssistantFailureCopy(assistant)).toBe(copy);
  });

  it.each([
    ["user request", "57014"],
    ["statement timeout", "57014"],
    ["user request", undefined],
  ])("retains storage guidance for %s (code=%s) in live and saved replies", (cause, errorCode) => {
    const error = decodePostgresError({
      name: "error",
      code: "57014",
      message: `canceling statement due to ${cause} PRIVATE_STORAGE_DETAIL`,
    });
    expectBoth(
      `⚠️ PostgreSQL canceled a database operation or its statement timed out. Check the conversation for completed work before trying again. If it happens again, ask the operator to check PostgreSQL timeouts and server activity. ${ERROR_DETAILS_HINT}`,
      {
        errorMessage: error.message,
        errorType: error.name,
        errorCode,
      },
    );
  });

  it("keeps provider-owned 57014 errors out of storage cancellation handling", () => {
    const copy = "⚠️ The AI service needs a short break. Please try again in a few minutes.";
    expect(
      copies(
        makeAssistant({
          errorCode: "57014",
          errorType: "rate_limit_error",
          errorMessage: "Rate limit reached PRIVATE_PROVIDER_DETAIL",
        }),
      ),
    ).toEqual([`${copy}\n\nError details: Rate limit reached PRIVATE_PROVIDER_DETAIL`, copy]);
  });

  it.each([true, false])(
    "renders safe model memory guidance in live and saved replies (body-only=%s)",
    (bodyOnly) => {
      const detail = "model requires more system memory (10.2 GiB) than is available (5.1 GiB)";
      const body = JSON.stringify({ error: detail, private: "PRIVATE_PROVIDER_CANARY" });
      const assistant = makeAssistant({
        provider: "ollama",
        stopReason: "error",
        errorMessage: bodyOnly ? "500 Internal Server Error" : `500 ${body}`,
        errorBody: body,
      });
      const results = copies(assistant);
      for (const copy of results) {
        expect(copy).toMatch(/could not (?:be loaded|load)|couldn't load/i);
        expect(copy).toContain("memory");
        expect(copy).toContain("smaller model");
        expect(copy).toMatch(/free(?:ing)? (?:up )?memory/);
        expect(copy).not.toMatch(/PRIVATE_PROVIDER_CANARY|10\.2|5\.1|\{"error"/);
      }
      expect(results[0]).toBe(results[1]);
    },
  );

  it("renders loading facts consistently in live replies and saved history without provider prose", () => {
    const assistant = loading({
      model: "local/model",
      errorMessage: "PRIVATE_PROVIDER_DETAIL",
      errorBody: JSON.stringify({
        requestedContextLength: 49152,
        message: "PRIVATE_PROVIDER_DETAIL",
        nextStep: "PRIVATE_INJECTION",
      }),
    });
    const expected = String.raw`Could not load model "local\/model" with 49152 context tokens. Wait for loading to finish on the model server, then retry, or lower the model's configured context size.`;
    expect(copies(assistant)).toEqual([expected, expected]);
  });

  it("bounds, redacts, and escapes loading model labels", () => {
    const assistant = loading({
      model: `local/[model]\nAuthorization: Bearer sk-test ${"x".repeat(800)}`,
    });
    const copy = formatUserFacingAssistantErrorText(assistant);
    expect(renderRecordedAssistantFailureCopy(assistant)).toBe(copy);
    expect(copy).toContain(String.raw`local\/\[model\]`);
    expect(copy).not.toMatch(/sk-test|PRIVATE_DETAIL|\n/);
    expect(copy.length).toBeLessThan(500);
  });

  it("keeps malformed loading facts out of the copy", () => {
    const assistant = loading({
      errorBody: JSON.stringify({ requestedContextLength: Number.MAX_SAFE_INTEGER + 1 }),
    });
    expect(formatUserFacingAssistantErrorText(assistant)).toBe(
      `${runFailure}\n\nError details: PRIVATE_DETAIL`,
    );
    expect(renderRecordedAssistantFailureCopy(assistant)).toBeUndefined();
  });

  it("renders bounded guidance for a typed runtime code", () => {
    const code = "runner-offline";
    const error = Object.assign(new Error("private runtime diagnostic"), {
      name: "WorkerRunnerUnavailableError",
      code,
    });
    const runtimeCode = isNonProviderRuntimeCoordinationError(error) ? code : undefined;
    expect(renderRuntimeCoordinationFailureCopy(runtimeCode)).toBe(
      "⚠️ The device runner is offline. Reconnect it, retry later, or bring the session back to this gateway.",
    );
  });

  it("renders bounded recovery guidance for local ACP coordination detail codes without raw lease ids", () => {
    for (const detailCode of [
      "ACPX_TOOL_OWNERSHIP_CHANGED",
      ACPX_STALE_HANDLE,
      "ACPX_GENERATION_SUPERSEDED",
      "ACPX_PROCESS_LEASE_CONFLICT",
    ]) {
      const error = new AcpRuntimeError(
        "ACP_TURN_FAILED",
        "ACPX process lease lease-private-42 belongs to another gateway",
        { detailCode },
      );
      const runtimeCode = isNonProviderRuntimeCoordinationError(error)
        ? findAcpRuntimeCoordinationDetailCode(error)
        : undefined;
      const copy = renderRuntimeCoordinationFailureCopy(runtimeCode);
      expect(copy).toMatch(/^⚠️ /u);
      expect(copy).not.toContain("lease-private-42");
    }
  });

  it("orders ACP tool binding and process lease guidance by what clears them", () => {
    const toolBinding = renderRuntimeCoordinationFailureCopy("ACPX_TOOL_OWNERSHIP_CHANGED");
    expect(toolBinding).toContain("Start a new conversation with /new, then send");
    expect(toolBinding).not.toMatch(/try your message again/iu);
    const lease = renderRuntimeCoordinationFailureCopy("ACPX_PROCESS_LEASE_CONFLICT");
    expect(lease).toContain("could not confirm that it owns the local agent process");
    expect(lease).toMatch(
      /Restart OpenClaw, then send.*If it is still refused, start a new conversation with \/new/u,
    );
    expect(lease).not.toMatch(/wait|currently owns|another/iu);
  });

  it("gives recovery guidance after a tool-result request is rejected", () => {
    const detail = "A maximum of 4 blocks with cache_control may be provided. Found 5.";
    const errorBody = JSON.stringify({
      error: {
        message: "All target providers failed.",
        attempts: [
          { status: 400, details: { error: { type: "invalid_request_error", message: detail } } },
        ],
      },
    });
    expect(
      live({
        errorCode: "400",
        errorMessage: `400: ${errorBody}`,
        errorBody,
      }),
    ).toBe(
      "The AI service couldn't accept this conversation. Start a new conversation with /new, or choose another model in the OpenClaw app.",
    );
  });

  const effortHeadline = "Unsupported parameter: 'reasoning_effort'.";
  const outputHeadline = "max_tokens (384000) exceeds model's maximum output tokens (65536)";
  const replyLimitCopy =
    "The reply length is set too high for this model. Lower its reply limit in the OpenClaw app settings, or choose another model.";
  const cacheHeadline = "A maximum of 4 blocks with cache_control may be provided. Found 5.";
  it.each([
    [outputHeadline, cacheHeadline, "reply length", "/new"],
    [cacheHeadline, outputHeadline, "/new", "reply length"],
  ] as const)("selects one validation remedy for %s", (headline, other, expected, excluded) => {
    const detail = { type: "invalid_request_error", message: other };
    for (const status of [400, 422]) {
      const errorMessage = status + " " + headline;
      const unrelated = { error: detail };
      const proxy = { message: headline, attempts: [{ status, details: unrelated }] };
      for (const [body, winner, loser] of [
        [unrelated, expected, excluded],
        [proxy, excluded, expected],
      ] as const) {
        const assistant = makeAssistant({ errorMessage, errorBody: JSON.stringify(body) });
        for (const reply of [
          formatAssistantErrorText(assistant),
          formatUserFacingAssistantErrorText(assistant),
          renderRecordedAssistantFailureCopy(structuredClone(assistant)),
        ]) {
          expect(reply).toContain(winner);
          expect(reply).not.toContain(loser);
        }
      }
    }
  });

  it.each([undefined, "reasoning", "reasoning.effort", "thinking.type"])(
    "requires field evidence for a saved or thrown reasoning requirement (%s)",
    (param) => {
      const message = "Reasoning is required.";
      const errorMessage = "400 " + message;
      const errorBody = param && JSON.stringify({ error: { param, message } });
      const fields = { errorMessage, errorBody };
      const assistant = makeAssistant(fields);
      expect(formatUserFacingAssistantErrorText(assistant)).toContain("/think minimal");
      const thrown = Object.assign(new Error(errorMessage), { errorBody });
      const expected = param && param !== "reasoning" ? "/think minimal" : "LLM request rejected:";
      for (const reply of [
        renderRecordedAssistantFailureCopy(structuredClone(assistant)),
        resolveReplyFailoverFacts(thrown, errorMessage).requestFailureText,
      ]) {
        expect(reply).toContain(expected);
        expect(reply).toContain("Reasoning is required");
      }
    },
  );

  it("keeps the observed conversation recovery when only the headline was saved", () => {
    const message = {
      errorMessage: "400 Reasoning is required.",
      observedFailure: { code: "item_conflict", reason: "format" },
    };
    for (const includeRawFormatDetails of [true, false]) {
      expect(renderRecordedAssistantFailureCopy(message, { includeRawFormatDetails })).toContain(
        "/compact",
      );
    }
  });

  it.each([
    [400, "Invalid request."],
    [400, "Bad Request"],
    [400, "Bad Request!"],
    [422, "Invalid request."],
    [422, "Unprocessable Entity."],
    [422, "Unprocessable Content!"],
  ] as const)("recovers a final item conflict behind %i %s", (status, label) => {
    const errorMessage = status + " " + label;
    const conflict = {
      code: "item_conflict",
      type: "invalid_request_error",
      message: "An input item conflicts with an existing record.",
    };
    const unrelated = { param: "service_tier", message: "Invalid service tier." };
    const attempt = (error: object, code: number = status) => ({
      status: code,
      details: { error },
    });
    const rejected = attempt(conflict);
    const other = attempt(unrelated);
    for (const [error, recover] of [
      [conflict, true],
      [{ ...conflict, message: "Please retry." }, true],
      [{ message: conflict.message }, true],
      [{ attempts: [other, rejected] }, true],
      [{ attempts: [rejected, other] }, false],
      [{ attempts: [other, attempt(conflict, 503)] }, false],
    ] as const) {
      const errorBody = JSON.stringify({ error });
      const assistant = makeAssistant({ errorMessage, errorBody });
      for (const text of [
        formatUserFacingAssistantErrorText(assistant),
        renderRecordedAssistantFailureCopy(structuredClone(assistant)),
      ]) {
        expect(text).toBeTruthy();
        expect(text?.includes("/compact")).toBe(recover);
      }
    }
    const detached = JSON.stringify({ error: { message: effortHeadline } });
    for (const text of copies(makeAssistant({ errorMessage, errorBody: detached }))) {
      expect(text).toContain(label.replace(/[.!]$/u, ""));
      expect(text).not.toContain("supportsReasoningEffort");
    }
    const errorBody = JSON.stringify({ error: conflict });
    for (const text of copies(
      makeAssistant({ errorMessage: status + " " + outputHeadline, errorBody }),
    )) {
      expect(text).toContain("reply length");
    }
  });

  it.each(["400", "400 Bad Request", "422 Unprocessable Entity"])(
    "keeps the last proxy status ahead of conflict recovery for %s",
    (errorMessage) => {
      const error = {
        code: "item_conflict",
        message: "An input item conflicts with an existing record.",
      };
      for (const status of [422, 503]) {
        const errorBody = JSON.stringify({ attempts: [{ status, details: { error } }] });
        for (const reply of copies(makeAssistant({ errorMessage, errorBody }))) {
          expect(reply).toBeTruthy();
          expect(reply?.includes("/compact")).toBe(status === 422);
        }
      }
    },
  );

  it("keeps a plain diagnostic body out of replies when the headline is missing", () => {
    const assistant = makeAssistant({
      errorMessage: "",
      errorBody: "PRIVATE_DIAGNOSTIC",
      errorType: "invalid_request_error",
    });
    for (const reply of copies(assistant)) {
      expect(reply).toBeTruthy();
      expect(reply).not.toContain("PRIVATE");
    }
  });
  it.each([
    [effortHeadline, 422, "reasoning.summary", "reasoning summary setting"],
    [effortHeadline, 422, "reasoning.effort", "/think minimal"],
    [effortHeadline, 422, "service_tier", undefined],
    [effortHeadline, 503, "reasoning.summary", undefined],
    [outputHeadline, 422, "reasoning.summary", "reasoning summary setting"],
    [outputHeadline, 422, "reasoning.effort", "/think minimal"],
    [cacheHeadline, 422, "reasoning.summary", "reasoning summary setting"],
  ] as const)(
    "uses the final proxy rejection for live and saved advice (%s, %i, %s)",
    (message, status, param, advice) => {
      const error = {
        message,
        attempts: [{ status, details: { error: { param, message: "Reasoning is required." } } }],
      };
      const msg = makeAssistant({
        errorMessage: "400 " + message,
        errorBody: JSON.stringify(error),
      });
      for (const reply of copies(msg)) {
        expect(reply).toBeTruthy();
        expect(reply).not.toContain("supportsReasoningEffort");
        if (advice) {
          expect(reply).toContain(advice);
        } else {
          expect(reply).not.toMatch(/\/think|reasoning summary/);
        }
      }
    },
  );

  it.each([
    ["Unsupported parameter: 'reasoning_effort'.", 600],
    ["Reasoning is required.", 600],
    ["Reasoning is required.", 17_000],
  ] as const)(
    "does not infer effort advice from an incomplete saved error (%s, %i)",
    (message, length) => {
      const projection = projectProviderError({
        status: 400,
        message,
        body: {
          message,
          trace: "x".repeat(length),
          attempts: [{ status: 422, details: { error: { param: "reasoning.summary", message } } }],
        },
      });
      const msg = makeAssistant(projection);
      expect(msg.errorBody).toContain(length === 600 ? "[truncated]" : "diagnostic JSON redacted");
      expect(formatUserFacingAssistantErrorText(msg)).toContain("reasoning summary setting");
      const saved = structuredClone(msg);
      for (const text of copies(saved)) {
        expect(text).toBeTruthy();
        expect(text).not.toMatch(/\/think|supportsReasoningEffort|reasoning summary setting/);
      }
    },
  );

  it.each(["error", "response.failed"])(
    "keeps the matched validation explanation from a Responses %s event",
    (event) => {
      const code = "invalid_value";
      for (const [param, message, expected] of [
        ["service_tier", "Invalid service_tier argument", "Invalid service\\_tier argument"],
        ["reasoning.summary", "Invalid summary value. Try concise.", "Try concise"],
        ["reasoning.summary", "Pick brief or extended mode.", "brief or extended"],
        ["reasoning.summary", "Supported values are: auto, off.", "auto"],
        [
          "reasoning.summary",
          '400 Bad Request: {"error":{"param":"reasoning.summary","message":"Choose brief."}}',
          "Choose brief",
        ],
        ["reasoning.effort", "Unsupported value. Supported values are: low.", "Supported values"],
      ] as const) {
        const error = { code, message, param, type: "invalid_request_error" };
        const projection = projectProviderError(
          event === "error"
            ? { code, message: `Error Code ${code}: ${message}`, error }
            : { code, message: `${code}: ${message}`, response: { error } },
        );
        const assistant = makeAssistant(projection);
        for (const copy of [assistant, structuredClone(assistant)]) {
          for (const text of copies(copy)) {
            expect(text).toContain(expected);
            expect(text).not.toMatch(/\/new|\/think/);
          }
          expect(
            renderRecordedAssistantFailureCopy(copy, { includeRawFormatDetails: false }),
          ).not.toContain(expected);
        }
      }
    },
  );

  it("keeps the sanitized explanation when a flat Responses event has no validation type", () => {
    const code = "invalid_value";
    const message = 'Invalid summary value {"example":"PRIVATE"}. Try concise.';
    const assistant = makeAssistant(
      projectProviderError({
        code,
        message: `Error Code ${code}: ${message}`,
        error: { type: "error", code, message, param: "reasoning.summary" },
      }),
    );
    for (const text of [formatAssistantErrorText(assistant), ...copies(assistant)]) {
      expect(text).toContain("Try concise");
      expect(text).not.toContain("PRIVATE");
    }
  });

  it("does not use a Responses code to expose unrelated or quoted diagnostic data", () => {
    const error = { code: "invalid_value", param: "service_tier", type: "invalid_request_error" };
    for (const [code, message, body] of [
      ["invalid_value", "Invalid argument", "PRIVATE"],
      ["different_code", "Invalid argument", "PRIVATE"],
      ["invalid_value", 'Invalid choice {"value":"PRIVATE"}', 'Invalid choice {"value":"PRIVATE"}'],
    ] as const) {
      const msg = makeAssistant(
        projectProviderError({
          code,
          message: `Error Code ${code}: ${message}`,
          error: { ...error, message: body },
        }),
      );
      for (const reply of [...copies(msg), ...copies(structuredClone(msg))]) {
        expect(reply).toBeTruthy();
        expect(reply).not.toContain("PRIVATE");
      }
    }
  });

  it.each([
    [400, "reasoning.summary", "Unsupported value. Supported values are: concise, detailed."],
    [422, "reasoning_summary", 'Invalid value {"example":"PRIVATE"}. Choose concise or detailed.'],
  ] as const)(
    "keeps the choices when only the field names the summary (%i, %s)",
    (status, param, message) => {
      const error = { type: "invalid_request_error", param, message };
      const assistant = makeAssistant({ errorMessage: status + " " + JSON.stringify({ error }) });
      for (const text of [formatAssistantErrorText(assistant), ...copies(assistant)]) {
        expect(text).toContain("reasoning summary setting");
        expect(text).toContain("concise");
        expect(text).toContain("detailed");
        expect(text).not.toMatch(/PRIVATE|\/think|supportsReasoningEffort/);
      }
      const hidden = renderRecordedAssistantFailureCopy(assistant, {
        includeRawFormatDetails: false,
      });
      expect(hidden).toContain("reasoning summary setting");
      expect(hidden).not.toMatch(/PRIVATE|concise|detailed/);
    },
  );

  it("does not present effort levels as choices for a rejected summary", () => {
    for (const offered of ["medium", "'low', 'high'", '["low", "medium"]']) {
      const error = {
        param: "reasoning.summary",
        message: "Unsupported value. Supported values are: " + offered + ".",
      };
      const assistant = makeAssistant({ errorMessage: "400 " + JSON.stringify({ error }) });
      for (const text of copies(assistant)) {
        expect(text).toContain("reasoning summary setting");
        expect(text).not.toMatch(/Supported values|\/think/);
      }
    }
  });

  it.each(["direct", "proxy"])("keeps the selected summary guidance from a %s error", (source) => {
    const details = { param: "reasoning.summary", message: "Invalid summary value. Try concise." };
    const error =
      source === "direct"
        ? details
        : {
            message: "Unsupported parameter: 'reasoning_effort'.",
            attempts: [{ status: 400, details }],
          };
    const raw = JSON.stringify({ error });
    const errorMessage = "400 " + (source === "direct" ? raw : details.message);
    for (const text of copies(makeAssistant({ errorMessage, errorBody: raw }))) {
      expect(text).toContain("Invalid summary value");
      expect(text).toContain("Try concise");
    }
  });

  it.each([
    [400, "Bad Request", true, undefined],
    [422, "Unprocessable Entity", true, undefined],
    [400, "Param Incorrect", true, undefined],
    [400, "Param Incorrect", false, "invalid_api_key"],
    [400, "Param Incorrect: service_tier", false, undefined],
    [400, "Invalid service tier.", false, undefined],
    [429, "Bad Request", false, undefined],
    [400, "Bad Request", false, "503"],
    [400, "Bad Request", false, "invalid_api_key"],
  ] as const)(
    "uses a validation body only with a generic headline and no conflicting label (%i, %s, %s, %s)",
    (status, message, advise, errorCode) => {
      const error = {
        type: "invalid_request_error",
        message: "Unsupported parameter: 'reasoning_effort'.",
      };
      const msg = makeAssistant(
        projectProviderError({ status, message, errorCode, body: { error } }),
      );
      for (const text of [...copies(msg), ...copies(structuredClone(msg))]) {
        expect(text).toBeTruthy();
        expect(text?.includes("supportsReasoningEffort")).toBe(advise);
      }
    },
  );

  it.each([400, 422])("keeps sign-in guidance ahead of a bare %i validation error", (status) => {
    const detail = { param: "reasoning.summary", message: "Invalid summary value. Try concise." };
    const project = (code: string) =>
      makeAssistant(
        projectProviderError({
          status,
          message: String(status),
          body: { error: { ...detail, code } },
        }),
      );
    for (const [code, reason] of [
      ["invalid_api_key", "auth"],
      ["DEACTIVATED_WORKSPACE", "auth_permanent"],
    ] as const) {
      const rejected = project(code);
      const recovery = renderAssistantRequestFailureCopy({ reason });
      expect(recovery).toBeTruthy();
      for (const msg of [rejected, structuredClone(rejected)]) {
        expect([formatAssistantErrorText(msg), ...copies(msg)]).toEqual([
          recovery,
          recovery,
          recovery,
        ]);
      }
    }
    for (const text of copies(project("invalid_value"))) {
      expect(text).toContain("reasoning summary setting");
    }
  });

  it.each([...OVERRIDE_CODES, "incomplete_tool_call"])(
    "keeps recovery for %s ahead of detached configuration advice",
    (code) => {
      const fields = {
        errorCode: code,
        errorMessage: "400 Param Incorrect",
        errorBody: JSON.stringify({
          error: { type: "invalid_request_error", message: effortHeadline },
        }),
      };
      for (const reply of copies(makeAssistant(fields))) {
        expect(reply).toBeTruthy();
        expect(reply).toBe(renderAssistantRequestFailureCopy({ code }));
      }
    },
  );

  it("gives the custom-model opt-out for rejected reasoning controls", () => {
    const detail = "'reasoning_effort' is not supported for this model";
    expectBoth(
      "This model endpoint does not support reasoning_effort. Set compat.supportsReasoningEffort: false on this model in your custom provider configuration and try again.",
      {
        provider: "custom-local",
        model: "reasoning-model",
        errorMessage: `400 ${JSON.stringify({ error: { type: "invalid_request_error", message: detail } })}`,
      },
    );
  });

  it("preserves the provider rejection across live and saved replies", () => {
    expectBoth(String.raw`LLM request rejected: Invalid service\_tier argument`, {
      errorMessage: "Invalid service_tier argument",
      errorType: "invalid_request_error",
      errorBody: "PRIVATE_NON_ERROR_BODY",
    });
    expectBoth(
      String.raw`LLM request rejected: gpt\-test does not support Ultrafast\. Choose a supported speed\.`,
      {
        errorMessage: "gpt-test does not support Ultrafast. Choose a supported speed.",
        errorType: "invalid_request_error",
      },
    );
  });

  it("explains an Ollama embedding model rejection in live and saved replies", () => {
    const errorBody = JSON.stringify({ error: '"bge-m3:latest" does not support chat' });
    expectBoth(
      String.raw`bge\-m3\:latest is an embedding model and cannot chat; pick a chat model with /model (or remove it from models.providers.ollama.models).`,
      { provider: "ollama", model: "bge-m3:latest", errorMessage: "400 " + errorBody, errorBody },
    );
  });

  it.each([
    ["422 Unprocessable Entity: ", "reasoning.summary", 422, "reasoning summary setting"],
    ["400 Bad Request: ", "reasoning_summary", 400, "reasoning summary setting"],
    ["422 Unprocessable Content: ", "reasoning.effort", 422, "/think minimal"],
    ["400 Bad Request: ", "reasoning.summary", 503, undefined],
    ["400 Bad Request: ", "service_tier", 400, undefined],
  ] as const)(
    "reads inline validation fields before offering effort guidance (%s, %s, %i)",
    (prefix, param, status, advice) => {
      const error = { type: "invalid_request_error", param, message: "Reasoning is required." };
      const payload =
        status === 503
          ? {
              attempts: [
                { status: 400, details: { error: { ...error, param: "reasoning.effort" } } },
                { status, details: { error } },
              ],
            }
          : { error };
      const inner = prefix + JSON.stringify({ ...payload, trace: "PRIVATE_TRACE" });
      for (const errorMessage of [
        inner,
        ...[undefined, "reasoning", "think", "thinking"].map((parentParam) =>
          JSON.stringify({
            error: { type: "invalid_request_error", param: parentParam, message: inner },
          }),
        ),
      ]) {
        const assistant = makeAssistant({ errorMessage });
        for (const reply of [formatAssistantErrorText(assistant), ...copies(assistant)]) {
          expect(reply).toBeTruthy();
          expect(reply).not.toContain("PRIVATE_TRACE");
          if (advice) {
            expect(reply).toContain(advice);
          } else {
            expect(reply).not.toMatch(/\/think|reasoning summary setting|supportsReasoningEffort/);
          }
        }
      }
    },
  );

  it.each([
    ["503 Service Unavailable", false],
    ["503", false],
    ["500 Internal Server Error", false],
    ["429 Too Many Requests", false],
    ["400 Bad Request", true],
    ["400 Bad Request!", true],
    ["422 Unprocessable Entity", true],
    ["422 Unprocessable Entity.", true],
    ["422 Unprocessable Content!", true],
    ["", true],
  ] as const)(
    "checks the response status before using a detached validation remedy (%s)",
    (errorMessage, validation) => {
      for (const [message, remedy] of [
        [cacheHeadline, "/new"],
        [outputHeadline, "reply length"],
      ] as const) {
        // With no HTTP status, the type is the only validation signal.
        for (const type of errorMessage
          ? ["invalid_request_error", undefined]
          : ["invalid_request_error"]) {
          const error = { type, message };
          const assistant = makeAssistant({ errorMessage, errorBody: JSON.stringify({ error }) });
          for (const text of copies(assistant)) {
            expect(text).toBeTruthy();
            expect(text?.includes(remedy)).toBe(validation);
          }
        }
      }
    },
  );

  it.each([
    "400 Bad Request!",
    "OpenAI API error (422): Unprocessable Content.",
    "400 Param Incorrect:",
  ])("keeps the final field and status ahead of reply-limit advice after %s", (errorMessage) => {
    const attempt = (status: number, param: string) => ({
      status,
      details: { error: { param, message: outputHeadline } },
    });
    const limit = attempt(422, "max_tokens");
    const unavailable = attempt(503, "max_tokens");
    for (const [last, advise] of [
      [limit, true],
      [attempt(422, "service_tier"), false],
      [attempt(429, "max_tokens"), false],
      [unavailable, false],
    ] as const) {
      const errorBody = JSON.stringify({ attempts: [advise ? unavailable : limit, last] });
      const assistant = makeAssistant({ errorMessage, errorBody });
      const saved = structuredClone(assistant);
      const thrown = Object.assign(new Error(errorMessage), { errorBody });
      for (const text of [
        formatUserFacingAssistantErrorText(assistant),
        renderRecordedAssistantFailureCopy(saved),
        renderRecordedAssistantFailureCopy(saved, { includeRawFormatDetails: false }),
        resolveReplyFailoverFacts(thrown, errorMessage).requestFailureText,
      ]) {
        expect(text?.includes("Lower its reply limit") ?? false).toBe(advise);
      }
    }
  });

  it.each([
    [outputHeadline, replyLimitCopy],
    ["max_output_tokens 4096 exceeds maximum output tokens: 2048", replyLimitCopy],
    [
      '"bge-m3" does not support chat',
      String.raw`bge\-m3 is an embedding model and cannot chat; pick a chat model with /model (or remove it from models.providers.ollama.models).`,
    ],
    [
      "Invalid session transcript entry",
      "OpenClaw couldn't read this conversation's history. Ask the Gateway operator to try `openclaw doctor --fix`. If it still fails, preserve the history and contact support with the Gateway logs.",
    ],
  ] as const)(
    "keeps the explicit validation remedy when only the separate body is clipped (%s)",
    (message, expected) => {
      for (const status of [400, 422]) {
        const body = { message, trace: "PRIVATE_TRACE" + "x".repeat(600) };
        const error = Object.assign(new Error(message), { status, body });
        const projection = projectProviderError(error);
        expect(projection.errorBody).toContain("[truncated]");
        const msg = makeAssistant(projection);
        const saved = structuredClone(msg);
        for (const reply of [
          formatAssistantErrorText(msg),
          ...copies(msg),
          ...copies(saved),
          renderRecordedAssistantFailureCopy(saved, { includeRawFormatDetails: false }),
          resolveReplyFailoverFacts(error, projection.errorMessage).requestFailureText,
        ]) {
          expect(reply).toBe(expected);
        }
      }
    },
  );

  it.each([400, 422])(
    "does not infer a limit from a clipped %i body or overrule conflicting evidence",
    (status) => {
      const trace = outputHeadline + "x".repeat(600);
      for (const fields of [
        { message: "Invalid request.", body: { trace } },
        { message: "max_tokens 384000 exceeds maximum for model example-5", body: { trace } },
        { message: outputHeadline, body: { trace }, errorCode: "503" },
        { message: outputHeadline, body: { trace }, errorCode: "invalid_api_key" },
        { message: outputHeadline, body: { status: 503, message: "Service unavailable" } },
      ]) {
        const msg = makeAssistant(projectProviderError({ status, ...fields }));
        for (const text of [...copies(msg), ...copies(structuredClone(msg))]) {
          expect(text).toBeTruthy();
          expect(text).not.toMatch(/reply length|\/think|supportsReasoningEffort|\/new/);
        }
      }
    },
  );

  it("drops the stale validation remedy when the last proxy attempt failed upstream", () => {
    for (const message of [cacheHeadline, outputHeadline]) {
      const assistant = makeAssistant({
        errorMessage: "400 " + message,
        errorBody: JSON.stringify({
          message,
          attempts: [
            {
              status: 503,
              details: { error: { param: "reasoning.summary", message: "Reasoning is required." } },
            },
          ],
        }),
      });
      for (const text of copies(assistant)) {
        expect(text).toBeTruthy();
        expect(text).not.toMatch(/\/new|reply length|\/think|reasoning summary setting/);
      }
    }
  });

  it.each(["code", "numeric", "type", "projected"])(
    "honors a server status in the %s label before cache advice",
    (label) => {
      const error = {
        type: label === "type" ? "503" : "invalid_request_error",
        code: label === "code" ? "503" : label === "numeric" ? 503 : undefined,
        message: cacheHeadline,
      };
      const msg = makeAssistant({
        errorCode: label === "projected" ? "503" : "400",
        errorMessage: "400 Bad Request",
        errorBody: JSON.stringify({ error }),
      });
      for (const text of copies(msg)) {
        expect(text).toBeTruthy();
        expect(text).not.toContain("/new");
      }
    },
  );

  it.each([
    [422, cacheHeadline, "/new"],
    [503, cacheHeadline, "/new"],
    [422, outputHeadline, "Lower its reply limit"],
    [503, outputHeadline, "Lower its reply limit"],
  ] as const)(
    "withholds %s proxy advice when history loses the final attempt (%s)",
    (status, message, remedy) => {
      const projection = projectProviderError({
        status: 400,
        message,
        body: {
          trace: "x".repeat(600),
          error: {
            message,
            attempts: [{ status, details: { error: { type: "invalid_request_error", message } } }],
          },
        },
      });
      const msg = makeAssistant(projection);
      expect(msg.errorBody).toContain("[truncated]");
      expect(formatUserFacingAssistantErrorText(msg)?.includes(remedy)).toBe(status === 422);
      for (const reply of copies(structuredClone(msg))) {
        expect(reply).toBeTruthy();
        expect(reply).not.toContain(remedy);
      }
    },
  );

  it.each([
    ["max_tokens", outputHeadline],
    ["max_output_tokens", "max_output_tokens 4096 exceeds maximum output tokens: 2048"],
    [
      "max_completion_tokens",
      "max_completion_tokens (4096) exceeds the maximum output tokens (2048)",
    ],
    ["max_new_tokens", "max_new_tokens 4096 exceeds maximum output tokens: 2048"],
    ["service_tier", "The selected tier is unavailable for this model."],
  ] as const)("keeps the bounded explanation for a wrapped %s failure", (param, message) => {
    for (const field of [param, undefined]) {
      const inner = { error: { param: field, message }, trace: "PRIVATE_TRACE" };
      const outer = {
        type: "invalid_request_error",
        param,
        message: "400 Bad Request: " + JSON.stringify(inner),
      };
      const error = Object.assign(new Error(JSON.stringify({ error: outer })), { status: 400 });
      const projection = projectProviderError(error);
      const projectedAssistant = makeAssistant(projection);
      const saved = structuredClone(projectedAssistant);
      const expected =
        param === "service_tier"
          ? String.raw`LLM request rejected: The selected tier is unavailable for this model\.`
          : replyLimitCopy;
      for (const text of [
        ...copies(projectedAssistant),
        ...copies(saved),
        resolveReplyFailoverFacts(error, projection.errorMessage).requestFailureText,
      ]) {
        expect(text).toBe(expected);
      }
      const hidden = renderRecordedAssistantFailureCopy(saved, { includeRawFormatDetails: false });
      if (param === "service_tier") {
        expect(hidden).not.toMatch(/selected tier|PRIVATE_TRACE/);
      } else {
        expect(hidden).toBe(expected);
      }
    }
  });

  it.each([
    [
      "reasoning.summary",
      "400 Bad Request: ",
      "Unsupported value. Supported values are: concise, detailed.",
    ],
    [
      "reasoning_summary",
      "422: OpenAI API error (400): ",
      'Invalid summary value {"input":"PRIVATE"}. Try concise.',
    ],
  ] as const)("shows the matched child explanation for %s once", (param, prefix, message) => {
    for (const field of [param, undefined]) {
      const inner = { error: { param: field, message }, trace: "PRIVATE" };
      const outer = {
        type: "invalid_request_error",
        param,
        message: prefix + JSON.stringify(inner),
      };
      const error = Object.assign(new Error(JSON.stringify({ error: outer })), { status: 400 });
      const projection = projectProviderError(error);
      const assistant = makeAssistant(projection);
      const saved = structuredClone(assistant);
      for (const text of [
        ...copies(assistant),
        ...copies(saved),
        resolveReplyFailoverFacts(error, projection.errorMessage).requestFailureText,
      ]) {
        expect(text?.match(/concise/g)).toHaveLength(1);
        expect(text?.match(/summary/gi)).toHaveLength(1);
        expect(text).not.toMatch(/PRIVATE|\/think|supportsReasoningEffort/);
      }
      const hidden = renderRecordedAssistantFailureCopy(saved, { includeRawFormatDetails: false });
      expect(hidden).toContain("reasoning summary setting");
      expect(hidden).not.toMatch(/concise|PRIVATE/);
    }
  });

  it("does not show an unrelated choice or an effort offer inside a summary error", () => {
    const param = "reasoning.summary";
    for (const child of [
      { param: "service_tier", message: "Try concise." },
      { param, message: "Unsupported value. Supported values are: low." },
      { param, message: "Reasoning is required." },
    ]) {
      const message = "422 " + JSON.stringify({ error: child });
      const errorMessage = "400 " + JSON.stringify({ error: { param, message } });
      for (const text of copies(makeAssistant({ errorMessage }))) {
        expect(text).toContain("reasoning summary setting");
        expect(text).not.toMatch(/concise|Supported values|Reasoning is required|\/think/);
      }
    }
  });

  it("requires a complete, compatible explanation before using a quoted reply limit", () => {
    const detail = { param: "max_tokens", message: outputHeadline };
    const nested = (error: object) => "422 Unprocessable Entity: " + JSON.stringify({ error });
    for (const message of [
      nested({ ...detail, param: "service_tier" }),
      nested({ ...detail, code: "invalid_api_key" }),
      nested({ ...detail, status: 503 }),
      nested({ ...detail, message: nested({ ...detail, param: "other" }) }),
      nested(detail).slice(0, -1),
      JSON.stringify({ trace: detail }),
      JSON.stringify({ message: outputHeadline }),
    ]) {
      const errorMessage = "400 " + JSON.stringify({ error: { param: detail.param, message } });
      for (const text of copies(makeAssistant({ errorMessage }))) {
        expect(text).toBeTruthy();
        expect(text).not.toMatch(/reply limit|\/think|PRIVATE_TRACE/);
      }
    }
  });

  it.each(["429", "503"])(
    "honors a nested %s on the same field before giving settings advice",
    (code) => {
      const param = "reasoning.summary";
      const message =
        "400 Bad Request: " +
        JSON.stringify({ error: { code, param, message: "Reasoning is required." } });
      const assistant = makeAssistant({
        errorMessage: "400 " + JSON.stringify({ error: { param, message } }),
      });
      for (const text of copies(assistant)) {
        expect(text).toBeTruthy();
        expect(text).not.toMatch(/reasoning summary setting|\/think/);
      }
    },
  );

  it.each([
    ["service_tier", outputHeadline],
    ["service_tier", cacheHeadline],
    ["service_tier", '"bge-m3" does not support chat'],
    ["service_tier", "Invalid session transcript entry"],
    ["reasoning.max_tokens", outputHeadline],
    ["reasoning.summary", outputHeadline + " for summary."],
  ] as const)(
    "quotes a validation error without prescribing a different setting (%s, %s)",
    (param, message) => {
      const body = JSON.stringify({
        error: { type: "invalid_request_error", param, message },
        trace: "PRIVATE_TRACE",
      });
      const error = Object.assign(new Error("Param Incorrect: " + body), { status: 400 });
      const projection = projectProviderError(error);
      const assistant = makeAssistant(projection);
      const saved = structuredClone(assistant);
      for (const reply of [
        ...copies(assistant),
        ...copies(saved),
        resolveReplyFailoverFacts(error, projection.errorMessage).requestFailureText,
      ]) {
        expect(reply).toBe(formatProviderRejectionMarkdown(message));
      }
      const hidden = renderRecordedAssistantFailureCopy(saved, { includeRawFormatDetails: false });
      expect(hidden).toBeTruthy();
      expect(hidden).not.toMatch(
        /PRIVATE_TRACE|LLM request rejected:|Lower its reply limit|is an embedding model|doctor --fix|Start a new conversation/,
      );
    },
  );

  it.each([
    ["max_tokens", outputHeadline, "Lower its reply limit"],
    ["cache_control", cacheHeadline, "Start a new conversation"],
    ["messages.0.content.1.cache_control", cacheHeadline, "Start a new conversation"],
    ["model", '"bge-m3" does not support chat', "is an embedding model"],
  ] as const)("keeps recovery for a matching %s field", (param, message, remedy) => {
    const errorBody = JSON.stringify({ error: { type: "invalid_request_error", param, message } });
    for (const reply of copies(makeAssistant({ errorMessage: "422 Param Incorrect", errorBody }))) {
      expect(reply).toContain(remedy);
    }
  });

  it("uses a complete error before a clipped trace only to rule out unrelated advice", () => {
    const trace = "PRIVATE_TRACE" + "x".repeat(600);
    const error = { param: "service_tier", message: outputHeadline };
    for (const [body, expected] of [
      [{ error, trace }, false],
      [{ error: { ...error, param: "max_tokens" }, trace }, true],
      [{ error: { ...error, message: "Another request." }, trace }, true],
      [{ error: { message: outputHeadline }, trace }, true],
      [{ error: null, metadata: error, trace }, true],
      [{ error: { ...error, trace } }, true],
    ] as const) {
      const saved = structuredClone(
        makeAssistant(projectProviderError({ status: 400, message: outputHeadline, body })),
      );
      expect(saved.errorBody).toContain("[truncated]");
      for (const text of [
        ...copies(saved),
        renderRecordedAssistantFailureCopy(saved, { includeRawFormatDetails: false }),
      ]) {
        expect(text?.includes("Lower its reply limit")).toBe(expected);
        expect(text).not.toContain("PRIVATE_TRACE");
      }
    }
  });

  it("does not prescribe a different setting from the text of a wrapped service tier error", () => {
    const param = "service_tier";
    for (const message of [
      outputHeadline,
      cacheHeadline,
      '"bge-m3" does not support chat',
      "Invalid session transcript entry",
    ]) {
      for (const field of [param, undefined]) {
        const child = { error: { param: field, message } };
        const error = { param, message: "400 Bad Request: " + JSON.stringify(child) };
        const assistant = makeAssistant({ errorMessage: "400 " + JSON.stringify({ error }) });
        for (const text of copies(assistant)) {
          expect(text).toBeTruthy();
          expect(text).not.toMatch(
            /Lower its reply limit|is an embedding model|doctor --fix|Start a new conversation/,
          );
        }
      }
    }
  });

  it("keeps a specific outer field when its message quotes another rejection", () => {
    const child = { param: "reasoning.summary", message: "Reasoning is required." };
    const message = "422 Unprocessable Entity: " + JSON.stringify({ error: child });
    const assistant = makeAssistant({
      errorMessage: JSON.stringify({
        error: { type: "invalid_request_error", param: "service_tier", message },
      }),
    });
    for (const text of copies(assistant)) {
      expect(text).toBeTruthy();
      expect(text).not.toMatch(/\/think|reasoning summary setting/);
    }
  });

  it.each([4, 5])("does not use leftover validation JSON as advice at depth %i", (depth) => {
    let errorMessage =
      "422 Unprocessable Entity: " +
      JSON.stringify({
        error: { param: "service_tier", message: "Reasoning is required." },
        trace: "PRIVATE_TRACE",
      });
    for (let i = 0; i < depth; i++) {
      errorMessage = JSON.stringify({
        error: { type: "invalid_request_error", message: errorMessage },
      });
    }
    const assistant = makeAssistant({ errorMessage });
    for (const reply of [formatAssistantErrorText(assistant), ...copies(assistant)]) {
      expect(reply).toBeTruthy();
      expect(reply).not.toMatch(/\/think|PRIVATE_TRACE|supportsReasoningEffort/);
    }
  });

  it("unwraps direct and nested upstream rejections with status prefix", () => {
    const prefix = "422 Unprocessable Entity: ";
    const inner = JSON.stringify({
      error: { type: "invalid_request_error", message: "Unsupported parameter" },
      request: { input: "PRIVATE_PROMPT" },
    });
    for (const errorMessage of [
      prefix + inner,
      JSON.stringify({ error: { type: "invalid_request_error", message: prefix + inner } }),
    ]) {
      expectBoth("LLM request rejected: Unsupported parameter", { errorMessage });
    }
  });

  it.each([
    [
      JSON.stringify({
        error: { type: "invalid_request_error", message: '{"input":"PRIVATE_PROMPT"}' },
      }),
      PROVIDER_SCHEMA_REJECTION_USER_TEXT,
    ],
    ["422 Unprocessable Content: <html>PRIVATE_PROMPT</html>", runFailure],
    ['400 Bad Request: [{"input":"PRIVATE_PROMPT"}]', runFailure],
    ['422 Unprocessable Entity: [{"input":"PRIVATE_PROMPT"', runFailure],
  ])("keeps raw response bodies out of live and saved replies: %s", (errorMessage, expected) => {
    const assistant = makeAssistant({ errorMessage });
    for (const copy of copies(assistant)) {
      expect(copy).not.toContain("PRIVATE");
    }
    expect(formatAssistantErrorText(assistant)).toBe(expected);
  });

  it("handles partial model context", () => {
    expect(renderAssistantRequestFailureCopy({ model: "test-model" })).toBe(runFailure);
  });
});

it("gives compacted-history recovery guidance for structured and terminal item conflicts", () => {
  const expected =
    "⚠️ The AI service could not recover saved conversation state (item_conflict). Retry this turn. If it still fails, run /compact or choose another model, and share the Gateway logs with the operator.";
  for (const message of [
    {
      errorCode: "item_conflict",
      errorType: "invalid_request_error",
      errorMessage: "An input item conflicts with an existing record.",
    },
    { errorMessage: "LLM request rejected: An input item conflicts with an existing record." },
    { errorMessage: "400 An input item conflicts with an existing record." },
    {
      errorMessage:
        "422 Unprocessable Entity: " +
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "item_conflict",
            message: "Reasoning is required.",
          },
        }),
    },
  ]) {
    expect(renderRecordedAssistantFailureCopy(message)).toBe(expected);
    expect(
      formatUserFacingAssistantErrorText(makeAssistant({ ...message, stopReason: "error" })),
    ).toBe(expected);
  }
  expect(renderRecordedAssistantFailureCopy({ errorMessage: expected })).toBe(expected);
});

it("appends the provider's reason to classified and generic failure copy", () => {
  const cases = [
    [
      '502 {"error":{"message":"Upstream provider openai returned 429: Rate limit reached","type":"upstream_error"}}',
      "Upstream provider openai returned 429: Rate limit reached",
    ],
    [
      '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      "Overloaded",
    ],
    [
      '402 {"error":{"message":"Your credit balance is too low."}}',
      "Your credit balance is too low.",
    ],
    ["Provider stream ended without a reason", "Provider stream ended without a reason"],
  ] as const;
  for (const [raw, detail] of cases) {
    const assistant = makeAssistant({ errorMessage: raw });
    const live = formatUserFacingAssistantErrorText(assistant);
    expect(live.endsWith(`\n\nError details: ${detail}`)).toBe(true);
    expect(live.split(detail)).toHaveLength(2);
  }
  for (const raw of [
    "connect ECONNREFUSED 10.0.0.5:11434",
    '400 {"error":{"type":"invalid_request_error","message":"Bad tool schema"}}',
    '429 {"error":{"type":"rate_limit_error","message":"Rate limit reached: try again in 20s"}}',
  ]) {
    const text = formatUserFacingAssistantErrorText(makeAssistant({ errorMessage: raw }));
    expect(text).not.toContain("Error details:");
  }
});

it("reads the requested model's reason after fallbacks fail", () => {
  const error = new FailoverError("All models failed (2)", {
    reason: "server_error",
    rawError: "fallback timed out",
    requested: { provider: "openai", model: "gpt-5.4" },
    attempts: [
      {
        provider: "openai",
        model: "gpt-5.4",
        reason: "server_error",
        status: 502,
        error: '502 {"error":{"message":"Upstream gateway failed"}}',
        errorIsProviderDiagnostic: true,
      },
      { provider: "anthropic", model: "claude", reason: "timeout", error: "timed out" },
    ],
  });
  expect(appendFailoverErrorDetail("⚠️ Failed.", error)).toBe(
    "⚠️ Failed.\n\nError details: Upstream gateway failed",
  );
});

it("shows timeout diagnostics without inventing a duration for generic errors", () => {
  const abort = Object.assign(
    new Error("This operation was aborted", { cause: new DOMException("Expired", "TimeoutError") }),
    { name: "AbortError" },
  );
  expect(
    resolveReplyFailoverFacts(abort, abort.message).providerRuntimeFailureKind,
  ).toBeUndefined();
  const idle = formatUserFacingAssistantErrorText(
    makeAssistant({ errorMessage: "LLM idle timeout (120s): no response from model" }),
  );
  expect(idle).toContain(
    "Error details: Model response watchdog limit: 120s; elapsed time not reported; no response from model",
  );
  expect(appendProviderErrorDetail("Timed out.", "Request timed out.", "timeout")).toBe(
    "Timed out.\n\nError details: Timeout stage and duration were not reported.",
  );
  expect(appendProviderErrorDetail("Failed.", "Connection error.", "timeout")).toBe("Failed.");
});

it("applies direct and group timeout-detail settings without losing safe shared facts", () => {
  const error = new FailoverError("Request timed out.", {
    reason: "timeout",
    rawError: "LLM idle timeout (120s): no response from model",
  });
  expect(appendAudienceFailureDetail("Failed.", error, { ChatType: "direct" })).toContain("120s");
  expect(appendAudienceFailureDetail("Failed.", error, { ChatType: "group" })).toBe("Failed.");
  expect(
    appendAudienceFailureDetail(
      "Failed.",
      error,
      { ChatType: "group" },
      {
        messages: { providerErrorDetails: { group: true } },
      },
    ),
  ).toContain("120s");
  expect(
    appendAudienceFailureDetail(
      "Failed.",
      error,
      { ChatType: "direct" },
      {
        messages: { providerErrorDetails: { direct: false } },
      },
    ),
  ).toBe("Failed.");
});

it("keeps known native timeout details in opted-in shared replies", () => {
  const detail =
    "Execution time limit reached; elapsed: 1200.003829s; limit: 1200s; pending stage: saving conversation progress.";
  expect(appendProviderErrorDetail("Failed.", detail, "timeout", undefined, true)).toBe(
    "Failed.\n\nError details: " + detail,
  );
});

it("does not share unstructured timeout diagnostics", () => {
  expect(
    appendProviderErrorDetail(
      "Failed.",
      "Timeout while reading Confidential Forecast",
      "timeout",
      undefined,
      true,
    ),
  ).toBe("Failed.");
  const error = new FailoverError("Request timed out.", {
    reason: "timeout",
    timeout: { timeoutPhase: "provider", retryCount: 6 },
  });
  expect(appendFailoverErrorDetail("Failed.", error, true)).toBe(
    "Failed.\n\nError details: Stage: model request; duration not reported; retries: 6.",
  );
});

it.each([false, true])("does not disclose timeout payload echoes (shared=%s)", (shared) => {
  expect(
    appendProviderErrorDetail(
      "Failed.",
      '408 {"error":{"message":"Timeout while processing private project summary"}}',
      "timeout",
      undefined,
      shared,
    ),
  ).toBe("Failed.");
});

it("keeps the aggregate provider diagnostic when the requested attempt has no diagnostic", () => {
  const error = new FailoverError("All models failed", {
    reason: "server_error",
    rawError: '502 {"error":{"message":"Upstream unavailable"}}',
    requested: { provider: "openai", model: "example" },
    attempts: [
      { provider: "openai", model: "example", reason: "unknown", error: "Local setup failure" },
    ],
  });
  expect(appendFailoverErrorDetail("Failed.", error)).toBe(
    "Failed.\n\nError details: Upstream unavailable",
  );
});

it("keeps the requested timeout stage and retries separate from fallback failures", () => {
  const requested = { provider: "openai", model: "example" };
  const fallback = { provider: "other", model: "example" };
  const attempts: FallbackAttempt[] = [];
  appendFailedCandidateAttempt({
    attempts,
    candidate: requested,
    error: new FailoverError("Request timed out.", {
      ...requested,
      reason: "timeout",
      rawError: "Request timed out.",
      timeout: { timeoutPhase: "provider", retryCount: 6 },
    }),
  });
  const lastError = new FailoverError("Unavailable", { ...fallback, reason: "server_error" });
  appendFailedCandidateAttempt({ attempts, candidate: fallback, error: lastError });
  let error: unknown;
  try {
    throwFallbackFailureSummary({
      attempts,
      lastError,
      label: "models",
      formatAttempt: (attempt) => attempt.error,
      candidates: [
        { ...requested, routeOrigin: "requested", routeResolution: "resolved" },
        { ...fallback, routeOrigin: "configured-fallback", routeResolution: "resolved" },
      ],
    });
  } catch (failure) {
    error = failure;
  }
  expect(appendFailoverErrorDetail("Failed.", error)).toBe(
    "Failed.\n\nError details: Stage: model request; duration not reported; retries: 6.",
  );
});

it("strips account identifiers from the provider's reason", () => {
  const live = (message: string) =>
    formatUserFacingAssistantErrorText(
      makeAssistant({ errorMessage: `429 ${JSON.stringify({ error: { message } })}` }),
    ).split("\n\nError details: ")[1];
  expect(
    live(
      "Rate limit reached for gpt-6.3-astra in organization org-Xy12AbCdEf on tokens per min (TPM): Limit 2000000, Used 1998500, Requested 4200. Please try again in 30ms.",
    ),
  ).toBe(
    "Rate limit reached for gpt-6.3-astra in organization [id] on tokens per min (TPM): Limit 2000000, Used 1998500, Requested 4200. Please try again in 30ms.",
  );
  expect(live("Quota exceeded for proj_Ab12Cd34Ef. Contact owner@example.com.")).toBe(
    "Quota exceeded for [id]. Contact [email].",
  );
});

it("keeps only the public Claude usage address in billing details", () => {
  const raw =
    "API Error: 400 Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.";
  const detail = `${raw} See claude.ai/settings/usage?account=private`;
  expect(appendProviderErrorDetail("Failed.", detail, "billing")).toBe(
    `Failed.\n\nError details: ${raw} See [host][path]`,
  );
});

it("keeps only OpenRouter's public settings pages in provider details", () => {
  const detail = (raw: string) =>
    appendProviderErrorDetail("Failed.", raw, "rate_limit").split("\n\nError details: ")[1];
  expect(
    detail("Add 10 credits: https://openrouter.ai/settings/credits?utm_source=api&account=private"),
  ).toBe("Add 10 credits: https://openrouter.ai/settings/credits");
  expect(detail("See https://openrouter.ai/settings/keys/private")).toBe("See [url]");
  expect(detail("See https://openrouter.ai.example/settings/credits")).toBe("See [url]");
  expect(detail("See https://openrouter.ai/settings/privacy-preview")).toBe("See [url]");
  expect(detail("See https://openrouter.ai/settings/privacy/private")).toBe("See [url]");
  expect(detail("Change https://openrouter.ai/settings/privacy, then retry")).toBe(
    "Change https://openrouter.ai/settings/privacy, then retry",
  );
});

it.each([
  [
    "429 Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day: https://openrouter.ai/settings/credits?account=private",
    "You have used today's free requests. Try again after the daily limit resets, add credits at https://openrouter.ai/settings/credits, or connect another provider.",
  ],
  [
    "404 No endpoints found matching your data policy (Free model training). Configure: https://openrouter.ai/settings/privacy?account=private",
    "Your privacy settings with this provider block this model. Change them at https://openrouter.ai/settings/privacy and try again, or choose another model.",
  ],
])("explains a free account's refusal in plain words: %s", (raw, detail) => {
  expect(appendProviderErrorDetail("Failed.", raw, "route_unavailable")).toBe(
    `Failed.\n\nError details: ${detail}`,
  );
});

it("keeps the /context detail command from the request budget error", () => {
  let errorMessage = "";
  try {
    assertCompactionRequestCanFitFromTokens(
      1_854,
      {
        contextWindow: 16_383,
        reserveTokens: 256,
        fixedTokens: 18_551,
        pendingTokens: 0,
        replyTokens: 256,
      },
      false,
    );
  } catch (error) {
    errorMessage = formatErrorMessage(error);
  }
  const message = makeAssistant({ errorMessage });
  expect(formatUserFacingAssistantErrorText(message)).toContain(
    "Use /context detail to reduce fixed context, shorten the request, or select a larger-context model.",
  );
});

it.each([
  ["Cannot read /context", "Cannot read [path]"],
  ["Cannot read /context/secret.txt", "Cannot read [path]"],
  ["Cannot read /context detail/file", "Cannot read [path] detail[path]"],
  ["Use /context/secret.txt to continue", "Use [path] to continue"],
  [
    "Use /context detail/file to reduce fixed context, then retry",
    "Use [path] detail[path] to reduce fixed context, then retry",
  ],
  [
    "Read /secret. Use /context detail to reduce fixed context, not /context/secret.txt",
    "Read [path] Use /context detail to reduce fixed context, not [path]",
  ],
])("hides paths that resemble the /context detail command: %s", (raw, detail) => {
  expect(appendProviderErrorDetail("Failed.", raw, "server_error")).toBe(
    `Failed.\n\nError details: ${detail}`,
  );
});

it("strips IPv6, bracketed hosts, host ports and single-segment private paths", () => {
  for (const identifier of [
    "::1",
    "::1.",
    "2001:db8::",
    "2001:db8::1",
    "fe80::1%eth0",
    "::ffff:192.0.2.1",
    "[::1]:8080",
    "[2001:db8::1]:443",
    "[private-host]:8080",
    "localhost:11434",
    "api.example.com:443",
    "C:\\secret",
    "C:/secret",
    "C:\\Users\\private\\key.txt",
    "\\\\server\\share\\secret",
    "~/secret",
    "~\\secret",
    "/secret",
  ]) {
    const raw = JSON.stringify({ error: { message: "Upstream failed at " + identifier } });
    for (const shared of [false, true]) {
      const text = appendProviderErrorDetail("Failed.", raw, "server_error", undefined, shared);
      expect(text).toContain("Error details: Upstream failed at");
      expect(text).not.toContain(identifier);
    }
  }
  expect(
    appendProviderErrorDetail(
      "Failed.",
      "Upstream failed at 2001:db8:abcd:1234:5678:9abc:def0:1234: unavailable",
      "server_error",
    ),
  ).toBe("Failed.\n\nError details: Upstream failed at [ip]: unavailable");
  expect(
    appendProviderErrorDetail(
      "Failed.",
      "Upstream returned 429: Rate limit reached",
      "server_error",
    ),
  ).toContain("429: Rate limit reached");
  expect(
    appendProviderErrorDetail("Failed.", "Overloaded. Retry after 12:30", "server_error"),
  ).toBe("Failed.\n\nError details: Overloaded. Retry after 12:30");
});

it("preserves provider details in shared formatting when direct delivery opts out", () => {
  const message = makeAssistant({
    errorMessage: '502 {"error":{"message":"Upstream refused this request"}}',
  });
  expect(formatUserFacingAssistantErrorText(message)).toContain("Error details:");
  expect(
    formatUserFacingAssistantErrorText(message, {
      cfg: { messages: { providerErrorDetails: { direct: false } } },
    }),
  ).toBe(formatUserFacingAssistantErrorText(message));
});
