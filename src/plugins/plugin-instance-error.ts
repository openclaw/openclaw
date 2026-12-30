import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const sourceAcquisitionFailures = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginSourceAcquisitionFailures"),
  () => new WeakSet<object>(),
);
const sourcePreparationOperations = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginSourcePreparationOperations"),
  () => new WeakSet<object>(),
);

const toolsRefusedBeforeEntry = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginToolsRefusedBeforeEntry"),
  () => new WeakMap<object, string>(),
);

/** Records that the named tool was refused before any of its plugin code ran; a retry is safe. */
export function markPluginToolRefusedBeforeEntry<T extends Error>(error: T, toolName: string): T {
  toolsRefusedBeforeEntry.set(error, toolName);
  return error;
}

/** The tool whose call was refused before entry; a nested tool's refusal names that tool. */
export function readPluginToolRefusedBeforeEntry(error: unknown): string | undefined {
  return error instanceof Error ? toolsRefusedBeforeEntry.get(error) : undefined;
}

export function markPluginSourcePreparationOperation<T extends object>(operation: T): T {
  sourcePreparationOperations.add(operation);
  return operation;
}

export function isPluginSourcePreparationOperation(operation: object): boolean {
  return sourcePreparationOperations.has(operation);
}

export function markPluginSourceAcquisitionError<T>(error: T): T {
  if (error instanceof Error) {
    sourceAcquisitionFailures.add(error);
  }
  return error;
}

export function clearPluginSourceAcquisitionError<T>(error: T): T {
  if (error instanceof Error) {
    sourceAcquisitionFailures.delete(error);
  }
  return error;
}

export function isPluginSourceAcquisitionError(error: unknown): error is Error {
  return error instanceof Error && sourceAcquisitionFailures.has(error);
}

export function createPluginSourceValidationError(message: string, originalSource = true): Error {
  const error = new Error(message);
  return originalSource ? markPluginSourceAcquisitionError(error) : error;
}

export function acquirePluginSource<T>(run: () => T, originalSource = true): T {
  try {
    return run();
  } catch (error) {
    throw originalSource
      ? markPluginSourceAcquisitionError(error)
      : clearPluginSourceAcquisitionError(error);
  }
}

export class PluginDependencyLinkError extends Error {
  override name = "PluginDependencyLinkError";
}

export function createPluginDependencyLinkError(name: string, rootDir: string, cause: unknown) {
  const error = new PluginDependencyLinkError(
    `Cannot prepare dependency ${name} for plugin ${rootDir}; check filesystem permissions and retry.`,
    { cause },
  );
  return isPluginSourceAcquisitionError(cause) ? markPluginSourceAcquisitionError(error) : error;
}

export class PluginInstanceUnavailableError extends Error {
  constructor(
    pluginId: string,
    readonly replacement?: Promise<void>,
  ) {
    super(`Plugin ${pluginId} was reloaded or disabled; use its current tools.`);
    this.name = "PluginInstanceUnavailableError";
  }
}

export const PluginInventoryRetiredError = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginInventoryRetiredError"),
  () =>
    class InventoryRetiredError extends Error {
      constructor() {
        super("Plugin inventory has retired; begin a new plugin operation.");
        this.name = "PluginInventoryRetiredError";
      }
    },
);

export const PluginSourceRecoveryUnavailableError = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginSourceRecoveryUnavailableError"),
  () =>
    class SourceRecoveryUnavailableError extends Error {
      constructor(cause: unknown) {
        super("Captured plugin source is missing; its previous code cannot be recovered.", {
          cause,
        });
        this.name = "PluginSourceRecoveryUnavailableError";
      }
    },
);

export const PluginInstanceDrainTimeoutError = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginInstanceDrainTimeoutError"),
  () =>
    class DrainTimeoutError extends Error {
      constructor(
        message: string,
        readonly settled: Promise<void>,
        options: ErrorOptions,
        readonly forcedRetirement?: {
          activeCallCount: number;
          retainedConsumerCount: number;
        },
      ) {
        super(message, options);
        this.name = "PluginInstanceDrainTimeoutError";
      }
    },
);

export type PluginInstanceDrainTimeoutError = InstanceType<typeof PluginInstanceDrainTimeoutError>;
