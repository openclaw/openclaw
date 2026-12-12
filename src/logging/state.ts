import type { OpenClawConfig } from "../config/types.openclaw.js";
import { AsyncContext } from "../shared/async-context.js";

const LOGGING_STATE_KEY = Symbol.for("openclaw.loggingState");
export const APPLIED_LOGGING_CONFIG_UNOWNED = "unowned" as const;
const fileLoggingSuppressed = new AsyncContext<true>(Symbol.for("openclaw.fileLoggingSuppressed"));

export function withoutFileLogging<T>(operation: () => T): T {
  return fileLoggingSuppressed.run(true, operation);
}

export function isFileLoggingSuppressed(): boolean {
  return fileLoggingSuppressed.getStore() === true;
}

function createUnownedAppliedLoggingConfig():
  | OpenClawConfig["logging"]
  | typeof APPLIED_LOGGING_CONFIG_UNOWNED {
  return APPLIED_LOGGING_CONFIG_UNOWNED;
}

function createLoggingState() {
  return {
    appliedConfig: createUnownedAppliedLoggingConfig(),
    cachedLogger: null as unknown,
    cachedSettings: null as unknown,
    cachedConsoleSettings: null as unknown,
    overrideSettings: null as unknown,
    invalidEnvLogLevelValue: null as string | null,
    consolePatched: false,
    forceConsoleToStderr: false,
    earlyConsoleRoutingRestore: null as boolean | null,
    consoleTimestampPrefix: false,
    consoleSubsystemFilter: null as string[] | null,
    streamErrorHandlersInstalled: false,
    rawConsole: null as {
      log: typeof console.log;
      info: typeof console.info;
      warn: typeof console.warn;
      error: typeof console.error;
    } | null,
  };
}

type LoggingState = ReturnType<typeof createLoggingState>;
const globalStore = globalThis as Record<PropertyKey, unknown>;

// Test runners can reload modules without creating a new process. Keep one
// state object so overrides and caches remain coherent across those copies.
export const loggingState =
  (globalStore[LOGGING_STATE_KEY] as LoggingState | undefined) ?? createLoggingState();
globalStore[LOGGING_STATE_KEY] = loggingState;

// RPC workers and JSON commands reserve stdout for results, even before console capture starts.
export function routeLogsToStderr(): void {
  loggingState.forceConsoleToStderr = true;
}
