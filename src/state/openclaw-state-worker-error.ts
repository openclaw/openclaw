import {
  isSqliteLockError,
  isSqliteNativeOpenFailure,
  markSqliteNativeOpenFailure,
} from "../infra/sqlite-error-diagnostics.js";
import {
  hasSqliteWorkerErrorCode,
  retainSqliteWorkerErrorCode,
  SqliteWorkerError,
} from "../infra/sqlite-worker-error.js";
import {
  StartupMaintenanceRequiredError,
  type StartupMaintenanceStore,
} from "../infra/startup-maintenance-required.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  DATABASE_QUARANTINE_READ_CLEANUP_ERROR_NAME,
  OpenClawQuarantineReadCleanupError,
} from "./openclaw-quarantine-error.js";
import {
  markOpenClawStateDatabaseFailure,
  readOpenClawStateDatabaseFailurePath,
} from "./openclaw-state-db-failure.js";
import {
  createError,
  identifyError,
  type ErrorIdentity,
} from "./openclaw-state-worker-error-identity.js";

type ErrorValue =
  | { ref: number }
  | { value: string | number | boolean | null }
  | { undefined: true };

type ErrorNode = ErrorIdentity & {
  name: string;
  message: string;
  code?: string | number;
  errcode?: number;
  errno?: number;
  nativeOpen?: true;
  stateDatabasePath?: string;
  maintenanceStores?: readonly StartupMaintenanceStore[];
  cause?: ErrorValue;
  errors?: ErrorValue[];
};

/** A closed error graph; references preserve shared causes and cyclic aggregates. */
export type OpenClawStateWorkerErrorPayload = {
  version: 1;
  root: number;
  nodes: ErrorNode[];
};

type ErrorGraphOptions = { includeOrdinary?: boolean };

function readMaintenanceStores(value: unknown): StartupMaintenanceStore[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const stores: StartupMaintenanceStore[] = [];
  for (const entry of value) {
    const store: unknown = entry;
    if (
      !store ||
      typeof store !== "object" ||
      !("kind" in store) ||
      (store.kind !== "agent" && store.kind !== "state") ||
      !("foundVersion" in store) ||
      typeof store.foundVersion !== "number" ||
      !Number.isInteger(store.foundVersion) ||
      store.foundVersion < 0 ||
      !("supportedVersion" in store) ||
      typeof store.supportedVersion !== "number" ||
      !Number.isInteger(store.supportedVersion) ||
      store.supportedVersion < 0
    ) {
      return undefined;
    }
    stores.push({
      kind: store.kind,
      foundVersion: store.foundVersion,
      supportedVersion: store.supportedVersion,
    });
  }
  return stores;
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isNativeErrorCode(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0x7fff_ffff;
}

function isWorkerOutcomeCode(value: unknown): value is "outcome-unknown" | "unavailable" {
  return value === "outcome-unknown" || value === "unavailable";
}

export function encodeOpenClawStateWorkerError(
  error: unknown,
  options: ErrorGraphOptions = {},
): OpenClawStateWorkerErrorPayload | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const nodes: ErrorNode[] = [];
  const errors: Error[] = [];
  const references = new Map<Error, number>();
  let canonical = false;
  const encodeValue = (value: unknown): ErrorValue => {
    if (!(value instanceof Error)) {
      // Arbitrary thrown objects may contain credentials or unrelated runtime state.
      return isScalar(value) ? { value } : { undefined: true };
    }
    const known = references.get(value);
    if (known !== undefined) {
      return { ref: known };
    }
    const ref = errors.length;
    references.set(value, ref);
    errors.push(value);
    return { ref };
  };
  try {
    encodeValue(error);
    for (const current of errors) {
      const { name, message } = current;
      if (typeof name !== "string" || typeof message !== "string") {
        return undefined;
      }
      const identity = identifyError(current);
      const maintenanceStores =
        current instanceof StartupMaintenanceRequiredError
          ? readMaintenanceStores(current.stores)
          : undefined;
      if (current instanceof StartupMaintenanceRequiredError && !maintenanceStores) {
        return undefined;
      }
      // Only the typed identity's known nested fields may carry objects. Keep
      // hostile diagnostic values and JSON hooks out of the transport at its source.
      if (
        Object.entries(identity).some(([key, value]) => {
          const fields =
            key === "owner" ||
            key === "blockedByRun" ||
            key === "refusal" ||
            (key === "leaseLoss" && value !== undefined)
              ? Object.values(value)
              : key === "missingTables" && Array.isArray(value)
                ? value
                : [value];
          return fields.some((field) => field !== undefined && !isScalar(field));
        })
      ) {
        return undefined;
      }
      const nativeOpen = isSqliteNativeOpenFailure(current);
      const workerOutcome =
        hasSqliteWorkerErrorCode(current, "outcome-unknown") ||
        hasSqliteWorkerErrorCode(current, "unavailable");
      const stateDatabasePath = readOpenClawStateDatabaseFailurePath(current);
      const errcode = "errcode" in current ? current.errcode : undefined;
      canonical ||=
        workerOutcome ||
        stateDatabasePath !== undefined ||
        nativeOpen ||
        isNativeErrorCode(errcode) ||
        isSqliteLockError(current) ||
        current instanceof OpenClawQuarantineReadCleanupError ||
        (identity.type !== "error" && identity.type !== "aggregate");
      const code = "code" in current ? current.code : undefined;
      const errno = "errno" in current ? current.errno : undefined;
      nodes.push({
        ...identity,
        // The reserved pair may only originate from the canonical worker error.
        name: workerOutcome
          ? "SqliteWorkerError"
          : name === "SqliteWorkerError" && isWorkerOutcomeCode(code)
            ? "Error"
            : name,
        message,
        ...(maintenanceStores ? { maintenanceStores } : {}),
        ...(typeof code === "string" || (typeof code === "number" && Number.isFinite(code))
          ? { code }
          : {}),
        ...(isNativeErrorCode(errcode) ? { errcode } : {}),
        ...(typeof errno === "number" && Number.isInteger(errno) ? { errno } : {}),
        ...(nativeOpen ? { nativeOpen: true } : {}),
        ...(stateDatabasePath === undefined ? {} : { stateDatabasePath }),
        ...("cause" in current &&
        !(identity.type === "session-transcript-writer-claim-rebound" && identity.refusal)
          ? { cause: encodeValue(current.cause) }
          : {}),
        ...(current instanceof AggregateError ? { errors: current.errors.map(encodeValue) } : {}),
      });
    }
    return canonical || options.includeOrdinary === true
      ? { version: 1, root: 0, nodes }
      : undefined;
  } catch {
    return undefined;
  }
}

function decodeErrorGraph(
  value: OpenClawStateWorkerErrorPayload,
  options: ErrorGraphOptions,
): { errors: Error[]; root: number } | undefined {
  try {
    if (value.version !== 1) {
      return undefined;
    }
    const nodes = value.nodes;
    if (
      options.includeOrdinary !== true &&
      !nodes.some(
        (node) =>
          node.stateDatabasePath !== undefined ||
          node.nativeOpen === true ||
          (node.name === "SqliteWorkerError" && isWorkerOutcomeCode(node.code)) ||
          isNativeErrorCode(node.errcode) ||
          isSqliteLockError(node) ||
          (node.type === "aggregate" &&
            node.name === DATABASE_QUARANTINE_READ_CLEANUP_ERROR_NAME) ||
          (node.type !== "error" && node.type !== "aggregate"),
      )
    ) {
      return undefined;
    }
    const errors = nodes.map((node) => {
      if (node.name === "SqliteWorkerError" && isWorkerOutcomeCode(node.code)) {
        const canonical = new SqliteWorkerError(node.message, node.code);
        return node.type === "error"
          ? canonical
          : retainSqliteWorkerErrorCode(createError(node), canonical);
      }
      return createError(node);
    });
    const decodeValue = (entry: ErrorValue): unknown =>
      "ref" in entry ? errors[entry.ref] : "value" in entry ? entry.value : undefined;
    for (const [index, node] of nodes.entries()) {
      const error = errors[index]!;
      if (node.maintenanceStores !== undefined) {
        const stores = readMaintenanceStores(node.maintenanceStores);
        if (!(error instanceof StartupMaintenanceRequiredError) || !stores) {
          return undefined;
        }
        Object.defineProperty(error, "stores", { value: stores, configurable: true });
      }
      error.name = node.name;
      error.message = node.message;
      if (node.nativeOpen) {
        markSqliteNativeOpenFailure(error);
      }
      if (node.stateDatabasePath !== undefined) {
        markOpenClawStateDatabaseFailure(error, node.stateDatabasePath);
      }
      for (const [key, propertyValue] of Object.entries({
        ...(node.code !== undefined ? { code: node.code } : {}),
        ...(node.errcode !== undefined ? { errcode: node.errcode } : {}),
        ...(node.errno !== undefined ? { errno: node.errno } : {}),
        ...(node.cause ? { cause: decodeValue(node.cause) } : {}),
      })) {
        Object.defineProperty(error, key, {
          value: propertyValue,
          configurable: true,
          writable: true,
        });
      }
      if (error instanceof AggregateError) {
        error.errors = (node.errors ?? []).map(decodeValue);
      }
    }
    return { errors, root: value.root };
  } catch {
    return undefined;
  }
}

const retainedPayloads = resolveGlobalSingleton(
  Symbol.for("openclaw.sharedStateWorkerErrorPayloads"),
  () => new WeakMap<Error, OpenClawStateWorkerErrorPayload>(),
);

/** Keep the closed wire graph until the receiving caller hydrates it. */
export function retainOpenClawStateWorkerErrorPayload(
  error: Error,
  payload: OpenClawStateWorkerErrorPayload | undefined,
): void {
  if (payload) {
    retainedPayloads.set(error, payload);
  }
}

/** Hydrate each caller independently; never rewrite a cached opening rejection. */
export function hydrateOpenClawStateWorkerError(value: Error, options?: ErrorGraphOptions): Error;
export function hydrateOpenClawStateWorkerError(
  value: unknown,
  options?: ErrorGraphOptions,
): unknown;
export function hydrateOpenClawStateWorkerError(
  value: unknown,
  options: ErrorGraphOptions = {},
): unknown {
  if (!(value instanceof Error)) {
    return value;
  }
  const replacements = new Map<Error, Error>();
  const pending = [{ error: value, finish: false }];
  const replace = (child: unknown): unknown =>
    child instanceof Error ? (replacements.get(child) ?? child) : child;
  while (pending.length > 0) {
    const entry = pending.pop()!;
    const { error } = entry;
    if (!entry.finish) {
      if (replacements.has(error)) {
        continue;
      }
      // A circular local cause stays on its original object; wire graphs keep their aliases.
      replacements.set(error, error);
      const payload = retainedPayloads.get(error);
      const graph = payload === undefined ? undefined : decodeErrorGraph(payload, options);
      if (graph) {
        replacements.set(error, graph.errors[graph.root]!);
        continue;
      }
      pending.push({ error, finish: true });
      if (error.cause instanceof Error) {
        pending.push({ error: error.cause, finish: false });
      }
      if (error instanceof AggregateError) {
        for (const child of error.errors) {
          if (child instanceof Error) {
            pending.push({ error: child, finish: false });
          }
        }
      }
      continue;
    }
    const cause = replace(error.cause);
    const originalErrors = error instanceof AggregateError ? error.errors : undefined;
    const errors = originalErrors?.map(replace);
    if (
      cause === error.cause &&
      (!errors || errors.every((child, index) => child === originalErrors?.[index]))
    ) {
      continue;
    }
    const replacement =
      error instanceof AggregateError
        ? new AggregateError([], error.message)
        : new Error(error.message);
    Object.setPrototypeOf(replacement, Object.getPrototypeOf(error));
    const descriptors = Object.getOwnPropertyDescriptors(error);
    if ("cause" in error) {
      descriptors.cause = {
        configurable: true,
        writable: true,
        ...descriptors.cause,
        value: cause,
      };
    }
    if (errors) {
      descriptors.errors = {
        configurable: true,
        writable: true,
        ...descriptors.errors,
        value: errors,
      };
    }
    Object.defineProperties(replacement, descriptors);
    replacements.set(error, replacement);
  }
  return replacements.get(value)!;
}
