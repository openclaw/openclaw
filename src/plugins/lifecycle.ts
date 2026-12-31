import type { ConfigReplaceResult } from "../config/mutate.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  formatBundledPluginDevReloadWarning,
  resolveBundledPluginDevReloadMode,
} from "./bundled-plugin-dev-reload.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { getPluginRuntimeEntrySource } from "./plugin-runtime-artifact-binding.js";
import type { PluginRegistry } from "./registry-types.js";
import { getActivePluginRegistryVersion } from "./runtime.js";

export const getPluginRuntimeGeneration = getActivePluginRegistryVersion;

export class PluginInstallPersistedError extends Error {
  constructor(
    readonly pluginId: string,
    cause: unknown,
  ) {
    super(
      `${formatErrorMessage(cause)}
Plugin "${pluginId}" installation is saved. Fix the reported issue, then run \`openclaw plugins reload ${pluginId}\`.`,
      { cause },
    );
    this.name = "PluginInstallPersistedError";
  }
}

export class PluginRuntimeApplicationError extends Error {
  readonly retryAfterDrain: boolean;
  constructor(
    message: string,
    readonly details: {
      operationId: string;
      generation: number;
      pluginIds: string[];
      phase: "prepare" | "drain" | "activate" | "dispose";
      committed: boolean;
      runtimeRestorationFailed?: true;
    },
    options?: ErrorOptions & { retryAfterDrain?: boolean },
  ) {
    super(
      `${message}\nGateway generation ${details.generation}: replacement ${details.committed ? "applied" : "not applied"}.`,
      options,
    );
    this.name = "PluginRuntimeApplicationError";
    this.retryAfterDrain =
      options?.retryAfterDrain === true && !details.committed && !details.runtimeRestorationFailed;
  }
}

export type PluginRuntimeApplication = {
  operationId: string;
  generation: number;
  pluginIds: string[];
  sourceDigests?: Record<string, string>;
  selectedEntries?: Record<string, string>;
  restartRequired?: boolean;
  warnings?: string[];
};

export type PluginLifecycleReason =
  | "install"
  | "enable"
  | "disable"
  | "uninstall"
  | "reload"
  | "metadata";

export function createPluginRuntimeApplication(params: {
  operationId: string;
  generation: number;
  registry: PluginRegistry;
  pluginIds: ReadonlySet<string>;
  reloadPluginIds?: ReadonlySet<string>;
  warnings: readonly string[];
}): PluginRuntimeApplication {
  const sourceDigests = new Map<string, string>();
  const selectedEntries = new Map<string, string>();
  const restartWarnings = new Set<string>();
  const devReloadWarnings = new Set<string>();
  for (const record of params.registry.plugins) {
    if (!params.pluginIds.has(record.id)) {
      continue;
    }
    const instance = getPluginInstance(record);
    const entry = getPluginRuntimeEntrySource(record);
    if (instance && record.status === "loaded" && entry) {
      selectedEntries.set(record.id, entry);
    }
    if (instance?.sourceDigest) {
      sourceDigests.set(record.id, instance.sourceDigest);
    }
    if (
      params.reloadPluginIds?.has(record.id) &&
      record.enabled &&
      record.status === "loaded" &&
      instance &&
      record.origin === "bundled"
    ) {
      if (instance.sourceDigest) {
        devReloadWarnings.add(formatBundledPluginDevReloadWarning(record.id));
        continue;
      }
      restartWarnings.add(
        "Bundled plugin code is owned by the running Gateway. Restart the Gateway to load updated code; rebuild first when using compiled output.",
      );
      const ignored = resolveBundledPluginDevReloadMode().ignoredWarning;
      if (ignored) {
        restartWarnings.add(ignored);
      }
    }
  }
  const warnings = [...restartWarnings, ...devReloadWarnings, ...params.warnings];
  return {
    operationId: params.operationId,
    generation: params.generation,
    pluginIds: [...params.pluginIds].toSorted(),
    sourceDigests: Object.fromEntries(sourceDigests),
    selectedEntries: Object.fromEntries(selectedEntries),
    ...(restartWarnings.size ? { restartRequired: true } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

export type PluginLifecycleRuntimeApply = (params: {
  config: OpenClawConfig;
  write?: Pick<ConfigReplaceResult, "persistedHash" | "persistedSourceConfig">;
  pluginIds: readonly string[];
  reason: PluginLifecycleReason;
  newInstall?: true;
  waitForDrain?: boolean;
  drainSignal?: AbortSignal;
  exactReload?: string;
  expectedSourceDigests?: Readonly<Record<string, string>>;
  reloadGroups?: readonly (readonly string[])[];
  metadata?: PluginMetadataSnapshot;
  assertInvokerOwned?: () => void;
}) => Promise<PluginRuntimeApplication>;

export function capturePluginRuntimeApplications(applyRuntime: PluginLifecycleRuntimeApply) {
  let application: PluginRuntimeApplication | undefined;
  return {
    get application() {
      return application;
    },
    applyRuntime: async (params: Parameters<PluginLifecycleRuntimeApply>[0]) => {
      const next = await applyRuntime(params);
      const warnings = [...new Set([...(application?.warnings ?? []), ...(next.warnings ?? [])])];
      application = warnings.length ? { ...next, warnings } : next;
      return application;
    },
  };
}

export function projectPluginRuntimeFailure(
  error: unknown,
  application?: PluginRuntimeApplication,
) {
  const persisted = error instanceof PluginInstallPersistedError ? error : undefined;
  const cause = persisted ? persisted.cause : error;
  const attempt = cause instanceof PluginRuntimeApplicationError ? cause.details : undefined;
  const previous = application && !attempt?.committed ? application : undefined;
  return {
    message:
      formatErrorMessage(cause) +
      (previous
        ? `\nAn earlier runtime change from this operation was applied in Gateway generation ${previous.generation}.`
        : ""),
    runtime: previous ? { ...previous, committed: true } : attempt,
    ...(cause instanceof PluginRuntimeApplicationError && cause.retryAfterDrain && !previous
      ? { retryActivation: true }
      : {}),
    ...(previous && attempt ? { runtimeAttempt: attempt } : {}),
    ...(persisted
      ? { persistence: { operation: "install" as const, pluginId: persisted.pluginId } }
      : {}),
  };
}
