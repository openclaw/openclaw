import { expect, it, vi, type TestContext } from "vitest";
import "../src/test-utils/prepare-compiled-subprocesses.js";
import { createDeferredCore } from "../src/shared/deferred.js";
import { awaitGateBeforeSettlement } from "./helpers/promise.js";

type RuntimeSetupHook = (context: Pick<TestContext, "task">) => Promise<void>;
const hooks = vi.hoisted((): { beforeEach: RuntimeSetupHook[]; afterEach: RuntimeSetupHook[] } => ({
  beforeEach: [],
  afterEach: [],
}));
vi.mock("vitest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vitest")>()),
  beforeAll: () => {},
  afterAll: () => {},
  beforeEach: (capture: RuntimeSetupHook) => hooks.beforeEach.push(capture),
  afterEach: (cleanup: RuntimeSetupHook) => hooks.afterEach.push(cleanup),
}));

const { beforeEach: captureTestContext } = await vi.importActual<typeof import("vitest")>("vitest");
let currentContext: TestContext | undefined;
captureTestContext((context) => {
  currentContext = context;
});

async function loadRuntimeSetupHooks() {
  const context = currentContext;
  if (!context) {
    throw new Error("Runtime setup harness needs the current test context");
  }
  vi.resetModules();
  hooks.beforeEach.length = 0;
  hooks.afterEach.length = 0;
  await import("./setup-openclaw-runtime.js");
  const capture = hooks.beforeEach.at(-1);
  const cleanup = hooks.afterEach.at(-1);
  if (!capture || !cleanup) {
    throw new Error("Runtime setup did not register its capture and cleanup hooks");
  }
  return { context, capture, cleanup };
}

it.each(
  [false, true].flatMap((fails) => [false, true].map((retainsOwner) => ({ fails, retainsOwner }))),
)(
  "joins retired plugin caches without a loaded model runtime (cleanup fails: $fails, retains suite owner: $retainsOwner)",
  async ({ fails, retainsOwner }) => {
    const { context, capture, cleanup } = await loadRuntimeSetupHooks();
    const {
      getProcessPluginCache,
      getPluginCacheRetention,
      resetPluginCache,
      retainPluginCacheInstance,
      waitForPluginCacheRetirement,
    } = await import("../src/plugins/plugin-cache.js");
    const { PluginInstance } = await import("../src/plugins/plugin-instance.js");
    const { createEmptyPluginRegistry } = await import("../src/plugins/registry-empty.js");
    const { createPluginRegistryOwner, getActivePluginRegistry, setActivePluginRegistry } =
      await import("../src/plugins/runtime.js");
    const registry = createEmptyPluginRegistry();
    if (retainsOwner) {
      setActivePluginRegistry(registry);
    }
    const owner = retainsOwner ? createPluginRegistryOwner(registry) : undefined;
    // An unloaded model runtime must not consume the retirement result before this cleanup does.
    const runtimeApiKey = Symbol.for("openclaw.preparedModelRuntimeTestApi");
    const previousApi = Object.getOwnPropertyDescriptor(globalThis, runtimeApiKey);
    try {
      expect(Reflect.deleteProperty(globalThis, runtimeApiKey)).toBe(true);
      await capture(context);
      const entered = createDeferredCore();
      const finish = createDeferredCore();
      const failure = new Error("synthetic plugin retirement failure");
      const instance = new PluginInstance("runtime-reset-fixture");
      instance.lifecycle.onDispose(async () => {
        entered.resolve();
        await finish.promise;
        if (fails) {
          throw failure;
        }
      });
      const cache = getProcessPluginCache();
      retainPluginCacheInstance(instance, cache);
      if (retainsOwner) {
        expect(getPluginCacheRetention(cache)).toBeUndefined();
        resetPluginCache();
      }
      let settled = false;
      const result = cleanup(context).then(
        () => {
          settled = true;
          return undefined;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
      try {
        await awaitGateBeforeSettlement(
          entered.promise,
          result,
          "Runtime cleanup settled before entering plugin disposal",
        );
        expect(settled).toBe(false);
        finish.resolve();
        if (fails) {
          const error = await result;
          expect(error).toBeInstanceOf(AggregateError);
          if (!(error instanceof AggregateError)) {
            throw new Error("Runtime cleanup did not report the plugin retirement failure");
          }
          expect(error.errors).toEqual([
            { pluginId: "runtime-reset-fixture", hookId: "instance", error: failure },
          ]);
        } else {
          await expect(result).resolves.toBeUndefined();
        }
        if (retainsOwner) {
          expect(getActivePluginRegistry()).toBe(registry);
          expect(owner?.registry).toBe(registry);
        }
        await expect(waitForPluginCacheRetirement()).resolves.toEqual({
          cleanupCount: 0,
          failures: [],
        });
      } finally {
        finish.resolve();
        await result;
        await waitForPluginCacheRetirement();
      }
    } finally {
      try {
        await owner?.close();
      } finally {
        if (previousApi) {
          Object.defineProperty(globalThis, runtimeApiKey, previousApi);
        } else {
          Reflect.deleteProperty(globalThis, runtimeApiKey);
        }
      }
    }
  },
);

it.each(["suite-owned", "case-created", "replaced"] as const)(
  "applies runtime registry cleanup to a %s owner independently",
  async (scenario) => {
    const { context, capture, cleanup } = await loadRuntimeSetupHooks();
    const { createEmptyPluginRegistry } = await import("../src/plugins/registry-empty.js");
    const { createPluginRegistryOwner, getActivePluginRegistry, setActivePluginRegistry } =
      await import("../src/plugins/runtime.js");
    const first = createEmptyPluginRegistry();
    const replacement = createEmptyPluginRegistry();
    const owners: Array<ReturnType<typeof createPluginRegistryOwner>> = [];
    try {
      if (scenario !== "case-created") {
        setActivePluginRegistry(first);
        owners.push(createPluginRegistryOwner(first));
      }
      await capture(context);
      if (scenario === "case-created") {
        setActivePluginRegistry(first);
        owners.push(createPluginRegistryOwner(first));
      } else if (scenario === "replaced") {
        setActivePluginRegistry(replacement);
        owners.push(createPluginRegistryOwner(replacement));
      }
      await cleanup(context);
      if (scenario === "suite-owned") {
        expect(getActivePluginRegistry()).toBe(first);
      } else {
        expect(getActivePluginRegistry()).not.toBeNull();
        expect(getActivePluginRegistry()).not.toBe(first);
        expect(getActivePluginRegistry()).not.toBe(replacement);
      }
    } finally {
      for (const owner of owners.toReversed()) {
        await owner.close();
      }
    }
  },
);
