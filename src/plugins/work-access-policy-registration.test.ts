import { expect, it } from "vitest";
import { stopWorkStartedBy } from "../gateway/chat-abort-stop-work.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { bindWorkAccessStopOwner } from "../gateway/work-access-stop-owner.js";
import {
  captureExecRequestOwners,
  forkExecRequestOwners,
  retainExecRequestProcess,
  withExecRequestTurn,
} from "../infra/exec-request-context.js";
import { createPluginRecord } from "./loader-records.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { createOwnedTestInstance } from "./plugin-instance.test-support.js";
import { createTestPluginRegistry } from "./registry-runtime.test-helpers.js";
import { bindGatewayContextResolver } from "./runtime/gateway-request-scope.js";
import type { PluginRuntime } from "./runtime/types.js";
import { bindPluginWorkAccessPolicy } from "./work-access-policy-registration.js";
import type { PluginWorkAccessLifetime } from "./work-access-policy.types.js";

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
    const independent = forkExecRequestOwners(owners)!;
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
