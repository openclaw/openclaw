import { expect, it, onTestFinished, vi } from "vitest";
import { findSourceImportBackedges } from "../../test/helpers/source-import-closure.js";
import type {
  SessionEventOptions,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-contract.js";
import { buildChannelInboundEventContext } from "../channels/inbound-event/context.js";
import { ingressMessage } from "../channels/message-access/host-ingress.test-support.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import {
  getGlobalPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "./hook-runner-global.js";
import { createMockPluginRegistry } from "./hooks.test-helpers.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import {
  markPluginRegistryActive,
  revokePluginRecord,
  withPluginRegistryPreparationScope,
} from "./registry-lifecycle.js";
import { createOwnershipRecord } from "./registry-ownership.test-support.js";
import { createRuntimeTestRegistry } from "./registry-runtime.test-helpers.js";
import { disposePluginRegistryInstances } from "./runtime.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  withPluginRuntimePluginScope,
} from "./runtime/gateway-request-scope.js";
import { createPluginRuntime } from "./runtime/index.js";
import type { ChannelInteractionBindingV1 } from "./runtime/runtime-session-events.js";

it("keeps plugin runtime snapshot readers independent of config IO and mutation facades", () => {
  expect(
    findSourceImportBackedges(
      [
        "src/plugins/registry-runtime.ts",
        "src/plugins/runtime/system-events.ts",
        "src/gateway/auth-policy.ts",
      ],
      ["src/config/config.ts", "src/config/io.ts", "src/config/mutate.ts"],
    ),
  ).toEqual([]);
});

const host = vi.hoisted(() => ({
  capture:
    vi.fn<
      typeof import("../auto-reply/reply/session-event-target.js").captureSessionEventTargetForHost
    >(),
  enqueue: vi.fn(),
}));
// mock-isolation: Exercise registry-owned system authority without reading sessions or starting model work.
vi.mock("../auto-reply/reply/session-event-handoff.js", () => ({
  enqueueSessionEventForHost: host.enqueue,
}));
// mock-isolation: Capture stays at its owning target boundary after lazy loading.
vi.mock("../auto-reply/reply/session-event-target.js", () => ({
  captureSessionEventTargetForHost: host.capture,
}));

function fixture(id = "event-owner", overrides?: Parameters<typeof createOwnershipRecord>[1]) {
  vi.clearAllMocks();
  const runtime = createPluginRuntime();
  const builder = createRuntimeTestRegistry(runtime);
  onTestFinished(async () => void (await disposePluginRegistryInstances(builder.registry)));
  const record = createOwnershipRecord(id, overrides);
  const api = builder.createApi(record, { config: {}, pluginConfig: {} });
  return { runtime, builder, record, api, system: api.runtime.system };
}

const target = { agentId: "main", sessionKey: "agent:main:main" };
it.each([
  { id: "slack", origin: "bundled", trustedOfficialInstall: false, supported: true },
  { id: "slack", origin: "global", trustedOfficialInstall: true, supported: true },
  { id: "slack", origin: "global", trustedOfficialInstall: false, supported: false },
  { id: "discord", origin: "bundled", trustedOfficialInstall: false, supported: false },
] as const)(
  "scopes interaction capture to the live channel owner ($id, $origin, trusted $trustedOfficialInstall)",
  async ({ id, origin, trustedOfficialInstall, supported }) => {
    const { api, builder, record, system } = fixture(id, { origin, trustedOfficialInstall });
    expect(system).not.toHaveProperty("captureChannelInteractionTargetV1");
    expect(system).not.toHaveProperty("canReportChannelInteractionRefusalV1");
    api.registerChannel({ plugin: createChannelTestPluginBase({ id }) });
    expect(api.runtime.system).not.toHaveProperty("captureChannelInteractionTargetV1");
    expect(api.runtime.system).not.toHaveProperty("canReportChannelInteractionRefusalV1");
    markPluginRegistryActive(builder.registry);
    const current: typeof system & Partial<ChannelInteractionBindingV1> = api.runtime.system;
    if (!supported) {
      expect(current).not.toHaveProperty("captureChannelInteractionTargetV1");
      expect(current).not.toHaveProperty("canReportChannelInteractionRefusalV1");
      return;
    }
    if (
      !current.captureChannelInteractionTargetV1 ||
      !current.canReportChannelInteractionRefusalV1
    ) {
      throw new Error("Registered channel is missing its interaction binding");
    }
    const capture = current.captureChannelInteractionTargetV1;
    const canReport = current.canReportChannelInteractionRefusalV1;
    const instance = getPluginInstance(record);
    if (!instance) {
      throw new Error("Missing registered instance");
    }
    const source = {
      context: buildChannelInboundEventContext(ingressMessage(id, target.sessionKey, "U1")),
      bindingPluginId: "room-owner",
      reauthorize: vi.fn(async () => {
        expect(instance.hasActiveCall).toBe(true);
        return { senderName: "Ada" };
      }),
    };
    const previous = getGlobalPluginRegistry();
    onTestFinished(() => {
      if (previous) {
        initializeGlobalHookRunner(previous);
      } else {
        resetGlobalHookRunner();
      }
    });
    const claim = vi.fn();
    const binding = { bindingPluginId: source.bindingPluginId };
    initializeGlobalHookRunner(createMockPluginRegistry([]));
    expect(instance.run(() => canReport(binding))).toBe(true);
    expect(
      withPluginRuntimePluginScope(
        {
          pluginId: id,
          pluginOrigin: origin,
          pluginTrustedOfficialInstall: trustedOfficialInstall,
        },
        () => canReport(binding),
      ),
    ).toBe(true);
    expect(withPluginRuntimePluginScope({ pluginId: "discord" }, () => canReport(binding))).toBe(
      false,
    );
    expect(
      withPluginRuntimePluginScope(
        { pluginId: "slack", pluginOrigin: "global", pluginTrustedOfficialInstall: false },
        () => canReport(binding),
      ),
    ).toBe(false);
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "inbound_claim", pluginId: source.bindingPluginId, handler: claim },
      ]),
    );
    expect(instance.run(() => canReport(binding))).toBe(false);
    expect(instance.run(() => canReport({ bindingPluginId: "other" }))).toBe(true);
    expect(claim).not.toHaveBeenCalled();
    expect(host.capture).not.toHaveBeenCalled();
    expect(host.enqueue).not.toHaveBeenCalled();
    host.capture.mockResolvedValueOnce({ ...target, sessionId: "original", generation: "process" });
    await instance.run(() => capture(target.agentId, target.sessionKey, source));
    expect(host.capture).toHaveBeenCalledExactlyOnceWith(target.agentId, target.sessionKey, {
      interaction: {
        context: source.context,
        bindingPluginId: "room-owner",
        reauthorize: expect.any(Function),
      },
      assertCurrent: expect.any(Function),
    });
    const captured = host.capture.mock.calls[0]?.[2];
    const retained = captured?.interaction;
    captured?.assertCurrent?.();
    expect(instance.hasActiveCall).toBe(false);
    await expect(retained?.reauthorize()).resolves.toEqual({ senderName: "Ada" });
    revokePluginRecord(builder.registry, record);
    expect(() => canReport(binding)).toThrow("runtime is no longer active");
    expect(() => captured?.assertCurrent?.()).toThrow("no longer active");
    await expect(async () => retained?.reauthorize()).rejects.toThrow("reloaded or disabled");
    expect(source.reauthorize).toHaveBeenCalledOnce();
    expect(() => capture(target.agentId, target.sessionKey, source)).toThrow(
      "runtime is no longer active",
    );
    expect(host.capture).toHaveBeenCalledOnce();
  },
);

async function pendingEvent(system: ReturnType<typeof fixture>["system"]) {
  system.enqueueSessionEvent("Completed", target);
  const forwarded = host.enqueue.mock.calls[0]?.[1] as SessionEventOptions;
  const pending = createDeferredCore<SessionEventTarget>();
  const started = createDeferredCore();
  host.capture.mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  const capture = system.captureSessionEventTarget(target.agentId, target.sessionKey);
  await started.promise;
  return async (error: string) => {
    pending.resolve({ sessionId: "original", generation: "process" });
    await expect(capture).rejects.toThrow(error);
    expect(() => forwarded.assertCurrent?.()).toThrow(error);
  };
}

it("revokes pending system operations and retained event effects with the plugin instance", async () => {
  const { builder, record, system } = fixture();
  const assertRevoked = await pendingEvent(system);
  const command = system.runCommandWithTimeout([process.execPath, "--version"], 1_000);
  revokePluginRecord(builder.registry, record);
  await expect(command).rejects.toThrow("runtime is no longer active");
  await assertRevoked("system owner is no longer active");
  expect(() => system.enqueueSessionEvent("Late", target)).toThrow("runtime is no longer active");
});

it.each(["context", "binding", "removed"] as const)(
  "retains the original Gateway owner after its %s changes",
  async (replacement) => {
    const { runtime, system } = fixture();
    let context = {} as GatewayRequestContext;
    bindGatewayContextResolver(runtime, () => context);
    const assertRevoked = await pendingEvent(system);
    if (replacement === "context") {
      context = {} as GatewayRequestContext;
    } else if (replacement === "binding") {
      bindGatewayContextResolver(runtime, () => context);
    } else {
      clearGatewayContextResolver(runtime);
    }
    await assertRevoked("Gateway owner is no longer active");
  },
);

it("does not let replacement preparation route system events", () => {
  const { builder, system } = fixture();
  withPluginRegistryPreparationScope(builder.registry, () => {
    expect(() => system.enqueueSessionEvent("Premature", target)).toThrow(
      "cannot route system events during replacement preparation",
    );
  });
  expect(host.enqueue).not.toHaveBeenCalled();
});
