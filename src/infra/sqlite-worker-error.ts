import { isDeepStrictEqual } from "node:util";
import { isNativeError, isProxy } from "node:util/types";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const retainedWorkerErrorCode = Symbol.for("openclaw.sqliteWorkerErrorCode");

export const SqliteWorkerAdmissionTimeoutError = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteWorkerAdmissionTimeoutError"),
  () =>
    class AdmissionTimeoutError extends Error {
      readonly code = "admission-timeout";

      constructor() {
        super("SQLite host admission timed out; retry after transaction rollback");
        this.name = "SqliteWorkerAdmissionTimeoutError";
      }
    },
);

class SessionPeerCapacityRefusal extends Error {
  static readonly #stopped = new WeakMap<SessionPeerCapacityRefusal, Promise<void> | undefined>();

  static beforeOpenDispatch(message: string, options?: ErrorOptions): SessionPeerCapacityRefusal {
    const refusal = new SessionPeerCapacityRefusal(message, options);
    SessionPeerCapacityRefusal.#stopped.set(refusal, undefined);
    return refusal;
  }

  static afterJoinedUnpostedOpen(cause: Error, stopped: Promise<void>): SessionPeerCapacityRefusal {
    const refusal = new SessionPeerCapacityRefusal(
      "Optional writer open was declined and retired without posting",
      { cause },
    );
    SessionPeerCapacityRefusal.#stopped.set(refusal, stopped);
    return refusal;
  }

  static matchesStopped(
    refusal: SessionPeerCapacityRefusal,
    stopped: Promise<void> | undefined,
  ): boolean {
    return (
      SessionPeerCapacityRefusal.#stopped.has(refusal) &&
      SessionPeerCapacityRefusal.#stopped.get(refusal) === stopped
    );
  }
}

export type OptionalSessionPeerCapacityError = SessionPeerCapacityRefusal;
export const OptionalSessionPeerCapacityError = resolveGlobalSingleton(
  Symbol.for("openclaw.optionalSessionPeerCapacityError"),
  () => SessionPeerCapacityRefusal,
);

export class SqliteWorkerError extends Error {
  constructor(
    message: string,
    readonly code: "closed" | "overloaded" | "unavailable" | "outcome-unknown",
  ) {
    super(message);
    this.name = "SqliteWorkerError";
    Object.defineProperty(this, retainedWorkerErrorCode, { value: code });
  }
}

export function wrapSqliteWorkerError(
  message: string,
  code: SqliteWorkerError["code"] | undefined,
  ...causes: unknown[]
): Error {
  const retained = causes
    .filter((cause) => cause !== undefined)
    .map((cause) => toErrorObject(cause, message))
    .filter(
      (cause, index, all) => all.findIndex((other) => isDeepStrictEqual(other, cause)) === index,
    );
  return Object.assign(
    code === undefined ? new Error(message) : new SqliteWorkerError(message, code),
    {
      cause: retained.length > 1 ? new AggregateError(retained, message) : retained[0],
    },
  );
}

export function retainSqliteWorkerErrorCode(error: Error, source: unknown): Error {
  let code: unknown;
  try {
    code = Object.getOwnPropertyDescriptor(source, retainedWorkerErrorCode)?.value;
  } catch {
    return error;
  }
  if (
    code === "closed" ||
    code === "overloaded" ||
    code === "unavailable" ||
    code === "outcome-unknown"
  ) {
    Object.defineProperty(error, retainedWorkerErrorCode, { value: code });
    Object.assign(error, { code });
  }
  return error;
}

export function hasSqliteWorkerErrorCode(error: unknown, code: SqliteWorkerError["code"]): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  try {
    return Object.getOwnPropertyDescriptor(error, retainedWorkerErrorCode)?.value === code;
  } catch {
    return false;
  }
}

export function isSqliteWorkerError(
  error: unknown,
  code: SqliteWorkerError["code"],
): error is SqliteWorkerError {
  return !(error instanceof AggregateError) && hasSqliteWorkerErrorCode(error, code);
}

export function hasSqliteWorkerOutcomeUnknown(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (seen.has(current) || isProxy(current) || !isNativeError(current)) {
      continue;
    }
    seen.add(current);
    if (
      Object.getOwnPropertyDescriptor(current, retainedWorkerErrorCode)?.value === "outcome-unknown"
    ) {
      return true;
    }
    const cause = Object.getOwnPropertyDescriptor(current, "cause");
    if (cause && "value" in cause) {
      pending.push(cause.value);
    }
    let prototype = Object.getPrototypeOf(current);
    let aggregate = false;
    while (prototype && !isProxy(prototype)) {
      const constructor: unknown = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
      if (
        prototype === AggregateError.prototype ||
        (typeof constructor === "function" &&
          !isProxy(constructor) &&
          Object.getOwnPropertyDescriptor(constructor, "name")?.value === "AggregateError" &&
          Object.getOwnPropertyDescriptor(constructor, "prototype")?.value === prototype &&
          Object.getOwnPropertyDescriptor(prototype, "name")?.value === "AggregateError")
      ) {
        aggregate = true;
        break;
      }
      prototype = Object.getPrototypeOf(prototype);
    }
    if (!aggregate) {
      continue;
    }
    const errors: unknown = Object.getOwnPropertyDescriptor(current, "errors")?.value;
    if (isProxy(errors) || !Array.isArray(errors)) {
      continue;
    }
    for (const key of Object.keys(errors)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) {
        continue;
      }
      const item = Object.getOwnPropertyDescriptor(errors, key);
      if (item && "value" in item) {
        pending.push(item.value);
      }
    }
  }
  return false;
}
