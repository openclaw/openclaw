import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type {
  SessionEventOptions,
  SessionEventTarget,
} from "../../auto-reply/reply/session-event-contract.js";
import { enqueueSessionEventForHost } from "../../auto-reply/reply/session-event-handoff.js";
import { buildChannelInboundEventContext } from "../../channels/inbound-event/context.js";
import { ingressMessage } from "../../channels/message-access/host-ingress.test-support.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import { createRuntimeBase } from "./runtime-base.js";
import { captureChannelInteractionTargetV1 } from "./runtime-session-events.js";

const host = vi.hoisted(() => ({
  capture:
    vi.fn<
      typeof import("../../auto-reply/reply/session-event-target.js").captureSessionEventTargetForHost
    >(),
  enqueue: vi.fn(),
}));
// mock-isolation: Verify the public adapter contract without admitting model work or reading live sessions.
vi.mock("../../auto-reply/reply/session-event-handoff.js", () => ({
  enqueueSessionEventForHost: host.enqueue,
}));
// mock-isolation: Keep target capture at its owning boundary.
vi.mock("../../auto-reply/reply/session-event-target.js", () => ({
  captureSessionEventTargetForHost: host.capture,
}));

const target: SessionEventTarget = {
  agentId: "main",
  sessionKey: "agent:main:main",
  sessionId: "original",
  generation: "process",
};
const address = { agentId: "main", sessionKey: "agent:main:main" };
const system = () => createRuntimeBase(enqueueSessionEventForHost).system;
const captureTarget = () => system().captureSessionEventTarget(address.agentId, address.sessionKey);
let active: boolean;
const inOwnerScope = <T>(run: () => T) =>
  withPluginRuntimeGatewayRequestScope(
    {
      isWebchatConnect: () => false,
      assertSystemOwnerCurrent: () => {
        if (!active) {
          throw new Error("retired owner");
        }
      },
    },
    run,
  );

beforeEach(() => {
  vi.clearAllMocks();
  active = true;
  host.capture.mockResolvedValue(target);
});

describe("plugin session-event boundary", () => {
  it("forwards only public fields and fixes the event source", async () => {
    expectTypeOf(system().captureSessionEventTarget).parameters.toEqualTypeOf<[string, string]>();
    expect(system()).not.toHaveProperty("captureChannelInteractionTargetV1");
    const expectedTarget = await captureTarget();
    expect(Object.isFrozen(expectedTarget)).toBe(true);
    expect(Object.keys(expectedTarget)).toEqual([]);
    const publicOptions = {
      ...address,
      contextKey: "plugin:notice",
      deliveryContext: { channel: "discord", to: "channel:123" },
      groupSpace: "guild-1",
      groupParentId: "parent-1",
      groupChannel: "#general",
      abortSignal: new AbortController().signal,
      createIfMissing: true as const,
    };
    const options = {
      ...publicOptions,
      expectedTarget,
      source: "cron",
      cfg: {},
      deps: {},
      scheduledAutomation: { assertCurrent: vi.fn() },
      onAdopted: vi.fn(),
      occurrences: [{ id: "forged" }],
      sourceTurnId: "plugin-event:forged",
      deliver: false,
    };
    const receipt = { id: "host-receipt" };
    host.enqueue.mockReturnValueOnce(receipt);
    expect(system().enqueueSessionEvent("Completed", options)).toBe(receipt);
    expect(host.enqueue).toHaveBeenCalledExactlyOnceWith("Completed", {
      ...publicOptions,
      expectedTarget: target,
      source: "plugin",
    });
  });

  it("refuses an interaction from a different producer before capturing a destination", async () => {
    const context = buildChannelInboundEventContext(
      ingressMessage("slack", address.sessionKey, "U1"),
    );
    let current = true;
    const owner = {
      id: "slack",
      origin: "bundled" as const,
      assertCurrent() {
        if (!current) {
          throw new Error("retired channel");
        }
      },
    };
    const capture = () =>
      captureChannelInteractionTargetV1(owner, address.agentId, address.sessionKey, {
        context,
        reauthorize: async () => ({}),
      });
    await expect(inOwnerScope(capture)).rejects.toThrow("channel interaction");
    await expect(
      withPluginRuntimeGatewayRequestScope(
        {
          isWebchatConnect: () => false,
          assertSystemOwnerCurrent: () => {},
          pluginId: "discord",
          pluginOrigin: "bundled",
        },
        capture,
      ),
    ).rejects.toThrow("channel interaction");
    expect(host.capture).not.toHaveBeenCalled();
    const registered = {
      isWebchatConnect: () => false,
      assertSystemOwnerCurrent: () => {},
      pluginId: "slack",
      pluginOrigin: "bundled" as const,
    };
    const expectedTarget = await withPluginRuntimeGatewayRequestScope(registered, capture);
    const assertCurrent = host.capture.mock.calls[0]?.[2]?.assertCurrent;
    expect(assertCurrent).toBeTypeOf("function");
    const enqueue = () =>
      system().enqueueSessionEvent("Interaction", { ...address, expectedTarget });
    expect(() => inOwnerScope(enqueue)).toThrow("channel interaction");
    expect(() =>
      withPluginRuntimeGatewayRequestScope({ ...registered, pluginOrigin: "global" }, enqueue),
    ).toThrow("channel interaction");
    current = false;
    expect(() => assertCurrent?.()).toThrow("retired channel");
    expect(() => withPluginRuntimeGatewayRequestScope(registered, enqueue)).toThrow(
      "retired channel",
    );
    expect(host.enqueue).not.toHaveBeenCalled();
  });

  it("pins the captured transcript even if another event followed a reset", async () => {
    const original = { ...target, lifecycleRevision: "first" };
    host.capture.mockResolvedValueOnce(original);
    const expectedTarget = await system().capturePinnedSessionEventTargetV1?.(
      address.agentId,
      address.sessionKey,
      "original",
    );
    expect(host.capture).toHaveBeenCalledWith(
      address.agentId,
      address.sessionKey,
      expect.objectContaining({ pinnedSessionId: "original" }),
    );
    original.sessionId = "replacement";
    original.lifecycleRevision = "second";
    const options = { ...address, expectedTarget };
    expect(() =>
      system().enqueueSessionEvent("Result", { ...options, createIfMissing: true }),
    ).toThrow("without creation");
    system().enqueueSessionEvent("Result", options);
    expect(host.enqueue).toHaveBeenCalledExactlyOnceWith(
      "Result",
      expect.objectContaining({
        transcriptPin: { sessionId: "original", lifecycleRevision: "first" },
      }),
    );
  });

  it("rejects internal presentation for an unbound event", () => {
    expect(() =>
      system().enqueueSessionEvent("Check result", { ...address, presentation: "internal" }),
    ).toThrow("captured existing session");
    expect(host.enqueue).not.toHaveBeenCalled();
  });

  it("redeems handles across runtime copies and rejects copied handles", async () => {
    const expectedTarget = await captureTarget();
    vi.resetModules();
    const { createRuntimeBase: createDuplicate } = await import("./runtime-base.js");
    createDuplicate(enqueueSessionEventForHost).system.enqueueSessionEvent("Completed", {
      ...address,
      expectedTarget,
    });
    expect(host.enqueue.mock.calls[0]?.[1].expectedTarget).toBe(target);
    host.enqueue.mockClear();
    for (const copied of [structuredClone(expectedTarget), { ...expectedTarget }]) {
      expect(() =>
        system().enqueueSessionEvent("Completed", { ...address, expectedTarget: copied }),
      ).toThrow("not captured by this runtime");
    }
    expect(host.enqueue).not.toHaveBeenCalled();
  });

  it("rejects capture when its owner retires during host preparation", async () => {
    const pending = createDeferredCore<SessionEventTarget>();
    const started = createDeferredCore();
    host.capture.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const capture = inOwnerScope(captureTarget);
    await started.promise;
    active = false;
    pending.resolve(target);
    await expect(capture).rejects.toThrow("retired owner");
  });

  it("keeps the admitted owner assertion on host event effects", () => {
    inOwnerScope(() => system().enqueueSessionEvent("Completed", address));
    const forwarded = host.enqueue.mock.calls[0]?.[1] as SessionEventOptions;
    active = false;
    expect(() => forwarded.assertCurrent?.()).toThrow("retired owner");
  });
});
