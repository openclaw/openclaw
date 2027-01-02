import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { OAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { coerceToFailoverError, FailoverError } from "../../agents/failover-error.js";
import { AUTH_PROFILE_COOLDOWN_ERROR_CODE } from "../../agents/failover/error.js";
import { ProviderAuthError } from "../../agents/model-auth-runtime-shared.js";
import { runWithAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { resolveSessionLifecycleTerminal } from "../../config/sessions/session-run-lifecycle-projection.js";
import { decodePostgresError } from "../../infra/postgres-sync/protocol.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { ProviderAuthFailure } from "../../plugins/provider-auth-failure.js";
import * as providerFailover from "../../plugins/provider-failover.js";
import { readProviderRunFailurePresentation } from "../../shared/provider-run-failure-presentation.js";
import {
  createAgentLifecycleTerminalBackstop,
  resolveDeferredLifecycleTerminal,
} from "./agent-lifecycle-terminal.js";

const { emitAgentEvent } = vi.hoisted(() => ({ emitAgentEvent: vi.fn() }));

vi.mock("../../infra/agent-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/agent-events.js")>()),
  emitAgentEvent,
}));

describe("createAgentLifecycleTerminalBackstop", () => {
  beforeEach(() => emitAgentEvent.mockClear());

  function createTerminal(
    overrides: Partial<Parameters<typeof createAgentLifecycleTerminalBackstop>[0]> = {},
  ) {
    return createAgentLifecycleTerminalBackstop({
      runId: "run",
      getLifecycleGeneration: () => "generation",
      resolveTerminationFields: () => ({}),
      ...overrides,
    });
  }

  function emitted() {
    expect(emitAgentEvent).toHaveBeenCalledOnce();
    const event = emitAgentEvent.mock.calls[0]?.[0];
    assert.isDefined(event);
    return event;
  }

  function finishing(terminal: ReturnType<typeof createTerminal>, data: Record<string, unknown>) {
    terminal.note({ stream: "lifecycle", data: { phase: "finishing", ...data } });
  }

  function postToolRateLimit() {
    const rateLimitResetAt = Date.now() + 3_200_000;
    const error = new Error("quota reached");
    const result = {
      meta: {
        durationMs: 1,
        agentMeta: { provider: "fixture", model: "fixture-model", sessionId: "session" },
        replayInvalid: true,
        error: {
          kind: "incomplete_turn" as const,
          reason: "rate_limit" as const,
          fallbackSafe: false,
          message: error.message,
          rateLimitResetAt,
        },
      },
    };
    return { result, error, rateLimitResetAt };
  }

  it("preserves the reset on a deferred post-tool rate limit", () => {
    const { result, error, rateLimitResetAt } = postToolRateLimit();
    const terminal = createTerminal();
    const deferred = resolveDeferredLifecycleTerminal(result, terminal, error.message, {
      replayInvalid: true,
    });
    terminal.emit("error", error, deferred.metadata);
    expect(emitted().data).toMatchObject({
      phase: "error",
      replayInvalid: true,
      errorObservation: {
        provider: "fixture",
        model: "fixture-model",
        failoverReason: "rate_limit",
        rateLimitResetAt,
      },
    });
  });

  it.each(["emit", "cron capture"])(
    "keeps the finishing observation ahead of a synthesized post-tool rate limit on %s",
    (route) => {
      const { result, error, rateLimitResetAt } = postToolRateLimit();
      const terminal = createTerminal();
      const lifecycle = route === "cron capture" ? { ...terminal } : terminal;
      const errorObservation = {
        provider: "fixture",
        model: "fixture-model",
        failoverReason: "rate_limit",
        providerErrorCode: "rate_limit_exceeded",
        httpStatus: 429,
        rateLimitResetAt: rateLimitResetAt + 60_000,
      };
      finishing(lifecycle, { errorObservation });
      const deferred = resolveDeferredLifecycleTerminal(result, lifecycle, error.message);
      if (route === "cron capture") {
        lifecycle.capture("error", deferred.error, {
          ...deferred.metadata,
          executionStarted: true,
        });
        terminal.emit("end", result);
      } else {
        terminal.emit("error", error, deferred.metadata);
      }
      expect(emitted().data.errorObservation).toEqual(errorObservation);
    },
  );

  it.each([{ provider: "other", failoverReason: "auth" }, undefined])(
    "honors explicit observation replacement or suppression: %j",
    (errorObservation) => {
      const { result, error } = postToolRateLimit();
      const terminal = createTerminal();
      finishing(terminal, { errorObservation: { httpStatus: 429 } });
      const deferred = resolveDeferredLifecycleTerminal(result, terminal, error.message, {
        errorObservation,
      });
      terminal.emit("error", error, deferred.metadata);
      expect(emitted().data.errorObservation).toEqual(errorObservation);
    },
  );

  it.each([
    {
      code: "unavailable",
      failure: new SqliteWorkerError("PRIVATE_ROLLBACK", "unavailable"),
    },
    {
      code: "session_actor_reconciliation",
      failure: new SqliteWorkerError("PRIVATE_UNCERTAIN_WRITE", "outcome-unknown"),
    },
    {
      code: "57014",
      failure: decodePostgresError({
        name: "error",
        code: "57014",
        message: "PRIVATE_CANCELLED_QUERY",
      }),
    },
  ])("renders $code before terminal events flatten the failure", ({ code, failure }) => {
    const wrapped = new Error("PRIVATE_LIFECYCLE_FAILURE", { cause: failure });
    expect(classifyGatewayStorageFailure(wrapped)).toBe(code);
    const terminal = createTerminal();
    terminal.capture("error", wrapped);
    terminal.emit("error", wrapped);
    const event = emitted();
    expect(event.data).toMatchObject({ phase: "error", executionSettled: true });
    expect(event.data.error).toMatch(/check|reopen|retry/i);
    expect(event.data.error).toMatch(code === "57014" ? /cancel|timeout/i : /confirm|saved/i);
    expect(event.data.error).not.toContain("PRIVATE_");
  });

  it("reports a plain abort as an interruption without changing its retry policy", () => {
    const error = coerceToFailoverError(AbortSignal.abort().reason, { provider: "fixture" });
    createTerminal().emit("error", error);
    const observation = emitted().data.errorObservation;
    expect(observation.failoverReason).toBe("timeout");
    expect(observation.httpStatus).toBeUndefined();
    expect(readProviderRunFailurePresentation(observation)?.title).toBe(
      "The request was interrupted.",
    );
  });

  it("keeps opaque provider codes out of the classified terminal observation", () => {
    const terminal = createTerminal();
    const code = "opaque-provider-observation-test";
    const failure = new FailoverError("Request rejected", {
      reason: "auth",
      provider: "fixture",
      status: 401,
      code,
    });
    terminal.emit("error", failure);
    expect(emitted().data.errorObservation).toMatchObject({
      provider: "fixture",
      failoverReason: "auth",
      httpStatus: 401,
    });
    expect(emitted().data.errorObservation?.providerErrorCode).toBeUndefined();
  });

  it.each([
    { model: "old-model", typedReset: undefined, expectedReset: 1_800_000_060_000 },
    { model: "new-model", typedReset: undefined, expectedReset: undefined },
    { model: "new-model", typedReset: 1_800_000_037_000, expectedReset: 1_800_000_037_000 },
  ])(
    "joins a deadline only to the accepted typed throw's route: %j",
    ({ model, typedReset, expectedReset }) => {
      const terminal = createTerminal();
      finishing(terminal, {
        error: "prior attempt",
        errorObservation: {
          provider: "fixture",
          model: "old-model",
          failoverReason: "rate_limit",
          rateLimitResetAt: 1_800_000_060_000,
        },
      });
      terminal.emit(
        "error",
        new FailoverError("Request delayed", {
          provider: "fixture",
          model,
          reason: "rate_limit",
          status: 429,
          rateLimitResetAt: typedReset,
        }),
      );
      const observation = emitted().data.errorObservation;
      expect(observation).toMatchObject({
        provider: "fixture",
        model,
        failoverReason: "rate_limit",
      });
      expect(observation.rateLimitResetAt).toBe(expectedReset);
    },
  );

  it("projects an allowlisted access code from the typed throw, not its display text", () => {
    const terminal = createTerminal();
    terminal.emit(
      "error",
      new FailoverError("Could not finish", {
        provider: "fixture",
        model: "test-model",
        reason: "auth",
        status: 401,
        code: "invalid_api_key",
        rawError: '401 {"error":{"message":"Incorrect API key provided","code":"invalid_api_key"}}',
      }),
    );
    expect(emitted().data.errorObservation).toMatchObject({
      provider: "fixture",
      model: "test-model",
      failoverReason: "auth",
      providerErrorCode: "api_key_rejected",
    });
  });

  it.each(["credential_not_found", "no_service", "not_in_session"])(
    "projects a public recovery code for a credential gateway's %s",
    (label) => {
      const terminal = createTerminal();
      terminal.emit(
        "error",
        new FailoverError("Could not finish", {
          provider: "fixture",
          model: "test-model",
          reason: "auth",
          status: 401,
          rawError: `401 {"error":"${label}","message":"Private setup instructions"}`,
        }),
      );
      const { errorObservation } = emitted().data;
      expect(errorObservation).toMatchObject({
        failoverReason: "auth",
        providerErrorCode:
          label === "not_in_session"
            ? "gateway_provider_not_in_session"
            : "gateway_credential_missing",
      });
      expect(JSON.stringify(errorObservation)).not.toContain("Private");
    },
  );

  it("publishes a preparation failure once instead of its cancellation side effect", async () => {
    const preparation: { failure?: Error } = {};
    const terminal = await runWithAgentWorkspaceReadiness(
      {
        sessionKey: "agent:main:preparing",
        waitUntilReady: async () => {},
        assertCurrent: () => {},
        getFailure: () => preparation.failure,
      },
      async () =>
        createTerminal({
          runId: "preparing",
          sessionKey: "agent:main:preparing",
          resolveTerminationFields: () => ({ aborted: true, stopReason: "restart" }),
        }),
    );
    const failure = new Error("Checkout failed; retry this session.");
    terminal.note({ stream: "lifecycle", data: { phase: "start" } });
    preparation.failure = failure;
    finishing(terminal, {
      aborted: true,
      stopReason: "aborted",
      executionStarted: true,
      error: "provider failed",
      errorNotice: "Your plan needs an upgrade",
      errorObservation: { provider: "fixture", failoverReason: "billing", showSummary: true },
    });
    terminal.capture(
      "end",
      {},
      {
        aborted: true,
        stopReason: "restart",
        errorNotice: "Your plan needs an upgrade",
        summaryAsTitle: true,
      },
    );
    terminal.emit("end", {});
    terminal.emit("error", failure);
    const { data } = emitted();
    expect(data).toMatchObject({ phase: "error", error: failure.message, executionSettled: true });
    expect(data).not.toHaveProperty("aborted");
    expect(data).not.toHaveProperty("stopReason");
    expect(data).not.toHaveProperty("executionStarted");
    expect(data).not.toHaveProperty("errorNotice");
    expect(data).not.toHaveProperty("summaryAsTitle");
    expect(data).not.toHaveProperty("errorObservation");
  });

  it("keeps an explicit owner Stop when a backend reports a generic abort without a start event", () => {
    const terminal = createTerminal({
      resolveTerminationFields: () => ({ aborted: true, stopReason: "stop" }),
    });
    terminal.emit("end", { meta: { aborted: true, stopReason: "aborted" } });
    const { data } = emitted();
    expect(data.aborted).toBe(true);
    expect(data).not.toHaveProperty("executionStarted");
  });

  it.each(["preparation", "started", "reported"] as const)(
    "does not attribute a pre-start cancellation to the prior turn (%s)",
    (attempt) => {
      const terminal = createTerminal({
        resolveTerminationFields: () => ({ aborted: true, stopReason: "aborted" }),
      });
      if (attempt === "started") {
        terminal.note({ stream: "lifecycle", data: { phase: "start" } });
      } else if (attempt === "reported") {
        finishing(terminal, { executionStarted: true });
      }
      terminal.emit("error", new Error("aborted"));
      const { data } = emitted();
      expect(data.executionStarted).toBe(
        attempt === "reported" ? true : attempt === "preparation" ? false : undefined,
      );
    },
  );

  it.each(["started", "preparation", "replacement"] as const)(
    "attributes a restart only to a backend start in the current attempt (%s)",
    (attempt) => {
      const terminal = createTerminal({
        runId: "backend-run",
        resolveTerminationFields: () => ({ aborted: true, stopReason: "restart" }),
      });
      if (attempt !== "preparation") {
        terminal.note({ stream: "lifecycle", data: { phase: "start", startedAt: 100 } });
      }
      if (attempt === "replacement") {
        terminal.beginAttempt();
      }
      terminal.emit("end", {});
      const event = emitted();
      expect(event.runId).toBe("backend-run");
      expect(event.data.stopReason).toBe("restart");
      expect(event.data.executionStarted).toBe(attempt === "started" ? true : undefined);
    },
  );

  it.each([
    { label: "a failed attempt waiting to retry", status: "killed" },
    { label: "a returned failure", returned: { livenessState: "blocked" }, status: "killed" },
    {
      label: "a returned model error",
      returned: { livenessState: "blocked", stopReason: "error" },
      status: "killed",
    },
    {
      label: "a run that timed out",
      returned: { livenessState: "blocked", timeoutPhase: "provider" },
      status: "timeout",
    },
  ])("settles a restart after $label as $status", ({ returned, status }) => {
    const terminal = createTerminal({
      resolveTerminationFields: () => ({ aborted: true, stopReason: "restart" }),
    });
    terminal.note({ stream: "lifecycle", data: { phase: "start", startedAt: 100 } });
    finishing(terminal, {
      error: "The request took too long.",
      errorObservation: { provider: "fixture", failoverReason: "timeout" },
      livenessState: "blocked",
    });
    terminal.emit("end", {}, returned);
    const event = emitted();
    expect(event.data).toMatchObject({ stopReason: "restart", executionStarted: true });
    expect(resolveSessionLifecycleTerminal({ ...event, ts: 200 }).status).toBe(status);
  });

  it.each([false, true])("keeps only the selected attempt receipt (retry=%s)", (retry) => {
    const terminal = createTerminal();
    finishing(terminal, {
      error: "first failure",
      assistantTranscriptIdempotencyKey: "saved-A",
    });
    terminal.capture("error", new Error("first failure"));
    expect(emitAgentEvent).not.toHaveBeenCalled();
    if (retry) {
      terminal.beginAttempt();
    }
    terminal.emit("error", new Error(retry ? "preparation failed" : "first failure"));
    const { data } = emitted();
    expect(data.assistantTranscriptIdempotencyKey).toBe(retry ? undefined : "saved-A");
    expect(data.error).toBe(retry ? "preparation failed" : "first failure");
    expect(data.executionSettled).toBe(true);
  });

  it.each([false, true])("replaces pending or captured attempt facts (captured=%s)", (captured) => {
    const terminal = createTerminal({ runId: "recovered", startedAt: 100 });
    finishing(terminal, {
      error: "old capacity error",
      stopReason: "error",
      errorObservation: { httpStatus: 503 },
      timeoutPhase: "provider",
      providerStarted: true,
      aborted: true,
      livenessState: "blocked",
      replayInvalid: true,
      suppressErrorNotice: true,
      assistantTranscriptIdempotencyKey: "old-receipt",
    });
    if (captured) {
      terminal.capture("error", new Error("old capacity error"));
    }
    terminal.replaceAttemptTerminal();
    expect(terminal.getDeferredError()).toBeUndefined();
    terminal.emit("end", {
      meta: { stopReason: "stop", assistantTranscriptIdempotencyKey: "selected" },
    });
    terminal.replaceAttemptTerminal();
    terminal.emit("error", new Error("must not reopen"));
    const event = emitted();
    expect(event.data).toEqual({
      phase: "end",
      startedAt: 100,
      endedAt: expect.any(Number),
      stopReason: "stop",
      assistantTranscriptIdempotencyKey: "selected",
      executionSettled: true,
    });
  });

  it("publishes the provider-owned OAuth summary instead of the wrapped diagnostic", () => {
    const summary =
      "Your refresh token has already been used to generate a new access token. Please try signing in again.";
    const rawDiagnostic = `OAuth token refresh failed for openai: {"error":{"message":"${summary}"}}`;
    const oauthError = new OAuthRefreshFailureError({
      provider: "openai",
      message: rawDiagnostic,
      errorType: "invalid_request_error",
      reason: "refresh_token_reused",
      status: 401,
      summary,
    });
    const error = new Error("wrapped OAuth refresh failure", { cause: oauthError });
    const terminal = createTerminal();

    terminal.emit("error", error);

    const event = emitted();
    expect(event.data.error).toBe(`⚠️ ${summary}`);
    expect(event.data.errorObservation).toEqual({
      provider: "openai",
      failoverReason: "refresh_token_reused",
      providerRuntimeFailureKind: "auth_refresh",
      providerErrorType: "invalid_request_error",
      httpStatus: 401,
    });
    expect(JSON.stringify(event)).not.toContain(rawDiagnostic);
  });

  it("names the provider and an auth failure when a saved sign-in needs a new login", () => {
    const terminal = createTerminal();

    terminal.emit(
      "error",
      new ProviderAuthError("missing-provider-auth", "gemini", "The gemini sign-in has ended.", {
        cause: new ProviderAuthFailure("refresh_rejected"),
      }),
    );

    expect(emitted().data.errorObservation).toEqual({ provider: "gemini", failoverReason: "auth" });
  });

  it("names the provider and stored billing cause of an auth-profile cooldown refusal", () => {
    const terminal = createTerminal();

    terminal.emit(
      "error",
      new FailoverError('Auth profile "google:private" is temporarily unavailable for google/m.', {
        reason: "billing",
        code: AUTH_PROFILE_COOLDOWN_ERROR_CODE,
        provider: "google",
        model: "m",
        profileId: "google:private",
      }),
    );

    expect(emitted().data.errorObservation).toEqual({
      provider: "google",
      model: "m",
      failoverReason: "billing",
    });
    expect(String(emitted().data.error)).toContain("reported a billing problem");
  });

  it.each(
    (["typed", "raw"] as const).flatMap((kind) => [
      [
        kind,
        "selected_auth_profile_unavailable",
        "This saved login isn't available. Choose another login under Models in the OpenClaw app or run `openclaw configure`.",
      ],
      [
        kind,
        AUTH_PROFILE_COOLDOWN_ERROR_CODE,
        kind === "typed"
          ? "⚠️ Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`."
          : "⚠️ The AI service needs a short break. Please try again in a few minutes.",
      ],
    ]),
  )("sanitizes %s auth failure %s without provider discovery", (kind, code, expected) => {
    using classifyProvider = vi
      .spyOn(providerFailover, "classifyProviderFailoverSignalWithPlugin")
      .mockImplementation(() => {
        throw new Error("Terminal presentation must not discover providers");
      });

    const profileId = "openai:private-profile";
    const rawCause = `Codex app-server auth profile "${profileId}" was not found`;
    const terminal = createTerminal({ sessionKey: "agent:main:test" });

    const error =
      kind === "typed"
        ? new FailoverError(rawCause, {
            reason: "auth",
            code,
            profileId,
            cause: new Error(rawCause),
          })
        : Object.assign(new Error(rawCause), { code });
    terminal.emit("error", error);

    const event = emitted();
    expect(event.data.error).toBe(expected);
    expect(JSON.stringify(event)).not.toContain(profileId);
    expect(JSON.stringify(event)).not.toContain(rawCause);
    expect(classifyProvider).not.toHaveBeenCalled();
  });

  it("preserves explicit terminal errorObservation instead of replacing it with fallback reset", () => {
    const fallbackResetAt = Date.UTC(2099, 0, 1, 15, 5);
    const requestedResetAt = Date.UTC(2099, 0, 1, 15, 30);
    const requested = {
      provider: "openai",
      model: "requested",
      reason: "rate_limit" as const,
      rateLimitResetAt: requestedResetAt,
    };
    const fallback = {
      provider: "anthropic",
      model: "fallback",
      reason: "rate_limit" as const,
      rateLimitResetAt: fallbackResetAt,
    };
    const error = new FailoverError("All models failed (2)", {
      ...fallback,
      requested,
      attempts: [requested, fallback],
    });

    const explicitTerminal = createTerminal();
    finishing(explicitTerminal, {
      error: "429 rate limited",
      errorObservation: {
        provider: "anthropic",
        model: "fallback",
        failoverReason: "rate_limit",
        rateLimitResetAt: fallbackResetAt,
      },
    });
    explicitTerminal.emit("error", error, {
      errorObservation: {
        provider: "openai",
        model: "requested",
        failoverReason: "rate_limit",
        rateLimitResetAt: requestedResetAt,
      },
    });
    expect(emitted().data.errorObservation).toEqual({
      provider: "openai",
      model: "requested",
      failoverReason: "rate_limit",
      rateLimitResetAt: requestedResetAt,
    });

    emitAgentEvent.mockClear();
    const suppressedTerminal = createTerminal();
    finishing(suppressedTerminal, {
      error: "429 rate limited",
      errorObservation: {
        provider: "anthropic",
        model: "fallback",
        failoverReason: "rate_limit",
        rateLimitResetAt: fallbackResetAt,
      },
    });
    suppressedTerminal.emit("error", error, { errorObservation: undefined });
    expect(emitted().data.errorObservation).toBeUndefined();

    emitAgentEvent.mockClear();
    const aggregateTerminal = createTerminal();
    aggregateTerminal.emit("error", error);
    expect(emitted().data.errorObservation).toEqual({
      provider: "anthropic",
      failoverReason: "rate_limit",
      rateLimitResetAt: fallbackResetAt,
    });
  });
});
