import { expect, it } from "vitest";
import { ErrorCodes } from "../../packages/gateway-protocol/src/index.js";
import { FailoverError } from "../agents/failover-error.js";
import { throwFallbackFailureSummary } from "../agents/model-fallback-attempt.js";
import { formatPodmanNetworkBlockedMessage } from "../agents/sandbox/network-mode.js";
import {
  SandboxWorkspaceRecoveryError,
  toSandboxProvisioningError,
} from "../agents/sandbox/provisioning-error.js";
import { attachErrorDiagnostic, formatErrorMessageForDisplay } from "../infra/error-diagnostics.js";
import { decodePostgresError } from "../infra/postgres-sync/protocol.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import { IncognitoSessionEndedError } from "../state/incognito-session-error.js";
import { errorShapeFromError } from "./error-shape.js";
import { formatForLog } from "./ws-log.js";

it("preserves actionable sandbox recovery instead of its log summary", () => {
  const message = formatPodmanNetworkBlockedMessage("pasta:--map-gw");
  const error = toSandboxProvisioningError(new Error(message), "podman");
  const packet = JSON.stringify(
    errorShapeFromError(ErrorCodes.UNAVAILABLE, error, { message: "shortened log summary" }),
  );
  const wire: unknown = JSON.parse(packet);
  expect(wire).toMatchObject({ message });
  expect(error.code).toBe("sandbox_provisioning");
  expect(wire).not.toHaveProperty("cause");
});

it("omits the sandbox classification from wrapped recovery text while retaining other codes", () => {
  const cause = Object.assign(new Error("Engine unavailable"), { code: "EACCES" });
  const provisioning = toSandboxProvisioningError(cause, "docker");
  const wrapped = Object.assign(new Error("Workspace setup failed", { cause: provisioning }), {
    code: "WORKSPACE_FAILED",
  });
  const shape = errorShapeFromError(ErrorCodes.UNAVAILABLE, wrapped);
  expect(shape.message).toBe(
    "Workspace setup failed | WORKSPACE_FAILED | Engine unavailable | EACCES",
  );
  expect(
    errorShapeFromError(ErrorCodes.UNAVAILABLE, toSandboxProvisioningError(wrapped, "docker"))
      .message,
  ).not.toContain("sandbox_provisioning");
  expect(provisioning.code).toBe("sandbox_provisioning");
});

it.each([
  "Could not check engine 1. Engine unavailable",
  "Could not check engine | 1 | Engine unavailable",
])("keeps a native exit code once when sandbox recovery text is formatted again: %s", (text) => {
  const native = Object.assign(new Error("Engine unavailable"), { code: 1 });
  const recovery = new Error(text, { cause: native });
  const provisioning = toSandboxProvisioningError(recovery, "docker");
  const message = `${text} | 1`;
  expect(errorShapeFromError(ErrorCodes.UNAVAILABLE, provisioning).message).toBe(message);
  expect(
    errorShapeFromError(
      ErrorCodes.UNAVAILABLE,
      new Error("Files unavailable", { cause: provisioning }),
    ).message,
  ).toBe(`Files unavailable | ${message}`);
});

it("omits the sandbox classification from serialized recovery errors", () => {
  const serialized = {
    name: "SandboxProvisioningError",
    message: "Engine unavailable",
    code: "sandbox_provisioning",
    cause: { code: "EACCES" },
  };
  const compact = Object.defineProperty({ status: 503, code: serialized.code }, "name", {
    value: serialized.name,
  });
  for (const error of [serialized, new Error("Workspace setup failed", { cause: serialized })]) {
    const { message } = errorShapeFromError(ErrorCodes.UNAVAILABLE, error);
    expect(message).toContain("Engine unavailable");
    expect(message).toContain("EACCES");
    expect(message).not.toContain("sandbox_provisioning");
  }
  expect(errorShapeFromError(ErrorCodes.UNAVAILABLE, compact).message).toBe(
    "status=503 code=unknown",
  );
  expect(serialized.code).toBe("sandbox_provisioning");
});

it("shows members the workspace recovery notice without the internal error name", () => {
  const error = new SandboxWorkspaceRecoveryError(new Error("PRIVATE_RUNTIME"));
  const packet = JSON.stringify(
    errorShapeFromError(ErrorCodes.UNAVAILABLE, error, { message: formatForLog(error) }),
  );
  expect(JSON.parse(packet)).toMatchObject({ message: error.notice });
  expect(packet).not.toContain("PRIVATE_RUNTIME");
});

const workerError = (code: ConstructorParameters<typeof SqliteWorkerError>[1]) =>
  new SqliteWorkerError("PRIVATE_WORKER", code);
const diskError = () => Object.assign(new Error("PRIVATE_DISK"), { code: "SQLITE_FULL" });
const envelope = (primary: Error, cleanup = new Error("PRIVATE_CLEANUP")) =>
  new AggregateError([primary, cleanup], "PRIVATE_AGGREGATE", { cause: primary });

function expectStorageFailure(
  result: ReturnType<typeof errorShapeFromError>,
  code: string,
  retryable: boolean | undefined,
  messages: RegExp[],
) {
  expect(result).toMatchObject({ code: ErrorCodes.UNAVAILABLE, details: { code } });
  if (retryable === undefined) {
    expect(result).not.toHaveProperty("retryable");
  } else {
    expect(result.retryable).toBe(retryable);
  }
  for (const message of messages) {
    expect(result.message).toMatch(message);
  }
  expect(result.message).not.toContain("PRIVATE_");
}

it.each([false, true])(
  "fences uncertain siblings at the wire boundary (contention: %s)",
  (contention) => {
    const primary = Object.assign(
      new Error("PRIVATE_PUBLICATION"),
      contention ? { code: "SQLITE_BUSY" } : {},
    );
    const packet = JSON.stringify(
      errorShapeFromError(
        ErrorCodes.INVALID_REQUEST,
        envelope(primary, workerError("outcome-unknown")),
        { retryable: true },
      ),
    );
    const wire: unknown = JSON.parse(packet);
    expect(wire).toMatchObject({ retryable: false });
    if (!contention) {
      expect(wire).toMatchObject({
        code: ErrorCodes.UNAVAILABLE,
        details: { code: "session_actor_reconciliation" },
        message: expect.stringMatching(/check.*history/i),
      });
    }
    expect(wire).not.toHaveProperty("cause");
  },
);

it.each([
  ["omitted retry", workerError("unavailable"), undefined, undefined],
  ["direct", workerError("unavailable"), true, true],
  ["cleanup", envelope(workerError("unavailable")), true, true],
  [
    "uncertain cleanup",
    envelope(workerError("unavailable"), workerError("outcome-unknown")),
    true,
    false,
  ],
  ["retry refused", workerError("unavailable"), false, false],
] as const)(
  "renders confirmed rollback without changing retry authority: %s",
  (_name, error, requested, retryable) => {
    const result = errorShapeFromError(
      ErrorCodes.UNAVAILABLE,
      error,
      requested === undefined ? { message: "PRIVATE_DISPATCH_FAILURE" } : { retryable: requested },
    );
    expectStorageFailure(result, "unavailable", retryable, [
      /connection|database/i,
      /rolled back/i,
      /nothing.*saved/i,
      /retry|try again/i,
    ]);
  },
);

it("renders PostgreSQL cancellation without granting automatic retry", () => {
  const error = decodePostgresError({
    name: "error",
    code: "57014",
    message: "PRIVATE_QUERY_DETAIL",
  });
  expectStorageFailure(
    errorShapeFromError(ErrorCodes.INVALID_REQUEST, error, { retryable: true }),
    "57014",
    false,
    [/cancel|timeout/i, /check|retry/i],
  );
});

it("reports ended incognito sessions through cleanup wrappers", () => {
  const ended = new IncognitoSessionEndedError();
  const error = new AggregateError([new Error("cleanup"), ended], "operation failed");
  expect(
    errorShapeFromError(ErrorCodes.INVALID_REQUEST, error, {
      message: "generic failure",
      retryable: true,
    }),
  ).toMatchObject({
    code: ErrorCodes.UNAVAILABLE,
    message: ended.message,
    retryable: false,
    details: { code: "INCOGNITO_SESSION_ENDED" },
  });
});

it.each([
  [diskError(), true],
  [Object.assign(new Error("write failed"), { code: "ERR_SQLITE_ERROR", errcode: 13 }), true],
  [new Error("database or disk is full"), true],
  [
    new Error("cleanup failed", {
      cause: Object.assign(new Error("write failed"), { code: "ENOSPC" }),
    }),
    true,
  ],
  [envelope(diskError(), workerError("outcome-unknown")), false],
  [new AggregateError([diskError(), envelope(new Error("PRIVATE_CLOSE"))], "PRIVATE_MULTI"), true],
] as const)("renders disk-full failures without exposing internal text: %s", (error, retryable) => {
  expect(
    errorShapeFromError(ErrorCodes.INVALID_REQUEST, error, { message: "internal handler failure" }),
  ).toMatchObject({
    code: ErrorCodes.UNAVAILABLE,
    retryable,
    details: { code: "SQLITE_FULL" },
    message:
      "OpenClaw couldn't save your conversation because the disk is full. Free up space on the computer running OpenClaw before continuing.",
  });
});

it("serializes provider-authored recovery text instead of the raw provider diagnostic", () => {
  const recovery =
    'Ollama model "qwen3:1.7b" was not found. Run `ollama pull qwen3:1.7b` on the configured Ollama host. Choose another model in the OpenClaw app instead.';
  const failure = new FailoverError('404 {"error":"model \'qwen3:1.7b\' not found"}', {
    reason: "model_not_found",
    provider: "ollama",
    model: "qwen3:1.7b",
    status: 404,
    code: "404",
    rawError: '404 {"error":"model \'qwen3:1.7b\' not found"}',
    userMessage: recovery,
    providerAuthoredUserMessage: true,
  });
  const result = errorShapeFromError(ErrorCodes.UNAVAILABLE, failure);
  expect(result.message).toBe(recovery);
  expect(result.message).not.toContain("404");
});

it("keeps attached diagnostics downstream of the provider-authored recovery text", () => {
  const recovery = "Ollama model is not installed. Run `ollama pull qwen3:1.7b`.";
  const failure = new FailoverError("raw provider diagnostic", {
    reason: "model_not_found",
    provider: "ollama",
    model: "qwen3:1.7b",
    userMessage: recovery,
    providerAuthoredUserMessage: true,
  });
  attachErrorDiagnostic(failure, "stderr: earlier request timed out");
  const shape = errorShapeFromError(ErrorCodes.UNAVAILABLE, failure);
  // The agent RPC boundary now carries recovery text; the diagnostic still attaches later
  // through formatErrorMessageForDisplay so operators keep the underlying detail.
  expect(shape.message).toBe(recovery);
  expect(formatErrorMessageForDisplay(shape)).toContain("earlier request timed out");
});

it("keeps the raw diagnostic for unmarked provider failures", () => {
  const failure = new FailoverError("provider request failed", {
    reason: "model_not_found",
    provider: "ollama",
    model: "qwen3:1.7b",
    userMessage: "should not be used without the provider-authored marker",
  });
  const result = errorShapeFromError(ErrorCodes.UNAVAILABLE, failure);
  expect(result.message).toContain("provider request failed");
  expect(result.message).not.toContain("should not be used");
});

it("keeps the fallback summary instead of a nested leg's pull hint", () => {
  const pullHint = 'Ollama model "qwen3:1.7b" was not found. Run `ollama pull qwen3:1.7b`.';
  let summaryError: unknown;
  try {
    throwFallbackFailureSummary({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          reason: "rate_limit",
          error: "429 Rate limit reached",
        },
        {
          provider: "ollama",
          model: "qwen3:1.7b",
          reason: "model_not_found",
          error: "404 model 'qwen3:1.7b' not found",
        },
      ],
      candidates: [
        {
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          routeOrigin: "requested",
          routeResolution: "resolved",
        },
        {
          provider: "ollama",
          model: "qwen3:1.7b",
          routeOrigin: "configured-fallback",
          routeResolution: "resolved",
        },
      ],
      lastError: new FailoverError("404 model 'qwen3:1.7b' not found", {
        reason: "model_not_found",
        provider: "ollama",
        model: "qwen3:1.7b",
        status: 404,
        userMessage: pullHint,
        providerAuthoredUserMessage: true,
      }),
      label: "models",
      formatAttempt: ({ provider, model, error, reason }) =>
        `${provider}/${model}: ${error} (${reason})`,
    });
  } catch (error) {
    summaryError = error;
  }
  const result = errorShapeFromError(ErrorCodes.UNAVAILABLE, summaryError);
  expect(result.message).toContain("All models failed");
  expect(result.message).toContain("429 Rate limit reached");
  expect(result.message).not.toContain(pullHint);
});
