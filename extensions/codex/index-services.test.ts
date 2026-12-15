import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import codexPluginPackage from "./package.json" with { type: "json" };
import { CodexAppServerClient } from "./src/app-server/client.js";
import { getSharedCodexAppServerClientState } from "./src/app-server/shared-client-lifecycle.js";
import { useCodexWorkerProvisioningFixture } from "./src/node-app-server-command.test-support.js";

const provisionWorker = useCodexWorkerProvisioningFixture();

function registerServices(pluginConfig: Record<string, unknown>) {
  const registerService = vi.fn();
  const registerAgentHarness = vi.fn<OpenClawPluginApi["registerAgentHarness"]>();
  const registerRuntimeLifecycle =
    vi.fn<NonNullable<OpenClawPluginApi["lifecycle"]["registerRuntimeLifecycle"]>>();
  const config: OpenClawConfig = {
    agents: { entries: { main: {} } },
    plugins: { entries: { codex: { enabled: true, config: pluginConfig } } },
  };
  plugin.register(
    createTestPluginApi({
      id: "codex",
      config,
      pluginConfig,
      runtime: createPluginRuntimeMock({
        config: {
          current: () => {
            throw new Error("Runtime config is not prepared");
          },
        },
      }),
      registerService,
      registerAgentHarness,
      registerRuntimeLifecycle,
    }),
  );
  return {
    services: registerService.mock.calls.map(([service]) => service),
    harness: registerAgentHarness.mock.calls[0]?.[0],
    lifecycles: registerRuntimeLifecycle.mock.calls.map(([lifecycle]) => lifecycle),
  };
}

function registeredService(id: string, stoppable = true) {
  return expect.objectContaining({
    id,
    start: expect.any(Function),
    ...(stoppable ? { stop: expect.any(Function) } : {}),
  });
}

describe("Codex plugin services", () => {
  afterEach(() => {
    getSharedCodexAppServerClientState().liveClients.clear();
    vi.restoreAllMocks();
  });

  it("disposes build-scoped shared app-server clients on plugin retirement", async () => {
    const closeAndWait = vi
      .spyOn(CodexAppServerClient.prototype, "closeAndWait")
      .mockImplementation(async function (this: CodexAppServerClient) {
        getSharedCodexAppServerClientState().liveClients.delete(this);
        return { exited: true, cleanup: "closed" };
      });
    const client = Object.create(CodexAppServerClient.prototype) as CodexAppServerClient;
    getSharedCodexAppServerClientState().liveClients.add(client);
    const { lifecycles } = registerServices({});
    const cleanup = lifecycles.find((entry) => entry.id === "codex-app-server-clients")?.cleanup;
    if (!cleanup) {
      throw new Error("codex-app-server-clients lifecycle cleanup was not registered");
    }

    await cleanup({ reason: "reset", sessionKey: "agent:main:main" });
    await cleanup({ reason: "delete", sessionKey: "agent:main:main" });
    await cleanup({
      reason: "restart",
      successorVersion: codexPluginPackage.version,
    });
    expect(closeAndWait).not.toHaveBeenCalled();
    expect(getSharedCodexAppServerClientState().liveClients.size).toBe(1);

    const deferred: Array<() => Promise<void>> = [];
    await cleanup({
      reason: "restart",
      successorVersion: "2026.12.10-r2",
      deferCleanup: (run) => deferred.push(run),
    });
    expect(closeAndWait).not.toHaveBeenCalled();
    expect(deferred).toHaveLength(1);
    await deferred[0]?.();
    expect(closeAndWait).toHaveBeenCalledOnce();
    expect(getSharedCodexAppServerClientState().liveClients.size).toBe(0);
  });

  it("disposes shared clients when the plugin is disabled without a successor", async () => {
    const closeAndWait = vi
      .spyOn(CodexAppServerClient.prototype, "closeAndWait")
      .mockImplementation(async function (this: CodexAppServerClient) {
        getSharedCodexAppServerClientState().liveClients.delete(this);
        return { exited: true, cleanup: "closed" };
      });
    const client = Object.create(CodexAppServerClient.prototype) as CodexAppServerClient;
    getSharedCodexAppServerClientState().liveClients.add(client);
    const { lifecycles } = registerServices({});
    const cleanup = lifecycles.find((entry) => entry.id === "codex-app-server-clients")?.cleanup;
    if (!cleanup) {
      throw new Error("codex-app-server-clients lifecycle cleanup was not registered");
    }

    await cleanup({ reason: "disable" });
    expect(closeAndWait).toHaveBeenCalledOnce();
    expect(getSharedCodexAppServerClientState().liveClients.size).toBe(0);
  });

  it("fails plugin retirement when a retired app-server child does not exit", async () => {
    vi.spyOn(CodexAppServerClient.prototype, "closeAndWait").mockResolvedValue({
      exited: false,
      cleanup: "uncertain",
    });
    const client = Object.create(CodexAppServerClient.prototype) as CodexAppServerClient;
    getSharedCodexAppServerClientState().liveClients.add(client);
    const { lifecycles } = registerServices({});
    const cleanup = lifecycles.find((entry) => entry.id === "codex-app-server-clients")?.cleanup;
    if (!cleanup) {
      throw new Error("codex-app-server-clients lifecycle cleanup was not registered");
    }

    await expect(cleanup({ reason: "restart", successorVersion: "2026.12.10-r2" })).rejects.toThrow(
      /reload could not finish.*restart the Gateway before retrying/i,
    );

    const deferred: Array<() => Promise<void>> = [];
    await cleanup({
      reason: "restart",
      successorVersion: "2026.12.10-r2",
      deferCleanup: (run) => deferred.push(run),
    });
    expect(deferred).toHaveLength(1);
    await expect(deferred[0]?.()).rejects.toThrow(
      /reload could not finish.*restart the Gateway before retrying/i,
    );
  });

  it("registers the worker placement contract before runtime config is prepared", () => {
    const { configVersion } = provisionWorker();
    try {
      const { harness } = registerServices({ appServer: { workerHostedCloud: true } });
      expect(harness?.cloudPlacement?.devicePlacement?.requiredNodeCommands).toEqual([
        `codex.app-server.stdio.v1.${configVersion}`,
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("proactively monitors an explicitly configured remote websocket app-server", () => {
    const { services } = registerServices({
      appServer: { transport: "websocket", url: "ws://127.0.0.1:39175" },
    });

    expect(services).toEqual(
      expect.arrayContaining([
        registeredService("codex-session-catalog"),
        registeredService("codex-app-server-process-reaper", false),
        registeredService("codex-app-server-connection-health"),
      ]),
    );
  });

  it("does not start remote connection monitoring for local Codex transports", () => {
    for (const appServer of [undefined, { transport: "stdio" }, { transport: "unix" }]) {
      const { services } = registerServices(appServer ? { appServer } : {});

      expect(services.map((service) => service.id)).not.toContain(
        "codex-app-server-connection-health",
      );
      expect(services).toEqual(
        expect.arrayContaining([
          registeredService("codex-session-catalog"),
          registeredService("codex-desktop-generation"),
          registeredService("codex-app-server-process-reaper", false),
        ]),
      );
    }
  });
});
