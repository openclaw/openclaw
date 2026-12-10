import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Command } from "commander";
import { resolvePluginProviders } from "openclaw/plugin-sdk/provider-catalog-runtime";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { getRegisteredAgentHarness, registerAgentHarness } from "../agents/harness/registry.js";
import type { AgentHarness } from "../agents/harness/types.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.js";
import { registerPluginCliCommandsFromValidatedConfig } from "../plugins/cli.js";
import { LegacyPluginSdkResourceHost } from "../plugins/legacy-sdk-resource-host.js";
import { acquirePluginRegistryForInspection } from "../plugins/loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  resetPluginLoaderTestStateForTest,
  writePlugin,
} from "../plugins/loader.test-fixtures.js";
import { withPluginRegistrationContext } from "../plugins/runtime.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  AsyncWorkScope,
  captureAsyncWorkTracker,
  getAsyncWorkSignal,
  runOutsideAsyncWorkScope,
  trackAsyncWork,
} from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { writeFixtureJsonSync } from "./cli-fixtures.test-support.js";
import { CliPluginInvocationResources } from "./plugin-invocation-resources.js";
import { registerCommandGroups } from "./program/register-command-groups.js";
import {
  getCliPluginInvocationResources,
  withCliCommandCleanup,
  withCliProcessScope,
  type CliHarnessCleanup,
} from "./runtime-cleanup-scope.js";
import { closeCliResources, getPendingCliDisposers } from "./runtime-cleanup.js";

const fixtureCleanups: Array<() => void> = [];
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
let sequence = 0;

function withInvocation<T>(
  run: (resources: CliPluginInvocationResources, cleanup: CliHarnessCleanup) => Promise<T>,
) {
  return withCliProcessScope(() =>
    withCliCommandCleanup(false, async (cleanup) => {
      const resources = getCliPluginInvocationResources()!;
      try {
        return await run(resources, cleanup!);
      } finally {
        await resources.release();
      }
    }),
  );
}

const expectClosed = (operation: Promise<unknown>) =>
  expect(operation).rejects.toThrow("invocation is closed");

function cleanupHarness(id: string, dispose: () => Promise<void>): AgentHarness {
  return {
    id,
    label: id,
    dispose,
    supports: () => ({ supported: true }),
    runAttempt: async () => {
      throw new Error("cleanup-only fixture");
    },
  };
}

function expectNative(
  fixture: ReturnType<typeof nativeFixture>,
  isOpen: boolean,
  read?: "afterCleanup" | "disposalRead" | "abortRead",
) {
  expect(fixture.state).toMatchObject({
    database: { isOpen },
    disposals: isOpen ? 0 : 1,
  });
  if (read) {
    expect(fixture.state[read]).toEqual({ value: 42 });
  }
}

function checkProvider(providers: ReturnType<typeof resolvePluginProviders>, id: string) {
  expect(providers).toHaveLength(1);
  expect(providers[0]?.isCacheTtlEligible?.({ provider: id, modelId: "synthetic-model" })).toBe(
    true,
  );
}

function nativeFixture(
  options: {
    disposalFailure?: boolean;
    capturedDisposal?: "async-context" | "work-tracker";
    queuedAbortCleanup?: boolean;
    sdkProvider?: boolean;
  } = {},
) {
  const id = `cli-owned-native-${sequence++}`;
  const key = `__${id}`;
  const state = {
    database: undefined as DatabaseSync | undefined,
    disposals: 0,
    entered: createDeferredCore(),
    resume: createDeferredCore(),
    afterCleanup: undefined as unknown,
    disposalRead: undefined as unknown,
    trackAsyncWork,
    captureAsyncWorkTracker,
    getAsyncWorkSignal,
    abortCleanup: undefined as Promise<void> | undefined,
    abortRead: undefined as unknown,
  };
  Object.defineProperty(globalThis, key, { value: state, configurable: true });
  const plugin = writePlugin({
    id,
    filename: "index.cjs",
    body: `const { DatabaseSync } = require("node:sqlite");
module.exports = { id: ${JSON.stringify(id)}, register(api) {
  if (api.registrationMode === "cli-metadata") throw new Error("Use the inert metadata entry");
  const state = globalThis[${JSON.stringify(key)}];
  const database = state.database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE observations (value INTEGER)");
  const closeResource = () => {
    state.disposals++;
    database.close();
    if (${options.disposalFailure === true}) throw new Error("synthetic disposal failure");
  };
  const cooperatingCleanup = async () => {
    await Promise.resolve();
    state.disposalRead = database.prepare("SELECT 42 AS value").get();
    closeResource();
  };
  const captureMode = ${JSON.stringify(options.capturedDisposal)};
  const track = state.captureAsyncWorkTracker();
  if (${options.queuedAbortCleanup === true}) {
    state.getAsyncWorkSignal().addEventListener("abort", () => queueMicrotask(() => {
      state.abortCleanup = track(async () => {
        await require("node:fs/promises").readFile(__filename);
        state.abortRead = database.prepare("SELECT 42 AS value").get();
      });
      void state.abortCleanup.catch(() => {});
    }), { once: true });
  }
  const dispose = captureMode === "async-context"
    ? require("node:async_hooks").AsyncLocalStorage.bind(() => state.trackAsyncWork(cooperatingCleanup))
    : captureMode === "work-tracker" ? () => track(cooperatingCleanup) : closeResource;
  api.registerRuntimeLifecycle({ id: "native", dispose });
  if (${options.sdkProvider === true}) api.registerProvider({
    id: ${JSON.stringify(id)}, label: "CLI SDK provider", auth: [],
    isCacheTtlEligible: () => database.prepare("SELECT 42 AS value").get().value === 42,
  });
  api.registerCli(async ({ program }) => {
    state.entered.resolve();
    await state.resume.promise;
    database.prepare("INSERT INTO observations VALUES (?)").run(42);
    program.command("native").action(() => {
      state.afterCleanup = database.prepare("SELECT value FROM observations").get();
    });
  }, { descriptors: [{name: "native", description: "Native", hasSubcommands: false}] });
} };`,
  });
  fs.writeFileSync(
    path.join(plugin.dir, "cli-metadata.cjs"),
    `module.exports = {
    id: ${JSON.stringify(id)}, register(api) {
      api.registerCli(() => {}, { descriptors: [{name: "native", description: "Native", hasSubcommands: false}] });
    }
  };`,
  );
  if (options.sdkProvider) {
    writeFixtureJsonSync(path.join(plugin.dir, "openclaw.plugin.json"), {
      id,
      providers: [id],
      configSchema: { type: "object", properties: {}, additionalProperties: false },
    });
  }
  const config = { plugins: { allow: [id], load: { paths: [plugin.dir] } } };
  const env = {
    HOME: plugin.dir,
    OPENCLAW_STATE_DIR: `${plugin.dir}/state`,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  };
  const fixture = {
    id,
    state,
    config,
    env,
    resolveProviders: () => resolvePluginProviders({ config, env, onlyPluginIds: [id] }),
    load: () => acquirePluginRegistryForInspection({ config, env, logger: quietLogger }),
  };
  fixtureCleanups.push(() => {
    state.resume.resolve();
    if (state.database?.isOpen) {
      state.database.close();
    }
    Reflect.deleteProperty(globalThis, key);
  });
  return fixture;
}

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) {
    cleanup();
  }
  resetPluginLoaderTestStateForTest();
  clearRuntimeConfigSnapshot();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(cleanupPluginLoaderFixturesForTest);

it("keeps standalone voice terminal commands in their real registered CLI state owner", async () => {
  const port = await acquireTestPortBlock({ offsets: [0, 1] });
  const state = await createOpenClawTestState({
    label: "voice-terminal-cli",
    layout: "state-only",
  });
  const config: OpenClawConfig = {
    gateway: {
      mode: "local",
      port: port.port + 1,
      auth: { mode: "token", token: "voice-cli-fixture" },
    },
    agents: { entries: { main: {} } },
    plugins: {
      allow: ["voice-call"],
      entries: {
        "voice-call": {
          enabled: true,
          config: {
            enabled: true,
            provider: "mock",
            fromNumber: "+15550001111",
            serve: { bind: "127.0.0.1", port: port.port },
            reports: { enabled: false },
          },
        },
      },
    },
  };
  await state.writeConfig(config);
  try {
    await withEnvAsync(
      {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        OPENCLAW_BUNDLED_PLUGINS_DIR: path.resolve("extensions"),
        OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
      },
      async () => {
        const run = async (args: string[], selected = config) => {
          await state.writeConfig(selected);
          clearRuntimeConfigSnapshot();
          return withInvocation(async () => {
            const program = new Command();
            await registerPluginCliCommandsFromValidatedConfig(program, process.env, undefined, {
              mode: "eager",
              primary: "voicecall",
            });
            expect(program.commands.some((command) => command.name() === "voicecall")).toBe(true);
            const before = new Set(process.listeners("SIGTERM"));
            const exitCode = process.exitCode;
            const printed = createDeferredCore<Record<string, unknown>>();
            const stdout = vi.spyOn(process.stdout, "write").mockImplementation(((
              chunk: unknown,
            ) => {
              try {
                const value: unknown = JSON.parse(String(chunk));
                if (
                  value &&
                  typeof value === "object" &&
                  ("callId" in value || "success" in value)
                ) {
                  printed.resolve(value as Record<string, unknown>);
                }
              } catch {
                /* Runtime log lines are not the CLI result. */
              }
              return true;
            }) as typeof process.stdout.write);
            const operation = program.parseAsync(["node", "fixture", "voicecall", ...args]);
            void operation.catch(printed.reject);
            try {
              const result = await printed.promise;
              // Signal only this command's new lifetime listener, not the test process.
              const listeners = process.listeners("SIGTERM").filter((fn) => !before.has(fn));
              expect(listeners).toHaveLength(1);
              listeners[0]!("SIGTERM");
              await operation;
              return result;
            } finally {
              for (const listener of process.listeners("SIGTERM")) {
                if (!before.has(listener)) {
                  listener("SIGTERM");
                }
              }
              await operation.catch(() => {});
              stdout.mockRestore();
              process.exitCode = exitCode;
            }
          });
        };
        for (const args of [
          ["dtmf", "--call-id", "missing", "--digits", "12#"],
          ["end", "--call-id", "missing"],
        ]) {
          await expect(run(args)).rejects.toThrow("Call not found");
        }
        const created = await run([
          "call",
          "--to",
          "+15550002222",
          "--message",
          "hello",
          "--mode",
          "notify",
        ]);
        expect(created.callId).toEqual(expect.any(String));
        const callId = String(created.callId);
        expect(await run(["dtmf", "--call-id", callId, "--digits", "12#"])).toMatchObject({
          success: true,
        });
        await expect(
          run(["continue", "--call-id", "missing", "--message", "hello"]),
        ).rejects.toThrow("no recoverable requester custody");
        await withEnvAsync(
          {
            OPENCLAW_GATEWAY_URL: `ws://127.0.0.1:${port.port + 1}`,
            OPENCLAW_GATEWAY_TOKEN: "voice-cli-fixture",
          },
          () => expect(run(["end", "--call-id", callId])).rejects.toThrow("Gateway connection"),
        );
        await withEnvAsync(
          {
            OPENCLAW_GATEWAY_URL: `ws://127.0.0.1:${port.port + 1}`,
            OPENCLAW_GATEWAY_TOKEN: undefined,
            OPENCLAW_GATEWAY_PASSWORD: undefined,
          },
          () =>
            expect(run(["end", "--call-id", callId])).rejects.toThrow(
              "Gateway requires credentials",
            ),
        );
        // The two refused Gateway routes must leave the real call available for terminal control.
        expect(await run(["dtmf", "--call-id", callId, "--digits", "3"])).toMatchObject({
          success: true,
        });
        expect(await run(["end", "--call-id", callId])).toMatchObject({ success: true });
      },
    );
  } finally {
    await state.cleanup();
    await port.release();
  }
}, 180_000);

it("joins the shipped eager registrar's real promise before releasing its native resource", async () => {
  const fixture = nativeFixture();
  await withInvocation(async (resources) => {
    const registry = await resources.acquire(fixture.load);
    const program = new Command();
    const registered = registerCommandGroups(
      program,
      [
        {
          placeholders: [{ name: "native", description: "Native" }],
          register: (target) =>
            registry.cliRegistrars[0]!.register({
              program: target,
              parentPath: [],
              config: fixture.config,
              logger: quietLogger,
            }),
        },
      ],
      { eager: true, primary: null, registerPrimaryOnly: false },
    );
    expect(registered).toBeUndefined();
    await fixture.state.entered.promise;
    let released = false;
    const closing = resources.release().then(() => {
      released = true;
    });
    try {
      await expectClosed(resources.run(() => undefined));
      expect(released).toBe(false);
      expect(fixture.state.database!.isOpen).toBe(true);
    } finally {
      fixture.state.resume.resolve();
      await closing;
    }
    expect(program.commands.map((command) => command.name())).toEqual(["native"]);
    expectNative(fixture, false);
  });
});

it("keeps closed command admission separate from retained cleanup authority", async () => {
  const resources = new CliPluginInvocationResources();
  const foreign = new AsyncWorkScope();
  const load = vi.fn(async () => {
    throw new Error("denied load must not run");
  });
  const command = vi.fn();
  const release = vi.fn(async () => {});
  resources.beginClose();
  try {
    await expectClosed(resources.acquire(load));
    await expectClosed(foreign.track(() => resources.acquire(load)));
    await resources.runCleanup(async () => {
      await expectClosed(runOutsideAsyncWorkScope(() => resources.acquire(load)));
      await expectClosed(resources.run(command));
      expect(() => resources.adopt({ release })).toThrow("invocation is closed");
      resources.register(command);
      await expect(resources.waitForRegistrations()).rejects.toThrow(
        "CLI command registration failed",
      );
    });
    expect(load).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  } finally {
    await foreign.drain();
    await resources.release();
  }
});

it("joins cleanup-held acquisition and its sibling work before native disposal", async () => {
  const fixture = nativeFixture();
  const resources = new CliPluginInvocationResources();
  const nested = new AsyncWorkScope();
  const loadReady = createDeferredCore();
  const finishLoad = createDeferredCore();
  const cleanupReady = createDeferredCore();
  const finishCleanup = createDeferredCore();
  resources.beginClose();
  const cleanup = resources.runCleanup(async () => {
    await nested.track(() =>
      resources.acquire(async () => {
        const acquisition = await fixture.load();
        loadReady.resolve();
        await finishLoad.promise;
        return acquisition;
      }),
    );
    cleanupReady.resolve();
    await finishCleanup.promise;
    fixture.state.afterCleanup = fixture.state.database!.prepare("SELECT 42 AS value").get();
  });
  let closing: Promise<void> | undefined;
  try {
    await awaitGateBeforeSettlement(loadReady.promise, cleanup, "cleanup acquisition was refused");
    closing = resources.release();
    expectNative(fixture, true);
    finishLoad.resolve();
    await awaitGateBeforeSettlement(
      cleanupReady.promise,
      cleanup,
      "late cleanup acquisition was refused",
    );
    expectNative(fixture, true);
  } finally {
    finishLoad.resolve();
    finishCleanup.resolve();
    await Promise.allSettled([cleanup, closing ?? resources.release()]);
    await nested.drain();
  }
  await expect(cleanup).resolves.toBeUndefined();
  await expect(closing).resolves.toBeUndefined();
  expectNative(fixture, false, "afterCleanup");
});

it("seals acquisition before physical disposal even inside retained cleanup", async () => {
  const resources = new CliPluginInvocationResources();
  const disposing = createDeferredCore();
  const disposed = createDeferredCore();
  const release = vi.fn(async () => {
    disposing.resolve();
    await disposed.promise;
  });
  const load = vi.fn(async () => {
    throw new Error("sealed load must not run");
  });
  resources.adopt({ release });
  const closing = resources.release();
  try {
    await disposing.promise;
    await resources.runCleanup(async () => {
      // A repeated close cannot reopen admission after the disposal snapshot was taken.
      resources.beginClose();
      await expectClosed(resources.acquire(load));
    });
    expect(load).not.toHaveBeenCalled();
  } finally {
    disposed.resolve();
    await closing;
  }
  resources.beginClose();
  await expectClosed(resources.acquire(load));
  expect(load).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
});

it("retains CLI SDK providers through their actual local Gateway context", async () => {
  const { withLocalGatewayRequestScope } = await import("../gateway/local-request-context.js");
  const state = await createOpenClawTestState({ label: "cli-sdk-local-context" });
  const fixture = nativeFixture({ sdkProvider: true });
  const foreign = new LegacyPluginSdkResourceHost();
  try {
    await withInvocation(async (resources) => {
      const registry = await resources.acquire(fixture.load);
      const resolveProviders = fixture.resolveProviders;
      const captured = await resources.run(() =>
        withPluginRuntimeRegistryScope(registry, () =>
          withLocalGatewayRequestScope({ deps: {}, getRuntimeConfig: () => fixture.config }, () => {
            const scope = getPluginRuntimeGatewayRequestScope();
            if (!scope) {
              throw new Error("The local Gateway must retain its request scope");
            }
            return { scope, providers: resolveProviders() };
          }),
        ),
      );
      checkProvider(captured.providers, fixture.id);
      await resources.release();
      expectNative(fixture, false);
      expect(() =>
        foreign.run(() => withPluginRuntimeGatewayRequestScope(captured.scope, resolveProviders)),
      ).toThrow("SDK resource host is closed");
    });
  } finally {
    await foreign.close();
    await state.cleanup();
  }
});

it.each(["returned", "cooperating"] as const)(
  "keeps native SDK provider resources through %s cleanup work after the five-second grace",
  async (mode) => {
    const fixture = nativeFixture({ sdkProvider: true });
    await withInvocation(async (resources, cleanup) => {
      const registry = await resources.acquire(fixture.load);
      // Terminal cleanup consumes an admitted handle; it cannot acquire a retired provider.
      const providers = withPluginRuntimeRegistryScope(registry, fixture.resolveProviders);
      const entered = createDeferredCore();
      const resume = createDeferredCore();
      let descendant: Promise<void> | undefined;
      const actualCleanup = async () => {
        entered.resolve();
        await resume.promise;
        checkProvider(providers, fixture.id);
        fixture.state.afterCleanup = fixture.state.database!.prepare("SELECT 42 AS value").get();
      };
      const dispose = async () => {
        descendant = trackAsyncWork(actualCleanup);
        if (mode === "returned") {
          await descendant;
        }
      };
      const harness = cleanupHarness("native-cleanup", dispose);
      withPluginRegistrationContext(registry, fixture.id, () => registerAgentHarness(harness));
      withPluginRuntimeRegistryScope(registry, () => getRegisteredAgentHarness(harness.id));
      vi.useFakeTimers();
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
      const closing = closeCliResources(cleanup);
      let release: Promise<void> | undefined;
      try {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(5_000);
        await closing;
        if (mode === "returned") {
          expect(getPendingCliDisposers()).toContain("agent-harness/native-cleanup");
          expect(stderr).toHaveBeenCalledWith(expect.stringContaining("native-cleanup"));
        } else {
          // A completed disposer wrapper is not evidence that its admitted descendant finished.
          expect(getPendingCliDisposers()).not.toContain("agent-harness/native-cleanup");
        }
        release = resources.release();
        await vi.advanceTimersByTimeAsync(0);
        expectNative(fixture, true);
      } finally {
        // Native worker shutdown joins through setImmediate; fake timers must end first.
        vi.useRealTimers();
        resume.resolve();
        await Promise.allSettled([closing, descendant]);
        await (release ?? resources.release());
      }
      await expect(descendant).resolves.toBeUndefined();
      expect(fixture.state.afterCleanup).toEqual({ value: 42 });
      expect(fixture.state.disposals).toBe(1);
      expect(getPendingCliDisposers()).not.toContain("agent-harness/native-cleanup");
    });
  },
);

it("releases the first native acquisition even when it is created only during cleanup", async () => {
  const fixture = nativeFixture();
  await withInvocation(async (resources, cleanup) => {
    // The invocation captures its owner before any registry or command preparation exists.
    const dispose = async () => {
      await getCliPluginInvocationResources()!.acquire(fixture.load);
      fixture.state.afterCleanup = fixture.state.database!.prepare("SELECT 42 AS value").get();
    };
    const harness = cleanupHarness("late-native-cleanup", dispose);
    cleanup.harnesses.set(harness, dispose);
    await closeCliResources(cleanup);
    await resources.release();
    expectNative(fixture, false, "afterCleanup");
  });
});

it("attempts independent resource releases and retains cleanup failures", async () => {
  const failed = nativeFixture({ disposalFailure: true });
  const sibling = nativeFixture();
  const resources = new CliPluginInvocationResources();
  await resources.acquire(failed.load);
  await resources.acquire(sibling.load);
  let reentered: Promise<void> | undefined;
  await resources.run(() =>
    getAsyncWorkSignal()!.addEventListener("abort", () => {
      reentered = resources.release();
    }),
  );
  const release = resources.release();
  expect(resources.release()).toBe(release);
  await expect(release).rejects.toThrow("could not all be disposed");
  expect(reentered).toBe(release);
  await expect(resources.release()).rejects.toThrow("could not all be disposed");
  expect([failed.state.disposals, sibling.state.disposals]).toEqual([1, 1]);
});

it("leaves standalone command programs with their caller after registration returns", async () => {
  const fixture = nativeFixture();
  fixture.state.resume.resolve();
  const program = new Command();
  const configPath = path.join(fixture.env.HOME, "openclaw.json");
  writeFixtureJsonSync(configPath, fixture.config);
  await withEnvAsync({ ...fixture.env, OPENCLAW_CONFIG_PATH: configPath }, () =>
    registerPluginCliCommandsFromValidatedConfig(program, fixture.env),
  );
  expect(getCliPluginInvocationResources()).toBeUndefined();
  expect(program.commands.map((command) => command.name())).toEqual(["native"]);
  await program.parseAsync(["node", "fixture", "native"]);
  expectNative(fixture, true, "afterCleanup");
});

it.each(["async-context", "work-tracker"] as const)(
  "keeps the registration's captured %s usable through native disposal",
  async (capturedDisposal) => {
    const fixture = nativeFixture({ capturedDisposal });
    const resources = new CliPluginInvocationResources();
    await resources.acquire(fixture.load);
    await expect(resources.release()).resolves.toBeUndefined();
    expectNative(fixture, false, "disposalRead");
  },
);

it("joins queued abort cleanup before starting native resource disposal", async () => {
  const fixture = nativeFixture({ queuedAbortCleanup: true });
  const resources = new CliPluginInvocationResources();
  await resources.acquire(fixture.load);
  await resources.release();
  await expect(fixture.state.abortCleanup).resolves.toBeUndefined();
  expectNative(fixture, false, "abortRead");
});
