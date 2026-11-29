import assert from "node:assert/strict";
import { expect, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { waitForPluginRegistryRetirement } from "../plugins/runtime.js";
import {
  firstReloaded,
  heldWork,
  rejectWith,
} from "./server-plugin-reload.fixture-tools.test-support.js";
import {
  expectSiblingUnchanged,
  invokeReloadMethod,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";

type RecoveryFixture = Awaited<ReturnType<RecoveryFixtureFactory>>;

async function readResource(fixture: RecoveryFixture) {
  const respond = await invokeReloadMethod(fixture.registryOwner.registry, "first.resource");
  return respond.mock.calls[0]?.[1];
}

function expectServing(fixture: RecoveryFixture, instance = fixture.instance()) {
  expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
  expect(instance.run(() => "still serving")).toBe("still serving");
  fixture.expectServices({ firstStop: 0, siblingStop: 0 });
}

function resourceConfig(mode: string): OpenClawConfig {
  return { plugins: { allow: ["first", "sibling"], entries: { first: { config: { mode } } } } };
}

export async function verifyOverlapPublishesDuringAdmittedCall(
  createRecoveryFixture: RecoveryFixtureFactory,
  signal: AbortSignal,
) {
  const call = heldWork();
  const drain = heldWork();
  let registrations = 0;
  const options: NonNullable<Parameters<RecoveryFixtureFactory>[0]> & {
    generationOverlap: true;
  } = {
    generationOverlap: true,
    abortOnCandidateStart: false,
    registerFirst(api, record) {
      // Keep the same declaration when this regression is replayed with main's fixture.
      Object.assign(record, { generationOverlap: true });
      const generation = ++registrations;
      let serviceRunning = false;
      api.registerService({
        id: "admitted-call-service",
        start() {
          serviceRunning = true;
        },
        stop() {
          serviceRunning = false;
        },
      });
      api.registerGatewayMethod("first.admitted", async ({ respond }) => {
        if (generation === 1) {
          await call.run();
        }
        respond(true, { generation, serviceRunning });
      });
    },
  };
  const fixture = await createRecoveryFixture(options);
  const reportStatus = fixture.owner.setReloadStatus.bind(fixture.owner);
  const observation = vi.spyOn(fixture.owner, "setReloadStatus").mockImplementation((status) => {
    reportStatus(status);
    if (status?.phase === "reloading" && status.deadlineAtMs !== undefined) {
      drain.enter();
    }
  });
  const admitted = invokeReloadMethod(fixture.previousRegistry, "first.admitted");
  let reloading: ReturnType<typeof fixture.reload> | undefined;
  try {
    await withinTest(call.entered, signal);
    reloading = fixture.reload();
    expect(
      await withinTest(
        Promise.race([reloading.then(() => "published"), drain.entered.then(() => "draining")]),
        signal,
      ),
    ).toBe("published");
    expect(fixture.firstStop).not.toHaveBeenCalled();
    const current = await invokeReloadMethod(fixture.registryOwner.registry, "first.admitted");
    expect(current).toHaveBeenCalledWith(
      true,
      { generation: 2, serviceRunning: true },
      undefined,
      undefined,
    );
    call.release();
    expect(await withinTest(admitted, signal)).toHaveBeenCalledWith(
      true,
      { generation: 1, serviceRunning: true },
      undefined,
      undefined,
    );
    await withinTest(waitForPluginRegistryRetirement(fixture.previousRegistry), signal);
    expect(fixture.firstStop).toHaveBeenCalledOnce();
  } finally {
    call.release();
    observation.mockRestore();
    await Promise.allSettled([admitted, reloading]);
  }
}

export async function verifyExclusiveSuccessorKeepsOverlappingPredecessor(
  createRecoveryFixture: RecoveryFixtureFactory,
  signal: AbortSignal,
) {
  const disposed: number[] = [];
  let registrations = 0;
  const options: NonNullable<Parameters<RecoveryFixtureFactory>[0]> = {
    generationOverlap: true,
    abortOnCandidateStart: false,
    registerFirst(api) {
      const generation = ++registrations;
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(() => {
        disposed.push(generation);
      });
    },
  };
  const fixture = await createRecoveryFixture(options);
  const oldest = fixture.instance();
  const admitted = oldest.retainConsumer();
  try {
    await expect(withinTest(fixture.reload(), signal)).resolves.toMatchObject(firstReloaded);
    const middle = fixture.registryOwner.registry;
    expect(registrations).toBe(2);
    options.generationOverlap = false;
    await expect(withinTest(fixture.reload(), signal)).resolves.toMatchObject({
      runtime: { restartRequired: true, pluginIds: ["first"] },
    });
    expect(registrations).toBe(2);
    expect(fixture.registryOwner.registry).toBe(middle);
    expect(admitted.run(() => "oldest still admitted")).toBe("oldest still admitted");
    expect(disposed).toEqual([]);
    admitted.release();
    await withinTest(waitForPluginRegistryRetirement(fixture.previousRegistry), signal);
    expect(disposed).toEqual([1]);
    expect(fixture.registryOwner.registry).toBe(middle);
    expectSiblingUnchanged(fixture);
  } finally {
    admitted.release();
  }
}

export async function verifySharedResourceReplacement(
  createFixture: RecoveryFixtureFactory,
  cleanup: "gateway_stop" | "runtime-lifecycle",
) {
  const events: string[] = [];
  let shared: { closed: boolean; mode: unknown } | undefined;
  const fixture = await createFixture({
    config: resourceConfig("old"),
    abortOnCandidateStart: false,
    registerFirst(api) {
      const mode = api.config.plugins?.entries?.first?.config?.mode;
      assert(typeof mode === "string");
      events.push(`register:${mode}`);
      const borrowed = shared;
      const resource = borrowed ?? { closed: false, mode };
      shared = resource;
      api.registerGatewayMethod("first.resource", ({ respond }) => {
        if (resource.closed) {
          throw new Error("shared connection was closed by the previous registration");
        }
        respond(true, { mode: resource.mode });
      });
      // Published Lossless similarly borrows the owner's engine and returns before
      // registering lifecycle hooks when the same database path is already open.
      if (borrowed) {
        return;
      }
      const close = () => {
        events.push(`stop:${mode}`);
        resource.closed = true;
        shared = undefined;
      };
      if (cleanup === "gateway_stop") {
        api.on("gateway_stop", close);
      } else {
        api.lifecycle.registerRuntimeLifecycle({
          id: "shared-resource",
          cleanup({ reason }) {
            if (reason === "restart" || reason === "disable") {
              close();
            }
          },
        });
      }
    },
  });
  const sibling = fixture.previousRegistry.plugins.find((record) => record.id === "sibling");
  expect(await readResource(fixture)).toEqual({ mode: "old" });

  await expect(
    fixture.reload(resourceConfig("new"), ["first"], ["plugins.entries.first.config.mode"]),
  ).resolves.toMatchObject({ runtime: { restartRequired: true, pluginIds: ["first"] } });

  expect(await readResource(fixture)).toEqual({ mode: "old" });
  expect(events).toEqual(["register:old"]);
  expectServing(fixture);
  expect(fixture.registryOwner.registry.plugins.find((record) => record.id === "sibling")).toBe(
    sibling,
  );
  expectSiblingUnchanged(fixture);
}

export async function verifyCandidateResourceCleanup(createFixture: RecoveryFixtureFactory) {
  const resources: Array<{ closed: boolean; flushed: boolean }> = [];
  const fixture = await createFixture({
    generationOverlap: true,
    abortOnCandidateStart: false,
    beforePublish: rejectWith(new Error("candidate publication refused")),
    registerFirst(api) {
      const resource = { closed: false, flushed: false };
      resources.push(resource);
      api.registerService({
        id: "resource-consumer",
        start() {},
        stop() {
          if (resource.closed) {
            throw new Error("cannot flush a closed connection");
          }
          resource.flushed = true;
        },
      });
      const close = () => {
        resource.closed = true;
      };
      api.on("gateway_stop", close);
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(close);
    },
  });

  await expect(fixture.reload()).rejects.toThrow("candidate publication refused");

  expect(resources).toEqual([
    { closed: false, flushed: false },
    { closed: true, flushed: true },
  ]);
  expect(fixture.firstStart).toHaveBeenCalledOnce();
  expectSiblingUnchanged(fixture);
}
