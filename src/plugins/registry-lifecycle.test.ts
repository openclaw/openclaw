import { AsyncResource } from "node:async_hooks";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { expectCollected } from "../test-utils/retention.js";
import { createLiveHookRegistryFacade } from "./hook-runner-global-state.js";
import { runPluginRegisterSyncInRegistry } from "./loader-module-runtime.js";
import { loadPluginRegistryHandle } from "./loader.js";
import { resetPluginLoaderTestStateForTest } from "./loader.test-fixtures.js";
import { createPluginCache, retirePluginCache } from "./plugin-cache.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { PluginInstance } from "./plugin-instance.js";
import { projectPluginContributions } from "./registry-contributions.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import {
  bindPluginRegistryGatewayOwner,
  capturePluginLifecycleAuthority as captureAuthority,
  capturePluginRegistryLifecycleEpoch as captureEpoch,
  capturePluginRegistryLifecycleSignal as captureSignal,
  getPluginLoaderCacheState,
  isPluginRecordActive as isRecordActive,
  isPluginRegistryPreparing,
  isPluginRegistryLifecycleEpochActive as isEpochActive,
  markPluginRecordBorrowed,
  markPluginRegistryActive as markActive,
  listPluginCacheRetiringRegistries,
  markPluginRegistryRetired as markRetired,
  resolveReplacedBorrowedRegistry,
  revokePluginRecord,
  withPluginRegistryPreparationScope,
} from "./registry-lifecycle.js";
import { createTestPluginRegistry } from "./registry-runtime.test-helpers.js";
import type { PluginRegistry } from "./registry-types.js";
import * as runtime from "./runtime.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeRegistryScope,
} from "./runtime/gateway-request-scope.js";
import { createPluginRecord } from "./status.test-helpers.js";

function captureActivation(registry: PluginRegistry) {
  const epoch = captureEpoch(registry)!;
  expect(epoch).toBeDefined();
  const signal = captureSignal(registry, epoch)!;
  expect(signal).toBeDefined();
  return { epoch, signal };
}

function registryWithRecord(registry = createEmptyPluginRegistry()) {
  const record = createPluginRecord({ id: "owner" });
  registry.plugins.push(record);
  return { registry, record };
}

function callableRegistry(value: string) {
  const { registry, record } = registryWithRecord();
  const instance = new PluginInstance(record.id, { record, registry });
  return { registry, record, call: instance.wrap(() => value) };
}

afterEach(() => runtime.resetPluginRuntimeStateForTest());
afterEach(resetPluginLoaderTestStateForTest);

it("releases retired siblings while an unchanged decision provider survives registry transfer", async () => {
  const references: WeakRef<object>[] = [];
  class RetiredService {
    id = "retired-sibling";
    constructor() {
      references.push(new WeakRef(this));
    }
    start() {}
  }
  const decisionProvider = {
    id: "retained-decision",
    contractVersion: 2 as const,
    provider: { label: "Retention fixture", auth: [] },
    evaluate: async () => ({ status: "unavailable" as const, reason: "transport" as const }),
  };
  async function transfer() {
    const builder = createTestPluginRegistry();
    const retained = createPluginRecord({
      id: "decision-owner",
      contracts: { decisionProviders: [decisionProvider.id] },
    });
    const sibling = createPluginRecord({ id: "retired-sibling" });
    for (const record of [retained, sibling]) {
      const api = builder.createApi(record, { config: {} });
      runPluginRegisterSyncInRegistry(
        () => {
          if (record === retained) {
            api.registerDecisionProvider(decisionProvider);
          } else {
            api.registerService(new RetiredService());
          }
        },
        api,
        builder.registry,
        record.id,
      );
      builder.registry.plugins.push(record);
    }
    expect(builder.registry.diagnostics).toEqual([]);
    markActive(builder.registry);
    const current = createEmptyPluginRegistry();
    current.plugins.push(retained);
    projectPluginContributions(builder.registry, retained, current);
    markActive(current);
    await runtime.disposePluginRegistryInstances(builder.registry, current, { cfg: {} });
    expect(getPluginInstance(sibling)?.owner?.registry).toBeUndefined();
    return current;
  }
  const current = await transfer();
  try {
    await expectCollected(...references);
    expect(current.decisionProviders[0]?.host.inspect({})).toMatchObject({
      pluginId: "decision-owner",
      activeRequests: 0,
    });
    expect(getPluginInstance(current.plugins[0]!)?.acceptingCalls).toBe(true);
  } finally {
    await runtime.disposePluginRegistryInstances(current, undefined, { cfg: {} });
  }
});

it.each(["return", "throw", "resolve", "reject"] as const)(
  "releases preparation authority and its registry after %s",
  async (outcome) => {
    const references: WeakRef<object>[] = [];
    class RetainedService {
      id = "preparation-retention";
      constructor() {
        references.push(new WeakRef(this));
      }
      start() {}
    }
    const failure = new Error("preparation fixture failure");
    const asynchronous = outcome === "resolve" || outcome === "reject";
    const rejects = outcome === "throw" || outcome === "reject";
    async function prepare() {
      const registry = createEmptyPluginRegistry();
      const service = new RetainedService();
      const { id } = service;
      registry.services.push({ id, pluginId: id, source: id, origin: "config", service });
      let resource: AsyncResource | undefined;
      const { promise: pending, resolve: release } = createDeferredCore();
      let rejected = false;
      try {
        const result = withPluginRegistryPreparationScope(registry, () => {
          expect(isPluginRegistryPreparing(registry)).toBe(true);
          resource = new AsyncResource("plugin-preparation-retention");
          const finish = () => {
            expect(isPluginRegistryPreparing(registry)).toBe(true);
            if (rejects) {
              throw failure;
            }
            return "prepared";
          };
          return asynchronous ? pending.then(finish) : finish();
        });
        expect(isPluginRegistryPreparing(registry)).toBe(false);
        if (asynchronous) {
          expect(resource!.runInAsyncScope(() => isPluginRegistryPreparing(registry))).toBe(true);
        }
        release();
        expect(await result).toBe("prepared");
      } catch (error) {
        expect(error).toBe(failure);
        rejected = true;
      } finally {
        release();
      }
      expect(rejected).toBe(rejects);
      expect(resource!.runInAsyncScope(() => isPluginRegistryPreparing(registry))).toBe(false);
      return resource!;
    }
    const resource = await prepare();
    try {
      await expectCollected(...references);
    } finally {
      resource.emitDestroy();
    }
  },
);

it.each([
  [true, "retire"],
  [true, "activate"],
  [false, "retire"],
  [false, "activate"],
] as const)("revokes authority before listeners (scoped=%s, transition=%s)", (scoped, action) => {
  const { registry, record } = registryWithRecord(
    scoped ? loadPluginRegistryHandle({ onlyPluginIds: [] }) : undefined,
  );
  if (scoped) {
    expect(captureSignal(registry, undefined)).toBeUndefined();
  } else {
    markActive(registry);
  }
  const epoch = captureEpoch(registry);
  const { signal, authority } = withPluginRuntimeRegistryScope(registry, () => {
    const scopedRuntime = getPluginRuntimeGatewayRequestScope()?.pluginRegistry === registry;
    const options = { scopedRuntime };
    return {
      signal: captureSignal(registry, epoch, options)!,
      authority: captureAuthority(registry, undefined, scoped ? options : undefined)!,
    };
  });
  expect([signal?.aborted, authority()]).toEqual([false, true]);
  expect(isRecordActive(registry, record)).toBe(!scoped);
  if (scoped) {
    expect(captureEpoch(registry)).toBeUndefined();
    expect(captureSignal(registry, epoch)).toBeUndefined();
  }
  expect(captureSignal(registry, epoch, { scopedRuntime: true })).toBe(signal);
  const observations: unknown[] = [];
  signal.addEventListener("abort", () => {
    const nextEpoch = captureEpoch(registry);
    // Capture event-time registry, record, authority, old signal, and successor state.
    observations.push([
      epoch ? isEpochActive(registry, epoch) : false,
      isRecordActive(registry, record),
      authority(),
      captureSignal(registry, epoch),
      nextEpoch ? isEpochActive(registry, nextEpoch) : false,
      nextEpoch ? captureSignal(registry, nextEpoch)?.aborted : undefined,
    ]);
  });

  (action === "retire" ? markRetired : markActive)(registry);

  expect(signal.aborted).toBe(true);
  const active = action === "activate";
  expect(observations).toEqual([
    [false, active, false, undefined, active, active ? false : undefined],
  ]);
  expect(captureSignal(registry, epoch, { scopedRuntime: true })).toBeUndefined();
  markActive(registry);
  const next = captureActivation(registry);
  expect(next.epoch).not.toBe(epoch);
  expect([next.signal.aborted, signal.aborted, authority()]).toEqual([false, true, false]);
  expect(observations).toHaveLength(1);
});

it("keeps epoch identity opaque and rejects missing or mismatched activation signals", () => {
  const registry = createEmptyPluginRegistry();
  const other = createEmptyPluginRegistry();
  expect(captureSignal(registry, {})).toBeUndefined();
  expect(captureAuthority(registry)).toBeUndefined();
  const scopedAuthority = captureAuthority(registry, undefined, { scopedRuntime: true });
  expect(scopedAuthority?.()).toBe(true);
  markActive(registry);
  const { epoch, signal } = captureActivation(registry);
  expect(Object.isFrozen(epoch)).toBe(true);
  for (const property of ["abort", "controller", "signal"]) {
    expect(epoch).not.toHaveProperty(property);
  }
  expect(captureEpoch(registry)).toBe(epoch);
  expect(captureSignal(registry, epoch)).toBe(signal);
  expect(captureSignal(other, epoch)).toBeUndefined();
  expect(captureSignal(registry, { ...epoch })).toBeUndefined();
  expect(scopedAuthority?.()).toBe(false);
});

it("keeps exact-instance callbacks live across activation but never revives a retired replacement", async () => {
  const { registry: original, record: oldRecord, call: oldCall } = callableRegistry("old instance");
  const { registry: replacement, call: newCall } = callableRegistry("new instance");
  try {
    runtime.setActivePluginRegistry(original);
    const registryAuthority = captureAuthority(original)!;
    const recordAuthority = captureAuthority(original, oldRecord)!;
    runtime.setActivePluginRegistry(original);
    expect(registryAuthority()).toBe(false);
    expect(recordAuthority()).toBe(true);
    expect(oldCall()).toBe("old instance");
    runtime.setActivePluginRegistry(replacement);
    expect(recordAuthority()).toBe(false);
    expect(() => oldCall()).toThrow(/reloaded|disabled/);
    expect(newCall()).toBe("new instance");
    runtime.setActivePluginRegistry(original);
    expect(recordAuthority()).toBe(false);
    expect(() => oldCall()).toThrow(/reloaded|disabled/);
    expect(() => newCall()).toThrow(/reloaded|disabled/);
  } finally {
    await runtime.clearActivePluginRegistry();
    await Promise.all(
      [original, replacement].map((registry) => runtime.disposePluginRegistryInstances(registry)),
    );
  }
});

it("keeps borrowed checks until the owner covers both hook and policy registrations", () => {
  const { registry: lender, record } = registryWithRecord();
  record.turnHandover = true;
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(record);
  markPluginRecordBorrowed(registry, record);
  const { registry: next } = registryWithRecord();
  bindPluginRegistryGatewayOwner(registry, { current: () => next });
  for (const target of [registry, next]) {
    const owner = { pluginId: record.id, source: "fixture" };
    target.typedHooks.push({
      ...owner,
      hookName: "before_tool_call",
      registrationId: "guard",
      matcher: ["read"],
      handler: vi.fn(),
    });
    target.trustedToolPolicies.push({
      ...owner,
      policy: { id: "policy", description: "fixture", matcher: ["read"], evaluate: vi.fn() },
    });
  }
  withPluginRuntimeRegistryScope(registry, () => {
    const live = createLiveHookRegistryFacade();
    expect(live.typedHooks[0]).toBe(registry.typedHooks[0]);
    revokePluginRecord(lender, record);
    expect(live.typedHooks[0]).toBe(next.typedHooks[0]);
    expect(live.trustedToolPolicies?.[0]).toBe(next.trustedToolPolicies[0]);
    const [nextPolicy] = next.trustedToolPolicies;
    const [nextHook] = next.typedHooks;
    assert(nextPolicy);
    assert(nextHook);
    nextPolicy.policy.matcher = ["write"];
    expect(live.typedHooks[0]).toBe(registry.typedHooks[0]);
    nextPolicy.policy.matcher = ["read"];
    nextHook.registrationId = "different";
    expect(live.trustedToolPolicies?.[0]).toBe(registry.trustedToolPolicies[0]);
  });
});

it("consults the Gateway for borrowed records only and rechecks successor admission", () => {
  const { registry, record } = registryWithRecord();
  record.turnHandover = true;
  const { registry: published } = registryWithRecord();
  const current = vi.fn(() => published);
  bindPluginRegistryGatewayOwner(registry, { current });
  expect(resolveReplacedBorrowedRegistry(registry)).toBeNull();
  expect(current).not.toHaveBeenCalled();

  const lender = createEmptyPluginRegistry();
  const loan = createPluginRecord({ id: "guard", turnHandover: true });
  lender.plugins.push(loan);
  registry.plugins.push(loan);
  markPluginRecordBorrowed(registry, loan);
  revokePluginRecord(registry, record);
  expect(resolveReplacedBorrowedRegistry(registry)).toBeNull();
  revokePluginRecord(lender, loan);
  expect(resolveReplacedBorrowedRegistry(registry)).toBeNull();

  const replacement = createPluginRecord({ id: loan.id });
  const next = createEmptyPluginRegistry();
  next.plugins.push(replacement);
  current.mockReturnValue(next);
  expect(resolveReplacedBorrowedRegistry(registry)?.replaced).toEqual(new Set([loan.id]));
  revokePluginRecord(next, replacement);
  expect(resolveReplacedBorrowedRegistry(registry)).toBeNull();
});

it("does not retire a registry or sibling record when one record is revoked", () => {
  const { registry, record: first } = registryWithRecord();
  const sibling = createPluginRecord({ id: "sibling-owner" });
  registry.plugins.push(sibling);
  markActive(registry);
  const { epoch, signal } = captureActivation(registry);

  revokePluginRecord(registry, first);

  expect(isRecordActive(registry, first)).toBe(false);
  expect(isRecordActive(registry, sibling)).toBe(true);
  expect(isEpochActive(registry, epoch)).toBe(true);
  expect(signal.aborted).toBe(false);
});

it.each(["commit", "rollback"] as const)(
  "retires only the abandoned activation after staged %s",
  (action) => {
    const original = createEmptyPluginRegistry();
    const candidate = createEmptyPluginRegistry();
    runtime.setActivePluginRegistry(original);
    const first = captureActivation(original);
    const snapshot = runtime.captureActivePluginRegistrySnapshot();

    runtime.stageActivePluginRegistry(candidate, "candidate", "default");
    const second = captureActivation(candidate);
    expect(first.signal.aborted).toBe(false);

    if (action === "commit") {
      runtime.commitStagedPluginRegistry(original, candidate);
    } else {
      runtime.rollbackStagedPluginRegistry(snapshot);
    }

    expect(first.signal.aborted).toBe(action === "commit");
    expect(second.signal.aborted).toBe(action === "rollback");
    const retained = action === "commit" ? second : first;
    const current = captureActivation(action === "commit" ? candidate : original);
    expect(current.epoch).toBe(retained.epoch);
    expect(current.signal).toBe(retained.signal);
  },
);

it("lists only unpublished cached registries as retiring with their cache", async () => {
  const cache = createPluginCache();
  const published = callableRegistry("published");
  markActive(published.registry);
  const lazy = callableRegistry("lazy");
  getPluginLoaderCacheState(cache).set("published", published.registry);
  getPluginLoaderCacheState(cache).set("lazy", lazy.registry);
  try {
    expect(listPluginCacheRetiringRegistries(cache)).toEqual([lazy.registry]);
  } finally {
    await retirePluginCache(cache);
  }
  expect(published.call()).toBe("published");
});
