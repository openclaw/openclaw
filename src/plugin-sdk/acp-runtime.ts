import { testing as managerTesting, getAcpSessionManager } from "../acp/control-plane/manager.js";
import { resolveAcpAgentPolicyError, resolveAcpDispatchPolicyError } from "../acp/policy.js";
import { testing as registryTesting, requireAcpRuntimeBackend } from "../acp/runtime/registry.js";
import {
  readAcpSessionEntryAsync as readAcpSessionEntryFromStore,
  type AcpSessionEntryReadInput,
} from "../acp/runtime/session-meta-read.js";
import type { AcpSessionStoreEntry } from "../acp/runtime/session-meta-store.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export { getAcpSessionManager };
export { ACPX_STALE_HANDLE, AcpRuntimeError, isAcpRuntimeError } from "../acp/runtime/errors.js";
export {
  IncognitoSessionEndedError,
  IncognitoSessionSyncAccessError,
  rethrowIncognitoSessionError,
} from "../state/incognito-session-error.js";
export type { AcpRuntimeErrorCode } from "../acp/runtime/errors.js";
export { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "../acp/runtime/registry.js";
export { createLazyAcpElicitationHandler } from "../auto-reply/reply/acp-elicitation-handler-lazy.js";
/** @deprecated Retained for plugins built against OpenClaw 2026.10.4 and earlier; tracked by `plugin-sdk-private-runtime-shipped-exports`. */
export { getAcpRuntimeBackend } from "../acp/runtime/registry.js";
export type {
  AcpRuntime,
  AcpRuntimeCapabilities,
  AcpRuntimeDoctorReport,
  AcpRuntimeEnsureInput,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeStatus,
  AcpRuntimeTurnInput,
  AcpSessionUpdateTag,
} from "@openclaw/acp-core/runtime/types";
/** @deprecated Shipped in v2026.9.4; use readAcpSessionEntryAsync for runtime reads. */
export { readAcpSessionEntry } from "../acp/runtime/session-meta.js";
export type { AcpSessionStoreEntry } from "../acp/runtime/session-meta.js";
export { prepareAcpSessionEntryRead } from "../acp/runtime/session-meta-read.js";
export type {
  AcpSessionEntryPreparer,
  PreparedAcpSessionEntryRead,
} from "../acp/runtime/session-meta-read.js";
export { tryDispatchAcpReplyHook } from "./acpx.js";

/** Keep internal actor authority outside the released one-argument SDK contract. */
export const readAcpSessionEntryAsync: (
  params: AcpSessionEntryReadInput,
) => Promise<AcpSessionStoreEntry | null> = readAcpSessionEntryFromStore;

export function resolveAcpSessionAvailability(params: {
  config: OpenClawConfig;
  backendId: string;
  agentId: string;
}): { available: true } | { available: false; message: string } {
  const policyError =
    resolveAcpDispatchPolicyError(params.config) ??
    resolveAcpAgentPolicyError(params.config, params.agentId);
  if (policyError) {
    return { available: false, message: policyError.message };
  }
  try {
    requireAcpRuntimeBackend(params.backendId);
    return { available: true };
  } catch (error) {
    return {
      available: false,
      message: error instanceof Error ? error.message : "ACP runtime backend is unavailable.",
    };
  }
}

// Keep test helpers off the hot init path. Eagerly merging them here can
// create a back-edge through the bundled ACP runtime chunk before the imported
// testing bindings finish initialization.
/** Lazy ACP test helper facade combining control-plane and runtime registry helpers. */
export const testing = new Proxy({} as typeof managerTesting & typeof registryTesting, {
  get(_target, prop, receiver) {
    if (Reflect.has(managerTesting, prop)) {
      return Reflect.get(managerTesting, prop, receiver);
    }
    return Reflect.get(registryTesting, prop, receiver);
  },
  has(_target, prop) {
    return Reflect.has(managerTesting, prop) || Reflect.has(registryTesting, prop);
  },
  ownKeys() {
    return Array.from(
      new Set([...Reflect.ownKeys(managerTesting), ...Reflect.ownKeys(registryTesting)]),
    );
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (Reflect.has(managerTesting, prop) || Reflect.has(registryTesting, prop)) {
      return {
        configurable: true,
        enumerable: true,
      };
    }
    return undefined;
  },
});

export { consumeAcpTurnStream } from "../acp/control-plane/manager.turn-stream.js";
