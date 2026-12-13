/** Tests ACP runtime backend registration, health selection, and required lookup errors. */
import type { AcpRuntime } from "@openclaw/acp-core/runtime/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withPluginRuntimePluginScope } from "../../plugins/runtime/gateway-request-scope.js";
import { AcpRuntimeError } from "./errors.js";
import {
  testing,
  getAcpRuntimeBackend,
  registerAcpRuntimeBackend,
  requireAcpRuntimeBackend,
  resolveAcpRuntimeBackendOwner,
  unregisterAcpRuntimeBackend,
} from "./registry.js";

function createRuntimeStub(): AcpRuntime {
  return {
    async ensureSession(input) {
      return {
        sessionKey: input.sessionKey,
        backend: "stub",
        runtimeSessionName: `${input.sessionKey}:runtime`,
      };
    },
    async *runTurn() {
      // no-op stream
    },
    async cancel() {},
    async close() {},
  };
}

describe("acp runtime registry", () => {
  beforeEach(() => {
    testing.resetAcpRuntimeBackendsForTests();
  });

  afterEach(() => {
    testing.resetAcpRuntimeBackendsForTests();
  });

  it("throws a typed missing-backend error when no backend is registered", () => {
    expect(() => requireAcpRuntimeBackend()).toThrowError(AcpRuntimeError);
    expect(() => requireAcpRuntimeBackend()).toThrowError(/ACP runtime backend is not configured/i);
  });

  it("resolves the first healthy backend when requireAcpRuntimeBackend has no explicit id", () => {
    const unhealthyRuntime = createRuntimeStub();
    const healthyRuntime = createRuntimeStub();

    registerAcpRuntimeBackend({
      id: "unhealthy",
      runtime: unhealthyRuntime,
      healthy: () => false,
    });
    registerAcpRuntimeBackend({
      id: "healthy",
      runtime: healthyRuntime,
      healthy: () => true,
    });

    const backend = requireAcpRuntimeBackend();
    expect(backend.id).toBe("healthy");
    expect(backend.runtime).toBe(healthyRuntime);
  });

  it("throws a typed unavailable error when the requested backend is unhealthy", () => {
    registerAcpRuntimeBackend({
      id: "acpx",
      runtime: createRuntimeStub(),
      healthy: () => false,
    });

    try {
      requireAcpRuntimeBackend("acpx");
      throw new Error("expected requireAcpRuntimeBackend to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AcpRuntimeError);
      expect((err as AcpRuntimeError).code).toBe("ACP_BACKEND_UNAVAILABLE");
    }
  });

  it("unregisters a backend by id", () => {
    registerAcpRuntimeBackend({ id: "acpx", runtime: createRuntimeStub() });
    unregisterAcpRuntimeBackend("acpx");
    expect(getAcpRuntimeBackend("acpx")).toBeNull();
  });

  it("keeps backend state on a global registry for cross-loader access", () => {
    const runtime = createRuntimeStub();
    const sharedState = testing.getAcpRuntimeRegistryGlobalStateForTests();

    sharedState.backendsById.set("acpx", {
      id: "acpx",
      runtime,
    });

    const backend = getAcpRuntimeBackend("acpx");
    expect(backend?.runtime).toBe(runtime);
  });

  it("records the plugin that registered each exact backend runtime", () => {
    const owned = createRuntimeStub();
    withPluginRuntimePluginScope({ pluginId: "acpx" }, () =>
      registerAcpRuntimeBackend({ id: "acpx", runtime: owned }),
    );
    registerAcpRuntimeBackend({ id: "unscoped", runtime: createRuntimeStub() });
    registerAcpRuntimeBackend({ id: "acpx", runtime: owned, healthy: () => true });

    expect(resolveAcpRuntimeBackendOwner({ id: "acpx", runtime: owned })).toBe("acpx");
    expect(
      resolveAcpRuntimeBackendOwner({ id: "acpx", runtime: createRuntimeStub() }),
    ).toBeUndefined();
    expect(resolveAcpRuntimeBackendOwner(requireAcpRuntimeBackend("unscoped"))).toBeUndefined();

    const replacement = createRuntimeStub();
    registerAcpRuntimeBackend({ id: "acpx", runtime: replacement });
    expect(resolveAcpRuntimeBackendOwner({ id: "acpx", runtime: replacement })).toBeUndefined();
  });
});
