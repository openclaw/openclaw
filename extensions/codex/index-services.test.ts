import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { codexBuildSymbol } from "./src/build-state.js";
import { useCodexWorkerProvisioningFixture } from "./src/node-app-server-command.test-support.js";

const provisionWorker = useCodexWorkerProvisioningFixture();

function registerServices(pluginConfig: Record<string, unknown>) {
  const registerService = vi.fn();
  const registerRuntimeLifecycle =
    vi.fn<OpenClawPluginApi["lifecycle"]["registerRuntimeLifecycle"]>();
  const registerAgentHarness = vi.fn<OpenClawPluginApi["registerAgentHarness"]>();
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
      registerRuntimeLifecycle,
      registerAgentHarness,
    }),
  );
  return {
    retireBuild: registerRuntimeLifecycle.mock.calls.find(
      ([entry]) => entry.id === "codex-app-server",
    )?.[0].retireBuild,
    services: registerService.mock.calls.map(([service]) => service),
    harness: registerAgentHarness.mock.calls[0]?.[0],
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
  it("checks transport exit on the retired build without touching the current client", async () => {
    const { retireBuild } = registerServices({});
    const packageVersion = "fixture-retired";
    const oldKey = Symbol.for(`openclaw.codexAppServerClientDisposer@${packageVersion}`);
    const stateKey = Symbol.for(`openclaw.codexAppServerClientState@${packageVersion}`);
    const currentKey = codexBuildSymbol("openclaw.codexAppServerClientDisposer");
    const previous: unknown = Reflect.get(globalThis, currentKey);
    const current = vi.fn();
    Reflect.set(globalThis, currentKey, current);
    const liveClients = new Set([{}]);
    const close = vi.fn(async () => {});
    Reflect.set(globalThis, oldKey, close);
    Reflect.set(globalThis, stateKey, { liveClients });
    try {
      await expect(retireBuild?.({ packageVersion })).rejects.toThrow("still live");
      expect(close).toHaveBeenCalledOnce();
      liveClients.clear();
      await expect(retireBuild?.({ packageVersion })).resolves.toBeUndefined();
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, currentKey);
      } else {
        Reflect.set(globalThis, currentKey, previous);
      }
      Reflect.deleteProperty(globalThis, oldKey);
      Reflect.deleteProperty(globalThis, stateKey);
    }
    expect(current).not.toHaveBeenCalled();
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
