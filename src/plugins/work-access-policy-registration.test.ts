import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runRetentionNodeScript } from "../../test/helpers/run-node-script.js";
import { stopWorkStartedBy } from "../gateway/chat-abort-stop-work.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { bindWorkAccessStopOwner } from "../gateway/work-access-stop-owner.js";
import {
  captureExecRequestCustody,
  captureExecRequestOwners,
  captureExecRequestProcessOwnership,
  readExecRequestOwners,
  retainExecRequestProcess,
  withExecRequestInvocation,
  withExecRequestTurn,
} from "../infra/exec-request-context.js";
import { createPluginRecord } from "./loader-records.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { createOwnedTestInstance } from "./plugin-instance.test-support.js";
import { createTestPluginRegistry } from "./registry-runtime.test-helpers.js";
import { bindGatewayContextResolver } from "./runtime/gateway-request-scope.js";
import type { PluginRuntime } from "./runtime/types.js";
import { bindPluginWorkAccessPolicy } from "./work-access-policy-registration.js";
import { createTestPluginWorkAccess } from "./work-access-policy.test-support.js";
import type { PluginWorkAccessLifetime } from "./work-access-policy.types.js";

it("bounds collected-lineage cleanup without losing live Stop owners", async ({ signal }) => {
  const result = await runRetentionNodeScript(
    {
      currentModuleUrl: import.meta.url,
      sourceWorkerName: "work-access-policy-registration.retention.test-support",
      distWorkerPath: "plugins/work-access-policy-registration.retention.test-support.js",
    },
    { cwd: fileURLToPath(new URL("../../", import.meta.url)), signal },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}, 30_000);

it("lets an admitted call attach during quiesce without admitting fresh calls", async () => {
  const host = createTestPluginWorkAccess("quiescing-resource-owner");
  let access!: PluginWorkAccessLifetime<{ resource: string }>;
  host.register<{ resource: string }>({
    version: 1,
    bindLifetime: (value) => {
      access = value;
    },
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const admitted = host.run(() =>
    host.instance.run(async () => {
      entered.resolve();
      await release.promise;
      return access.attach({ resource: "admitted" });
    }),
  );
  try {
    await entered.promise;
    host.instance.quiesce();
    expect(() => access.attach({ resource: "fresh" })).toThrow();
    release.resolve();
    const dependency = await admitted;
    dependency.assertActive();
    await host.close();
    expect(dependency.assertActive).toThrow();
    expect(() => access.attach({ resource: "retired" })).toThrow();
  } finally {
    release.resolve();
    await Promise.allSettled([admitted]);
    await host.close();
  }
});

it("retains exact resource dependencies through tool return and independent-service custody", async () => {
  const instance = createOwnedTestInstance("resource-owner");
  const context = {
    getRuntimeConfig: () => ({}),
    logGateway: { warn() {}, info() {} },
  } as unknown as GatewayRequestContext;
  bindWorkAccessStopOwner(context, (selection) => stopWorkStartedBy(context, selection));
  let access!: PluginWorkAccessLifetime<{ resource: string }>;
  bindPluginWorkAccessPolicy<{ resource: string }>(
    {
      version: 1,
      bindLifetime: (value) => {
        access = value;
      },
    },
    instance,
    () => context,
  );
  const settlement = Promise.withResolvers<void>();
  const identity = { runId: "original", sessionId: "physical-session" };
  const retained = await withExecRequestTurn({ identity }, async () => {
    const dependency = access.attach({ resource: "one" });
    const owners = captureExecRequestOwners(identity)!;
    const independent = captureExecRequestProcessOwnership(identity)(true).accessLossOwners!;
    retainExecRequestProcess(independent, settlement.promise);
    return { dependency, owners, independent };
  });
  const other = await withExecRequestTurn(
    { identity: { runId: "unrelated", sessionId: "physical-session" } },
    async () => access.attach({ resource: "two" }),
  );
  const stopping = access.stopLostAccess((facts) => facts.resource === "one", "access-reduced");
  expect(retained.dependency.signal.aborted).toBe(true);
  expect(retained.independent[0]!.signal.aborted).toBe(true);
  other.assertActive();
  settlement.resolve();
  await expect(stopping).resolves.toEqual({ status: "stopped" });
  await expect(
    access.stopLostAccess(() => {
      throw new Error("bad predicate");
    }, "access-removed"),
  ).resolves.toEqual({ status: "unconfirmed" });
  expect(other.signal.aborted).toBe(true);
  await instance.dispose();
  expect(() => access.attach({ resource: "new" })).toThrow();
});

it("keeps independent work bound to the resources present when it forked", async () => {
  const host = createTestPluginWorkAccess("forked-resource-owner");
  let access!: PluginWorkAccessLifetime<{ resource: string }>;
  host.register<{ resource: string }>({
    version: 1,
    bindLifetime: (value) => {
      access = value;
    },
  });
  const identity = {
    runId: "fork-parent-run",
    agentId: "main",
    sessionKey: "agent:main:group:fork-parent",
    sessionId: "fork-parent-session",
    storePath: path.resolve("fork-resource-sessions.json"),
  };
  const olderSettlement = Promise.withResolvers<void>();
  const newerSettlement = Promise.withResolvers<void>();
  let stopping: ReturnType<typeof access.stopLostAccess> | undefined;
  try {
    const retained = await withExecRequestTurn({ identity }, async () => {
      access.attach({ resource: "resource-a" });
      const owners = captureExecRequestOwners(identity)!;
      const older = captureExecRequestProcessOwnership(identity)(true).accessLossOwners!;
      retainExecRequestProcess(older, olderSettlement.promise);
      const olderSignal = AbortSignal.any(older.map((owner) => owner.signal));
      olderSignal.addEventListener("abort", () => olderSettlement.resolve(), { once: true });
      const parentDependency = access.attach({ resource: "resource-b" });
      const newer = captureExecRequestProcessOwnership(identity)(true).accessLossOwners!;
      retainExecRequestProcess(newer, newerSettlement.promise);
      const newerSignal = AbortSignal.any(newer.map((owner) => owner.signal));
      newerSignal.addEventListener("abort", () => newerSettlement.resolve(), { once: true });
      return { owners, parentDependency, olderSignal, newerSignal };
    });
    stopping = access.stopLostAccess((facts) => facts.resource === "resource-b", "access-reduced");
    expect.soft(retained.parentDependency.signal.aborted).toBe(true);
    expect.soft(retained.owners[0]!.signal.aborted).toBe(true);
    expect.soft(retained.newerSignal.aborted).toBe(true);
    expect.soft(retained.olderSignal.aborted).toBe(false);
    await expect(stopping).resolves.toEqual({ status: "stopped" });
    stopping = access.stopLostAccess((facts) => facts.resource === "resource-a", "access-removed");
    expect(retained.olderSignal.aborted).toBe(true);
    await expect(stopping).resolves.toEqual({ status: "stopped" });
  } finally {
    olderSettlement.resolve();
    newerSettlement.resolve();
    await stopping?.catch(() => {});
    await host.close();
  }
});

it("does not attribute a nested resource to its parent or older independent work", async () => {
  const host = createTestPluginWorkAccess("nested-resource-owner");
  let access!: PluginWorkAccessLifetime<{ resource: string }>;
  host.register<{ resource: string }>({
    version: 1,
    bindLifetime: (value) => {
      access = value;
    },
  });
  const parent = {
    runId: "parent-run",
    agentId: "main",
    sessionKey: "agent:main:group:parent",
    sessionId: "parent-session",
    storePath: path.resolve("nested-resource-sessions.json"),
  };
  const child = {
    ...parent,
    runId: "child-run",
    sessionKey: "agent:main:group:child",
    sessionId: "child-session",
  };
  const olderSettlement = Promise.withResolvers<void>();
  const childSettlement = Promise.withResolvers<void>();
  const releaseContinuation = Promise.withResolvers<void>();
  let continuation: Promise<void> | undefined;
  let stopping: ReturnType<typeof access.stopLostAccess> | undefined;
  try {
    await withExecRequestTurn({ identity: parent }, async () => {
      const parentDependency = access.attach({ resource: "parent-resource" });
      const parentOwners = captureExecRequestOwners(parent)!;
      const olderService = captureExecRequestProcessOwnership(parent)(true).accessLossOwners!;
      retainExecRequestProcess(olderService, olderSettlement.promise);
      const nested = await withExecRequestInvocation(child, undefined, async () => {
        const dependency = access.attach({ resource: "child-resource" });
        const owners = captureExecRequestOwners(child)!;
        const service = captureExecRequestProcessOwnership(child)(true).accessLossOwners!;
        retainExecRequestProcess(service, childSettlement.promise);
        return { dependency, owners, service, custody: captureExecRequestCustody(child)! };
      });
      const childOwner = nested.owners.find((owner) => owner.identity.runId === child.runId);
      expect(childOwner).toBeDefined();
      expect(nested.owners).toContain(parentOwners[0]);
      const eventIdentity = { ...child, runId: "child-event" };
      const entered = Promise.withResolvers<AbortSignal>();
      continuation = withExecRequestTurn(
        {
          identity: eventIdentity,
          owners: readExecRequestOwners(nested.custody),
          continues: true,
        },
        async () => {
          access.attach({ resource: "continued-resource" });
          const owners = captureExecRequestOwners(eventIdentity)!;
          entered.resolve(AbortSignal.any(owners.map((owner) => owner.signal)));
          await releaseContinuation.promise;
        },
      );
      const continued = await entered.promise;
      stopping = access.stopLostAccess(
        (facts) => facts.resource === "child-resource" || facts.resource === "continued-resource",
        "access-reduced",
      );
      expect.soft(nested.dependency.signal.aborted).toBe(true);
      expect.soft(childOwner?.signal.aborted).toBe(true);
      expect.soft(continued.aborted).toBe(true);
      expect.soft(AbortSignal.any(nested.service.map((owner) => owner.signal)).aborted).toBe(true);
      expect.soft(parentOwners[0]!.signal.aborted).toBe(false);
      expect.soft(() => parentDependency.assertActive()).not.toThrow();
      expect.soft(olderService.some((owner) => owner.signal.aborted)).toBe(false);
      olderSettlement.resolve();
      childSettlement.resolve();
      releaseContinuation.resolve();
      await expect(stopping).resolves.toEqual({ status: "stopped" });
      await continuation;
    });
  } finally {
    olderSettlement.resolve();
    childSettlement.resolve();
    releaseContinuation.resolve();
    await continuation?.catch(() => {});
    await stopping?.catch(() => {});
    await host.close();
  }
});

it("isolates registrations and preserves native signals through the plugin API", async () => {
  const context = {
    getRuntimeConfig: () => ({}),
    logGateway: { warn() {}, info() {} },
  } as unknown as GatewayRequestContext;
  bindWorkAccessStopOwner(context, (selection) => stopWorkStartedBy(context, selection));
  const runtime = {} as PluginRuntime;
  bindGatewayContextResolver(runtime, () => context);
  const builder = createTestPluginRegistry(runtime);
  const record = createPluginRecord({
    id: "resource-api",
    source: "resource-api-test",
    origin: "workspace",
    enabled: true,
    configSchema: false,
  });
  builder.registry.plugins.push(record);
  const api = builder.createApi(record, { config: {}, registrationMode: "full" });
  let first!: PluginWorkAccessLifetime<{ resource: string }>;
  let second!: PluginWorkAccessLifetime<{ resource: string }>;
  api.registerWorkAccessPolicy<{ resource: string }>({
    version: 1,
    bindLifetime: (value) => {
      first = value;
    },
  });
  api.registerWorkAccessPolicy<{ resource: string }>({
    version: 1,
    bindLifetime: (value) => {
      second = value;
    },
  });
  const left = await withExecRequestTurn({ identity: { runId: "left" } }, async () =>
    first.attach({ resource: "same" }),
  );
  const right = await withExecRequestTurn({ identity: { runId: "right" } }, async () =>
    second.attach({ resource: "same" }),
  );
  const composed = AbortSignal.any([left.signal, right.signal]);
  await expect(
    first.stopLostAccess(() => Reflect.get({}, "notBoolean"), "access-removed"),
  ).resolves.toEqual({ status: "unconfirmed" });
  expect(left.signal.aborted).toBe(true);
  expect(composed.aborted).toBe(true);
  right.assertActive();
  await getPluginInstance(record)?.dispose();
  expect(() => right.assertActive()).toThrow();
});
