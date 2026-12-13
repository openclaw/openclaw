import { retainCliRegistryHarnesses } from "../../cli/runtime-cleanup-scope.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runPluginCleanup } from "../../plugins/plugin-instance-scope.js";
import { getPluginRegistryInspectionResources } from "../../plugins/registry-inspection-resources.js";
import {
  getPluginRegistryLifetime,
  isPluginRegistryRetired,
} from "../../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import {
  assertDirectPluginRegistrationReplacement,
  getPluginRegistryForContext,
  requireActivePluginRegistry,
  resolveDirectPluginRegistrationOwner,
} from "../../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { AgentHarnessSessionCleanupError } from "./errors.js";
import type { ReplyQueueInputAdapter } from "./host-private-capabilities.js";
import type {
  AgentHarness,
  AgentHarnessImplementation,
  AgentHarnessLegacyImplementation,
  AgentHarnessV3,
  AgentHarnessNativeCompaction,
  AgentHarnessRegistrationOptions,
  AgentHarnessResetParams,
  RegisteredAgentHarness,
} from "./types.js";

const log = createSubsystemLogger("agents/harness");
const CODEX_NATIVE_COMPACTION_OWNER_ID = "codex";
// Diagnostic suppression is process-wide, including replacement plugin registries.
const warnedResetHarnessIds = new Set<string>();

function getAgentHarnesses() {
  const registry = getPluginRegistryForContext();
  // Retained request scopes keep their registry after cleanup; they must not
  // reacquire disposed harnesses or fall through to a different active registry.
  if (!registry || isPluginRegistryRetired(registry)) {
    return [];
  }
  retainCliRegistryHarnesses(
    registry,
    (harness) => withPluginRuntimeRegistryScope(registry, () => disposeAgentHarness(harness)),
    () =>
      getPluginRegistryInspectionResources(registry)?.retain().release ??
      getPluginRegistryLifetime(registry)?.retain(),
  );
  return registry.agentHarnesses;
}

export function registerAgentHarness(
  harness: AgentHarnessLegacyImplementation<AgentHarness>,
  options?: AgentHarnessRegistrationOptions & { ownerPluginId?: string },
): void;
export function registerAgentHarness(
  harness: AgentHarnessV3,
  options?: AgentHarnessRegistrationOptions & { ownerPluginId?: string },
): void;
export function registerAgentHarness(
  harness: AgentHarnessImplementation,
  options?: AgentHarnessRegistrationOptions & { ownerPluginId?: string },
): void;
export function registerAgentHarness(
  harness: AgentHarnessImplementation,
  options?: AgentHarnessRegistrationOptions & { ownerPluginId?: string },
): void {
  const id = harness.id.trim();
  const harnesses = requireActivePluginRegistry().agentHarnesses;
  const pluginId = resolveDirectPluginRegistrationOwner(options?.ownerPluginId) ?? "core";
  if (id === "openclaw") {
    throw new Error('agent harness id "openclaw" is reserved for the built-in runtime');
  }
  if (
    options?.nativeCompaction &&
    (id !== CODEX_NATIVE_COMPACTION_OWNER_ID || pluginId !== CODEX_NATIVE_COMPACTION_OWNER_ID)
  ) {
    throw new Error("native compaction requires the registry-owned Codex harness");
  }
  const entry = {
    pluginId,
    source: "runtime",
    ...(options?.nativeCompaction ? { nativeCompaction: options.nativeCompaction } : {}),
    harness: {
      ...harness,
      id,
      pluginId: harness.pluginId ?? (pluginId === "core" ? undefined : pluginId),
    },
  };
  const existingIndex = harnesses.findIndex((registration) => registration.harness.id === id);
  if (existingIndex === -1) {
    harnesses.push(entry);
  } else {
    assertDirectPluginRegistrationReplacement(
      harnesses[existingIndex]?.pluginId,
      `agent harness ${id}`,
    );
    harnesses.splice(existingIndex, 1, entry);
  }
}

/** Returns the harness plus plugin ownership metadata for registry diagnostics. */
export function getRegisteredAgentHarness(id: string): RegisteredAgentHarness | undefined {
  const registration = getAgentHarnesses().find((entry) => entry.harness.id === id.trim());
  return registration
    ? {
        harness: registration.harness,
        ownerPluginId: registration.pluginId === "core" ? undefined : registration.pluginId,
      }
    : undefined;
}

/** Resolves the registry-owned approval identity for the exact registered harness object. */
export function resolveAgentHarnessOwnerPluginId(harness: AgentHarnessImplementation): string {
  const registration = getRegisteredAgentHarness(harness.id);
  if (registration?.harness !== harness) {
    throw new Error(`Agent harness ${harness.id} changed during owner resolution.`);
  }
  return registration.ownerPluginId ?? "core";
}

/** Bundled sinks migrate with this host; external sinks retain the shipped question projection. */
export function resolveAgentHarnessQueueInputAdapter(
  harness: AgentHarnessImplementation,
): ReplyQueueInputAdapter {
  const registry = getPluginRegistryForContext();
  const registration = getAgentHarnesses().find((entry) => entry.harness.id === harness.id);
  if (registration?.harness !== harness) {
    throw new Error(`Agent harness ${harness.id} changed during input adapter resolution.`);
  }
  // Direct facade registrations have no loader-owned bundle provenance.
  const owner =
    registration.source !== "runtime"
      ? registry?.plugins.find(
          (plugin) =>
            plugin.id === registration.pluginId &&
            plugin.source === registration.source &&
            plugin.rootDir === registration.rootDir,
        )
      : undefined;
  return owner?.origin === "bundled" ? "human-and-question-permission" : "legacy-question-category";
}

/** Resolves the private Codex compaction bridge from exact registry-owned capability state. */
export function resolveCodexAgentHarnessNativeCompaction(
  harness: AgentHarnessImplementation,
): AgentHarnessNativeCompaction | undefined {
  if (harness.id !== CODEX_NATIVE_COMPACTION_OWNER_ID) {
    return undefined;
  }
  const registration = getAgentHarnesses().find(
    (entry) => entry.harness.id === CODEX_NATIVE_COMPACTION_OWNER_ID,
  );
  if (registration?.harness !== harness) {
    throw new Error(`Agent harness ${harness.id} changed during native compaction resolution.`);
  }
  return registration.pluginId === CODEX_NATIVE_COMPACTION_OWNER_ID
    ? registration.nativeCompaction
    : undefined;
}

export function listRegisteredAgentHarnesses(): RegisteredAgentHarness[] {
  return getAgentHarnesses().map((entry) => ({
    harness: entry.harness,
    ownerPluginId: entry.pluginId === "core" ? undefined : entry.pluginId,
  }));
}

/** Clears all harnesses; intended for tests and controlled registry reloads. */
export function clearAgentHarnesses(): void {
  getAgentHarnesses().length = 0;
}

/** Resets each live harness owner once, retaining the caller's registry for direct hosts. */
export async function resetRegisteredAgentHarnessSessions(
  params: AgentHarnessResetParams,
  executionRegistries: readonly PluginRegistry[] = [],
): Promise<void> {
  const current = getPluginRegistryForContext();
  const registries = new Set([...executionRegistries, ...(current ? [current] : [])]);
  const visited = new Set<AgentHarnessImplementation>();
  let cleanupError: AgentHarnessSessionCleanupError | undefined;
  for (const registry of registries) {
    await withPluginRuntimeRegistryScope(registry, async () => {
      await Promise.all(
        listRegisteredAgentHarnesses().map(async (entry) => {
          if (!entry.harness.reset || visited.has(entry.harness)) {
            return;
          }
          visited.add(entry.harness);
          try {
            await entry.harness.reset(params);
          } catch (error) {
            if (error instanceof AgentHarnessSessionCleanupError) {
              cleanupError ??= error;
              return;
            }
            if (!warnedResetHarnessIds.has(entry.harness.id)) {
              warnedResetHarnessIds.add(entry.harness.id);
              log.warn(`${entry.harness.label} session reset hook failed`, {
                harnessId: entry.harness.id,
                error,
              });
            }
          }
        }),
      );
    });
  }
  // Join every started cleanup before releasing the caller's mutation admission.
  if (cleanupError) {
    throw cleanupError;
  }
}

async function disposeAgentHarness(harness: AgentHarnessImplementation): Promise<void> {
  try {
    await runPluginCleanup(harness, () => harness.dispose?.());
  } catch (error) {
    log.warn(`${harness.label} dispose hook failed`, { harnessId: harness.id, error });
  }
}

export async function disposeRegisteredAgentHarnesses(): Promise<void> {
  await Promise.all(
    listRegisteredAgentHarnesses().map(({ harness }) => disposeAgentHarness(harness)),
  );
}
