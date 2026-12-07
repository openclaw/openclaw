import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SessionEventOptions,
  SessionEventTarget,
} from "../../auto-reply/reply/session-event-contract.js";
import { enqueueSessionEventForHost } from "../../auto-reply/reply/session-event-handoff.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  withPluginRuntimeGatewayRequestScope,
  withPluginRuntimePluginScope,
} from "./gateway-request-scope.js";
import { createRuntimeBase } from "./runtime-base.js";

const host = vi.hoisted(() => ({
  capture: vi.fn<(...args: unknown[]) => Promise<SessionEventTarget>>(),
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
    const expectedTarget = await captureTarget();
    expect(Object.isFrozen(expectedTarget)).toBe(true);
    expect(Object.keys(expectedTarget)).toEqual([]);
    const publicOptions = {
      ...address,
      contextKey: "plugin:notice",
      deliveryContext: { channel: "discord", to: "channel:123" },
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
      producerEventId: "plugin-event:forged",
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

  it("keeps a plugin notice occurrence stable after a lost acknowledgement", async () => {
    const expectedTarget = await captureTarget();
    const options = { ...address, expectedTarget, idempotencyKey: "child-result-1" };
    const enqueue = (pluginId: string, key = options.idempotencyKey) =>
      withPluginRuntimePluginScope({ pluginId }, () =>
        system().enqueueSessionEvent("Completed", { ...options, idempotencyKey: key }),
      );
    enqueue("fixture-owner");
    enqueue("fixture-owner");
    enqueue("another-plugin");
    enqueue("fixture-owner", "child-result-2");
    const ids = host.enqueue.mock.calls.map((call) => call[1].producerEventId);
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[0]).not.toBe("");
    expect(ids[1]).toBe(ids[0]);
    expect(new Set([ids[0], ids[2], ids[3]]).size).toBe(3);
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
