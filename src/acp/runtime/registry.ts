import type { AcpRuntime } from "@openclaw/acp-core/runtime/types";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { AcpRuntimeError } from "./errors.js";

/** Registered ACP backend with optional health probe used for auto-selection. */
export type AcpRuntimeBackend = {
  id: string;
  runtime: AcpRuntime;
  healthy?: () => boolean;
};

type RegisteredAcpRuntimeBackend = AcpRuntimeBackend & {
  ownerPluginId?: string;
};

type AcpRuntimeRegistryGlobalState = {
  backendsById: Map<string, RegisteredAcpRuntimeBackend>;
};

const ACP_RUNTIME_REGISTRY_STATE_KEY = Symbol.for("openclaw.acpRuntimeRegistryState");

function resolveAcpRuntimeRegistryGlobalState(): AcpRuntimeRegistryGlobalState {
  const processStore = process as NodeJS.Process & Record<PropertyKey, unknown>;
  const existing = processStore[ACP_RUNTIME_REGISTRY_STATE_KEY];
  if (existing) {
    (globalThis as Record<PropertyKey, unknown>)[ACP_RUNTIME_REGISTRY_STATE_KEY] = existing;
  }
  const created = resolveGlobalSingleton<AcpRuntimeRegistryGlobalState>(
    ACP_RUNTIME_REGISTRY_STATE_KEY,
    () => ({
      backendsById: new Map<string, RegisteredAcpRuntimeBackend>(),
    }),
    (state) => state.backendsById.clear(),
    "plugin-registry",
  );
  // ACP runtime backends are registered from bundled plugin code and read from
  // core/test code. In Vitest and Jiti, those can run in different globalThis
  // contexts while still sharing one Node process.
  processStore[ACP_RUNTIME_REGISTRY_STATE_KEY] = created;
  return created;
}

const ACP_BACKENDS_BY_ID = resolveAcpRuntimeRegistryGlobalState().backendsById;

export function isAcpRuntimeBackendHealthy(backend: AcpRuntimeBackend): boolean {
  if (!backend.healthy) {
    return true;
  }
  try {
    return backend.healthy();
  } catch {
    return false;
  }
}

export function registerAcpRuntimeBackend(backend: AcpRuntimeBackend): void {
  const id = normalizeOptionalLowercaseString(backend.id) || "";
  if (!id) {
    throw new Error("ACP runtime backend id is required");
  }
  if (!backend.runtime) {
    throw new Error(`ACP runtime backend "${id}" is missing runtime implementation`);
  }
  const previous = ACP_BACKENDS_BY_ID.get(id);
  const ownerPluginId =
    getPluginRuntimeGatewayRequestScope()?.pluginId?.trim() ||
    (previous?.runtime === backend.runtime ? previous.ownerPluginId : undefined);
  ACP_BACKENDS_BY_ID.set(id, {
    ...backend,
    id,
    ownerPluginId,
  });
}

export function unregisterAcpRuntimeBackend(id: string): void {
  const normalized = normalizeOptionalLowercaseString(id) || "";
  if (!normalized) {
    return;
  }
  ACP_BACKENDS_BY_ID.delete(normalized);
}

/** Resolves a backend by id, or the first healthy backend when no id is supplied. */
export function getAcpRuntimeBackend(id?: string): AcpRuntimeBackend | null {
  const normalized = normalizeOptionalLowercaseString(id) || "";
  if (normalized) {
    return ACP_BACKENDS_BY_ID.get(normalized) ?? null;
  }
  if (ACP_BACKENDS_BY_ID.size === 0) {
    return null;
  }
  for (const backend of ACP_BACKENDS_BY_ID.values()) {
    if (isAcpRuntimeBackendHealthy(backend)) {
      return backend;
    }
  }
  return ACP_BACKENDS_BY_ID.values().next().value ?? null;
}

/** Plugin that registered this exact backend runtime, when registration ran in plugin scope. */
export function resolveAcpRuntimeBackendOwner(backend: AcpRuntimeBackend): string | undefined {
  const registered = ACP_BACKENDS_BY_ID.get(backend.id);
  return registered?.runtime === backend.runtime ? registered.ownerPluginId : undefined;
}

/** Resolves a healthy backend or throws a typed ACP runtime error. */
export function requireAcpRuntimeBackend(id?: string): AcpRuntimeBackend {
  const normalized = normalizeOptionalLowercaseString(id) || "";
  const backend = getAcpRuntimeBackend(normalized || undefined);
  if (!backend) {
    throw new AcpRuntimeError(
      "ACP_BACKEND_MISSING",
      "ACP runtime backend is not configured. Install and enable the acpx runtime plugin.",
    );
  }
  if (!isAcpRuntimeBackendHealthy(backend)) {
    throw new AcpRuntimeError(
      "ACP_BACKEND_UNAVAILABLE",
      "ACP runtime backend is currently unavailable. Try again in a moment.",
    );
  }
  if (normalized && backend.id !== normalized) {
    throw new AcpRuntimeError(
      "ACP_BACKEND_MISSING",
      `ACP runtime backend "${normalized}" is not registered.`,
    );
  }
  return backend;
}

export const testing = {
  resetAcpRuntimeBackendsForTests() {
    ACP_BACKENDS_BY_ID.clear();
  },
  getAcpRuntimeRegistryGlobalStateForTests() {
    return resolveAcpRuntimeRegistryGlobalState();
  },
};
