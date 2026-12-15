import {
  PluginInstanceUnavailableError,
  PluginInventoryRetiredError,
} from "../plugins/plugin-instance-error.js";

export class PreparedModelRuntimeOwnerNotPublishedError extends Error {
  readonly admissionBlocked: boolean;

  constructor(message?: string, options?: ErrorOptions & { admissionBlocked?: boolean }) {
    super(message, options);
    this.admissionBlocked = options?.admissionBlocked === true;
  }
}

export class PreparedModelRuntimeRecoveryError extends PreparedModelRuntimeOwnerNotPublishedError {
  constructor(
    agentId: string,
    readonly reason: "attempt-failed" | "backoff",
    readonly nextEligibleAt: number,
    options?: ErrorOptions,
  ) {
    super(
      `prepared reply dispatch runtime owner was not published for ${agentId}; ${reason === "backoff" ? "recovery is waiting for retry" : "recovery failed"}. Check Gateway logs for the underlying publication error.`,
      options,
    );
  }
}

const PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE =
  "PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED";

export class PreparedModelRuntimePublicationSupersededError extends PreparedModelRuntimeOwnerNotPublishedError {
  readonly code = PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE;
}

export class PreparedModelRuntimeSupersededBeforeRequestError extends PreparedModelRuntimePublicationSupersededError {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), {
      cause,
      admissionBlocked:
        cause instanceof PreparedModelRuntimeOwnerNotPublishedError && cause.admissionBlocked,
    });
  }
}

// An attempt that fails before its request because its runtime or plugin inventory was replaced
// can continue on the current generation. A plugin reload retires the cache a running turn was
// admitted under, so the turn's next attempt hits PluginInventoryRetiredError while preparing tools.
export function preparedModelRuntimeSupersededBeforeRequest(
  error: unknown,
): PreparedModelRuntimeSupersededBeforeRequestError | undefined {
  return isPreparedModelRuntimePublicationSupersededError(error) ||
    error instanceof PluginInventoryRetiredError
    ? new PreparedModelRuntimeSupersededBeforeRequestError(error)
    : undefined;
}

const PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_MESSAGE_RE =
  /\bprepared model runtime (?:publication|plugin generation|auth publication owner) was superseded\b/i;

export function isPreparedModelRuntimePublicationSupersededError(
  error: unknown,
  seen: WeakSet<object> = new WeakSet(),
): boolean {
  if (error instanceof PreparedModelRuntimePublicationSupersededError) {
    return true;
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  if (seen.has(error)) {
    return false;
  }
  seen.add(error);
  const read = (key: string): unknown => Reflect.get(error, key);
  if (read("code") === PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE) {
    return true;
  }
  if (
    isPreparedModelRuntimePublicationSupersededError(read("cause"), seen) ||
    isPreparedModelRuntimePublicationSupersededError(read("error"), seen) ||
    isPreparedModelRuntimePublicationSupersededError(read("reason"), seen)
  ) {
    return true;
  }
  const errors = read("errors");
  if (Array.isArray(errors)) {
    return errors.some((entry) => isPreparedModelRuntimePublicationSupersededError(entry, seen));
  }
  return false;
}

export function isPreparedModelRuntimePublicationSupersededAssistantError(
  assistant:
    | {
        stopReason?: string;
        errorCode?: string;
        errorMessage?: string;
      }
    | null
    | undefined,
): boolean {
  if (assistant?.stopReason !== "error") {
    return false;
  }
  if (assistant.errorCode === PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_CODE) {
    return true;
  }
  return Boolean(
    assistant.errorMessage &&
    PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED_MESSAGE_RE.test(assistant.errorMessage),
  );
}

export class PreparedModelRuntimePluginGenerationRetiredError extends Error {}

export function isPreparedModelRuntimePluginLifecycleFailure(error: unknown): boolean {
  return (
    error instanceof PluginInstanceUnavailableError ||
    error instanceof PreparedModelRuntimePluginGenerationRetiredError ||
    error instanceof PreparedModelRuntimePublicationSupersededError
  );
}
