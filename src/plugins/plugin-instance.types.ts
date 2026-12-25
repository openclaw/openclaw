import type { Static } from "typebox";
import type { PluginRuntimeRetentionSchema } from "../../packages/gateway-protocol/src/schema/plugin-retention.js";

export type PluginInstanceDisposalCleanup = {
  failures: unknown[];
  hostFailure?: { error: unknown };
  moduleCleanups: Array<() => void | Promise<void>>;
};

export type PluginRetentionSnapshot = Static<typeof PluginRuntimeRetentionSchema>;
export type PluginRetainedReference = Omit<PluginRetentionSnapshot["references"][number], "ageMs">;
export type PluginRetentionOwner = Readonly<Exclude<PluginRetainedReference["owner"], "unknown">>;
export type PluginRetentionReason = PluginRetainedReference["reason"];
export type PluginWorkRelease = (() => void) & {
  setCleanupState?: (state: PluginRetainedReference["cleanupState"]) => void;
};

export type PluginInstanceLifecycle = {
  readonly signal: AbortSignal;
  onDispose: (dispose: () => void | Promise<void>) => () => void;
  runInBackgroundContext: <T>(run: () => T) => T;
};

export type PluginInstanceExecution = {
  run<T>(run: () => T): T;
  runCleanup<T>(run: () => T): T;
};

export type PluginInstanceAdmission = {
  readonly lifecycle: PluginInstanceLifecycle;
  run<T>(run: () => T): T;
};

export type PluginInstanceDisposalResult = {
  errors: readonly unknown[];
};

export type PluginInstanceConsumer = {
  wrap<T>(value: T): T;
  run<T>(run: () => T): T;
  close(cleanup: () => void | Promise<void>): Promise<void>;
  release(): void;
};

export type PluginInstanceCallLease = {
  token: object;
  release: () => void | Promise<unknown>;
};

export interface PluginInstanceResource {
  readonly pluginId: string;
  quiesce(): boolean;
  dispose(
    beforeCleanup?: () => void | Promise<void>,
    options?: { waitForSettlement?: boolean },
  ): Promise<PluginInstanceDisposalResult>;
}

export type PluginModuleLoaderRecovery = {
  bind(instance: PluginModuleLoaderOwner): void;
  bindSteps?(instance: PluginModuleLoaderOwner): Generator<undefined, void, void>;
  dispose(): Promise<void>;
};

export interface PluginModuleLoaderOwner extends PluginInstanceResource, PluginInstanceAdmission {
  setupPreparationFailure?: Error;
  controlPlaneInitialized: boolean;
  sourceDigest?: string;
  onModuleDispose(cleanup: () => void | Promise<void>): void;
  bindModuleLoader(
    load: (source: string) => unknown,
    hasSource?: (source: string) => boolean,
    resolveSource?: (source: string) => string | undefined,
  ): void;
  resolveModuleSource?: (source: string) => string | undefined;
  loadModule(source: string): unknown;
  hasModuleSource(source: string): boolean | undefined;
  bindModuleLoaderRecovery(
    capture: () => PluginModuleLoaderRecovery | Promise<PluginModuleLoaderRecovery>,
  ): void;
  captureModuleLoaderRecovery(): Promise<PluginModuleLoaderRecovery>;
}

export interface PluginInvocationInstance extends PluginModuleLoaderOwner {
  readonly hasActiveCall: boolean;
  holdsPendingReplacement(token: object): boolean;
  readonly slots: Map<string | symbol, { runtime: unknown }>;
  wrap<T>(value: T): T;
}
