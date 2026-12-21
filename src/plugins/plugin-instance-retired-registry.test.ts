import { beforeEach, expect, it } from "vitest";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import { clearCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-state.js";
import { PluginInstanceUnavailableError } from "./plugin-instance-error.js";
import { PluginInstance } from "./plugin-instance.js";
import { PluginInvocationScope } from "./plugin-invocation-scope.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { adoptPluginRegistryRecords, markPluginRegistryRetired } from "./registry-lifecycle.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
  type PluginRuntimeGatewayRequestScope,
} from "./runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationScope } from "./runtime/generation-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";
import { createPluginRecord } from "./status.test-helpers.js";

beforeEach(() => {
  clearCurrentPluginMetadataSnapshot();
});

type Registry = ReturnType<typeof createEmptyPluginRegistry>;

function createRegistry(...plugins: ReturnType<typeof createPluginRecord>[]): Registry {
  return Object.assign(createEmptyPluginRegistry(), { plugins });
}

function observe() {
  return {
    registry: getPluginRuntimeGatewayRequestScope()?.pluginRegistry,
    generation: getPluginRuntimeGenerationRegistry(),
    snapshot: getCurrentPluginMetadataSnapshot(),
  };
}

function setup(id: string) {
  const record = createPluginRecord({ id });
  const active = createRegistry(record);
  const successor = createRegistry(record);
  const instance = new PluginInstance(id, { record, registry: active });
  adoptPluginRegistryRecords(active);
  return { active, successor, instance };
}

it("follows the adopted owner for a released scope view and a retired generation frame", () => {
  const { active, successor, instance } = setup("retired-scope-view");
  const callback = instance.wrap(observe);
  const scope = new PluginInvocationScope(active, [instance]);
  const view = scope.wrap(callback);
  scope.release();
  adoptPluginRegistryRecords(successor);
  markPluginRegistryRetired(active);

  expect(callback()).toEqual({ registry: successor, generation: undefined, snapshot: undefined });
  const seen = view();
  expect(seen).toEqual({ registry: successor, generation: undefined, snapshot: undefined });
  expect(seen.registry).toBe(successor);

  const snapshot = createPluginMetadataSnapshotFixture({ plugins: [{ id: "retired-scope-view" }] });
  withPluginRuntimeGenerationScope({ metadataSnapshot: snapshot, pluginRegistry: active }, () => {
    expect(callback()).toEqual({ registry: successor, generation: undefined, snapshot: undefined });
  });
});

it("drops a retired generation frame that does not contain the record", () => {
  const { active, successor, instance } = setup("retired-frame-without-record");
  const unrelated = createEmptyPluginRegistry();
  markPluginRegistryRetired(unrelated);
  adoptPluginRegistryRecords(successor);
  markPluginRegistryRetired(active);
  const snapshot = createPluginMetadataSnapshotFixture({ plugins: [{ id: "other-plugin" }] });

  withPluginRuntimeGenerationScope(
    { metadataSnapshot: snapshot, pluginRegistry: unrelated },
    () => {
      expect(instance.run(observe)).toEqual({
        registry: successor,
        generation: undefined,
        snapshot: undefined,
      });
    },
  );
});

it("keeps the exact Gateway caller when it drops the retired generation frame", () => {
  const { active, successor, instance } = setup("retired-frame-gateway-caller");
  const caller: PluginRuntimeGatewayRequestScope = {
    isWebchatConnect: () => false,
    revalidate: async () => {},
  };
  adoptPluginRegistryRecords(successor);
  markPluginRegistryRetired(active);
  const snapshot = createPluginMetadataSnapshotFixture();

  withPluginRuntimeGenerationScope({ metadataSnapshot: snapshot, pluginRegistry: active }, () =>
    withPluginRuntimeGatewayRequestScope(caller, () => {
      expect(instance.run(observe)).toEqual({
        registry: successor,
        generation: undefined,
        snapshot: undefined,
      });
      expect(getPluginRuntimeGatewayRequestScope()?.revalidate).toBe(caller.revalidate);
    }),
  );
});

it("keeps a retained consumer's exact registry and frame after retirement", () => {
  const { active, successor, instance } = setup("retired-registry-consumer");
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "retired-registry-consumer" }],
  });
  const consumer = instance.retainConsumer(undefined, active);
  try {
    adoptPluginRegistryRecords(successor);
    markPluginRegistryRetired(active);
    const observed = withPluginRuntimeGenerationScope(
      { metadataSnapshot: snapshot, pluginRegistry: active },
      () => consumer.run(observe),
    );
    expect(observed).toEqual({ registry: active, generation: active, snapshot });
  } finally {
    consumer.release();
  }
});

it("keeps an admitted call's registry and frame when it re-enters after retirement", async () => {
  const { active, successor, instance } = setup("retired-reentry");
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "retired-reentry" }],
  });
  let resumeAfterRetirement: () => void = () => {};
  const paused = new Promise<void>((resolve) => {
    resumeAfterRetirement = resolve;
  });
  const outer = withPluginRuntimeGenerationScope(
    { metadataSnapshot: snapshot, pluginRegistry: active },
    () =>
      instance.run(async () => {
        await paused;
        return instance.run(observe);
      }),
  );
  adoptPluginRegistryRecords(successor);
  markPluginRegistryRetired(active);
  resumeAfterRetirement();

  expect(await outer).toEqual({ registry: active, generation: active, snapshot });
});

it("keeps an unpinned retained consumer's registry and frame after retirement", () => {
  const { active, successor, instance } = setup("retired-registry-unpinned-consumer");
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "retired-registry-unpinned-consumer" }],
  });
  const consumer = instance.retainConsumer();
  try {
    adoptPluginRegistryRecords(successor);
    markPluginRegistryRetired(active);
    const observed = withPluginRuntimeGenerationScope(
      { metadataSnapshot: snapshot, pluginRegistry: active },
      () => consumer.run(observe),
    );
    expect(observed).toEqual({ registry: active, generation: active, snapshot });
  } finally {
    consumer.release();
  }
});

it("keeps a consumer cleanup call on its retired registry and frame", async () => {
  const { active, successor, instance } = setup("retired-registry-consumer-cleanup");
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "retired-registry-consumer-cleanup" }],
  });
  const consumer = instance.retainConsumer(undefined, active);
  adoptPluginRegistryRecords(successor);
  markPluginRegistryRetired(active);

  await withPluginRuntimeGenerationScope(
    { metadataSnapshot: snapshot, pluginRegistry: active },
    () =>
      consumer.close(() => {
        expect(observe()).toEqual({ registry: active, generation: active, snapshot });
      }),
  );
});

it("keeps an owner disposal cleanup on its retired registry and frame", async () => {
  const { active, successor, instance } = setup("retired-registry-owner-cleanup");
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "retired-registry-owner-cleanup" }],
  });
  let observed: ReturnType<typeof observe> | undefined;
  instance.lifecycle.onDispose(() => {
    observed = observe();
  });
  adoptPluginRegistryRecords(successor);
  markPluginRegistryRetired(active);

  await withPluginRuntimeGenerationScope(
    { metadataSnapshot: snapshot, pluginRegistry: active },
    () => instance.dispose(),
  );
  expect(observed).toEqual({ registry: active, generation: active, snapshot });
});

it("keeps an adopted but not retired pinned registry until it is retired", () => {
  const { active, successor, instance } = setup("adopted-not-retired");
  const callback = instance.wrap(observe);
  const scope = new PluginInvocationScope(active, [instance]);
  const view = scope.wrap(callback);
  scope.release();
  adoptPluginRegistryRecords(successor);

  expect(view()).toEqual({ registry: active, generation: undefined, snapshot: undefined });
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "adopted-not-retired" }],
  });
  withPluginRuntimeGenerationScope({ metadataSnapshot: snapshot, pluginRegistry: active }, () => {
    expect(callback()).toEqual({ registry: active, generation: active, snapshot });
  });

  markPluginRegistryRetired(active);
  expect(view()).toEqual({ registry: successor, generation: undefined, snapshot: undefined });
});

it("refuses late calls after quiesce instead of following adoption", () => {
  const { active, successor, instance } = setup("retired-registry-quiesced");
  const callback = instance.wrap(observe);
  const scope = new PluginInvocationScope(active, [instance]);
  const view = scope.wrap(callback);
  scope.release();
  adoptPluginRegistryRecords(successor);
  markPluginRegistryRetired(active);
  instance.quiesce();

  expect(() => callback()).toThrow(PluginInstanceUnavailableError);
  expect(() => view()).toThrow(PluginInstanceUnavailableError);
});
