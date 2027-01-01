import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
} from "./protocol-request.js";
import {
  GatewaySessionMessageSubscriptionCoordinator,
  type GatewaySessionMessageSubscriptionOptions,
} from "./session-subscriptions.js";
import { createClient, expectWire, expectWireCalls } from "./session-subscriptions.test-support.js";
import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "./timeouts.js";

describe("session narration subscription ownership", () => {
  it.each([
    { key: "agent:main:foo", firstAgent: undefined, secondAgent: "main", owners: 2 },
    { key: "agent:main:foo", firstAgent: "MAIN", secondAgent: "main", owners: 1 },
    { key: "global", firstAgent: "main", secondAgent: undefined, owners: 2 },
  ])(
    "retains independent wire ownership for $key ($firstAgent → $secondAgent)",
    async ({ key, firstAgent, secondAgent, owners }) => {
      const acknowledged = createDeferred();
      const { coordinator, request } = createClient(async (method) => {
        if (method === "sessions.messages.subscribe") {
          await acknowledged.promise;
          return { key, agentId: "main" };
        }
        return {};
      });
      const first = coordinator.acquire(key, { agentId: firstAgent });
      const second = coordinator.acquire(key, { agentId: secondAgent, mode: "narration" });
      expect(request).toHaveBeenCalledTimes(owners);
      const ids = request.mock.calls.map(([, params]) => params.subscriptionId);
      expect(new Set(ids).size).toBe(owners);
      expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
      acknowledged.resolve();
      const [foreground, narration] = await Promise.all([first, second]);
      await coordinator.release(foreground);
      expect(request.mock.lastCall?.[0]).toBe(
        owners === 1 ? "sessions.messages.subscribe" : "sessions.messages.unsubscribe",
      );
      expect(request.mock.lastCall?.[1].subscriptionId).toBe(ids[0]);
      if (owners === 1) {
        expect(request.mock.lastCall?.[1].mode).toBe("narration");
      }
      await coordinator.release(narration);
      expect(request.mock.lastCall?.[0]).toBe("sessions.messages.unsubscribe");
      expect(request.mock.lastCall?.[1].subscriptionId).toBe(ids.at(-1));
    },
  );

  it("keeps an implicit global owner separate from another agent's acknowledged global alias", async () => {
    const { coordinator, request } = createClient(async (_method, params) => ({
      key: "global",
      agentId: params.key === "agent:research:main" ? "research" : "main",
    }));
    const research = await coordinator.acquire("agent:research:main");
    const main = await coordinator.acquire("global", { mode: "narration" });
    expectWireCalls(request, "subscribe", [
      { key: "agent:research:main" },
      { key: "global", mode: "narration" },
    ]);
    await coordinator.release(main);
    await coordinator.release(research);
    expectWireCalls(request, "unsubscribe", [
      { key: "global", agentId: "main" },
      { key: "global", agentId: "research" },
    ]);
  });

  it("does not reuse a qualified observer for a conflicting explicit agent", async () => {
    const { coordinator, request } = createClient(async (_method, params) => {
      if (params.agentId === "other") {
        throw new Error("agent does not match session key agent");
      }
      return { key: "agent:main:foo", agentId: "main" };
    });
    const foreground = await coordinator.acquire("agent:main:foo");
    await expect(
      coordinator.acquire("agent:main:foo", { agentId: "other", mode: "narration" }),
    ).rejects.toThrow("does not match");
    await coordinator.release(foreground);
    expectWire(request, "unsubscribe", { key: "agent:main:foo" });
  });

  it("uses distinct stable IDs for raw and literal global sessions across coordinators", async () => {
    const { client, request } = createClient(async (_method, params) => ({
      key: params.key,
      agentId: "main",
    }));
    const first = new GatewaySessionMessageSubscriptionCoordinator(client);
    const second = new GatewaySessionMessageSubscriptionCoordinator({
      request: client.request.bind(client),
    });
    const foreground = await first.acquire("global", { agentId: "main" });
    const narration = await first.acquire("agent:main:global", { mode: "narration" });
    const independent = await second.acquire("global", { agentId: "main", mode: "narration" });
    const ids = request.mock.calls.map(([, params]) => params.subscriptionId);
    expect(new Set(ids).size).toBe(3);
    await first.release(narration);
    expect(request.mock.lastCall?.[1].subscriptionId).toBe(ids[1]);
    await second.release(independent);
    expect(request.mock.lastCall?.[1].subscriptionId).toBe(ids[2]);
    await first.release(foreground);
    expect(request.mock.lastCall?.[1].subscriptionId).toBe(ids[0]);
  });

  it("retains acquisition intent when the caller mutates options before acknowledgment", async () => {
    const acknowledged = createDeferred<unknown>();
    const { coordinator, request } = createClient();
    request.mockImplementationOnce(async () => acknowledged.promise);
    const options: GatewaySessionMessageSubscriptionOptions = {};
    const pending = coordinator.acquire("main", options);
    options.mode = "narration";
    options.includeApprovals = true;
    acknowledged.resolve({ key: "main" });
    const foreground = await pending;
    expect(foreground).toEqual({ key: "main", agentId: null });
    expect(request).toHaveBeenCalledOnce();
    expectWire(request, "subscribe");

    const narration = await coordinator.acquire("main", { mode: "narration" });
    await coordinator.release(foreground);
    expectWire(request, "subscribe", { mode: "narration" });
    await coordinator.release(narration);
    expectWire(request, "unsubscribe");
  });

  it.each([false, true])(
    "keeps full streams until the last foreground owner releases (narration first: %s)",
    async (narrationFirst) => {
      const { coordinator, request } = createClient();
      const narration = narrationFirst
        ? await coordinator.acquire("main", { mode: "narration" })
        : null;
      if (narrationFirst) {
        expectWire(request, "subscribe", { mode: "narration" });
      }
      const foreground = await coordinator.acquire("main", { includeApprovals: true });
      const background = narration ?? (await coordinator.acquire("main", { mode: "narration" }));
      const secondForeground = await coordinator.acquire("main");
      expectWire(request, "subscribe", { includeApprovals: true });
      const fullRequests = request.mock.calls.length;
      await coordinator.release(foreground);
      expect(request).toHaveBeenCalledTimes(fullRequests);
      await coordinator.release(secondForeground);
      expectWire(request, "subscribe", { mode: "narration", includeApprovals: true });
      await coordinator.release(background);
      expectWire(request, "unsubscribe");
    },
  );

  it.each([false, true])(
    "settles an in-flight foreground acquire before releasing the last full owner (reject: %s)",
    async (reject) => {
      const approval = createDeferred<unknown>();
      const requested = createDeferred();
      const { coordinator, request } = createClient(async (_method, params) => {
        if (params.includeApprovals) {
          requested.resolve();
          return approval.promise;
        }
        return { key: params.key };
      });
      const foreground = await coordinator.acquire("main");
      const narration = await coordinator.acquire("main", { mode: "narration" });
      const nextForeground = coordinator.acquire("main", { includeApprovals: true });
      const outcome = nextForeground.then(
        (handle) => handle,
        () => null,
      );
      await requested.promise;
      const released = coordinator.release(foreground);
      expect(request).toHaveBeenCalledTimes(2);
      if (reject) {
        approval.reject(new Error("approval replay unavailable"));
      } else {
        approval.resolve({ key: "main", approvalReplay: { approvals: [] } });
      }
      const next = await outcome;
      await released;
      if (next) {
        expect(request).toHaveBeenCalledTimes(2);
        await coordinator.release(next);
      }
      expect(request.mock.lastCall?.[1].mode).toBe("narration");
      await coordinator.release(narration);
      expectWire(request, "unsubscribe");
    },
  );

  it("serializes narration approval replay before acknowledging a full-stream upgrade", async () => {
    const approval = createDeferred<unknown>();
    const requested = createDeferred();
    let holdReplay = true;
    let wireMode: unknown;
    let wireApprovals = false;
    const { coordinator } = createClient(async (_method, params) => {
      if (params.includeApprovals && holdReplay) {
        holdReplay = false;
        requested.resolve();
        await approval.promise;
      }
      wireMode = params.mode;
      wireApprovals = params.includeApprovals === true;
      return { key: params.key, approvalReplay: { approvals: [] } };
    });
    const narration = await coordinator.acquire("main", { mode: "narration" });
    const approvalNarration = coordinator.acquire("main", {
      mode: "narration",
      includeApprovals: true,
    });
    await requested.promise;
    const foreground = coordinator.acquire("main");
    approval.resolve({});
    const [approvalOwner, fullOwner] = await Promise.all([approvalNarration, foreground]);
    expect(wireMode).toBeUndefined();
    expect(wireApprovals).toBe(true);
    await coordinator.release(fullOwner);
    expect(wireMode).toBe("narration");
    expect(wireApprovals).toBe(true);
    await coordinator.release(narration);
    await coordinator.release(approvalOwner);
  });

  it.each([
    { owned: true, requestSent: true, includeApprovals: false },
    { owned: true, requestSent: true, includeApprovals: true },
    { owned: true, requestSent: false, includeApprovals: false },
    { owned: false, requestSent: true, includeApprovals: false },
    { owned: false, requestSent: true, includeApprovals: true },
  ])(
    "restores sidebar observation after a history upgrade timeout only when opted in (%j)",
    async ({ owned, requestSent, includeApprovals }) => {
      const observers = new Map<unknown, { mode: unknown; liveOutput: boolean }>();
      const timeout = new GatewayProtocolRequestTimeoutError({
        method: "sessions.messages.subscribe",
        timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
        requestSent,
      });
      const { coordinator, request } = createClient(async (method, params) => {
        if (method === "sessions.messages.unsubscribe") {
          observers.delete(params.subscriptionId);
          return {};
        }
        if (!params.initialHistory || requestSent) {
          observers.set(params.subscriptionId, {
            mode: params.mode,
            liveOutput: params.includeLiveToolOutput === true,
          });
        }
        if (params.initialHistory) {
          throw timeout;
        }
        return { key: params.key };
      });
      const sidebar = await coordinator.acquire("main", {
        mode: "narration",
        includeApprovals: true,
      });
      const subscriptionId = request.mock.calls[0]?.[1].subscriptionId;
      let cleanup: Promise<void> | undefined;
      const releaseOnTimeout = vi.fn((run: () => Promise<void>) => {
        cleanup = run();
        return cleanup;
      });
      await expect(
        coordinator.acquire("main", {
          initialHistory: { limit: 20 },
          includeApprovals,
          includeLiveToolOutput: true,
          ...(owned ? { releaseOnTimeout } : {}),
        }),
      ).rejects.toBe(timeout);
      await cleanup;
      expect([...observers]).toEqual([
        [
          subscriptionId,
          {
            mode: owned || !requestSent ? "narration" : undefined,
            liveOutput: !owned && requestSent,
          },
        ],
      ]);
      expect(releaseOnTimeout).toHaveBeenCalledTimes(owned && requestSent ? 1 : 0);
      expectWireCalls(request, "subscribe", [
        { mode: "narration", includeApprovals: true },
        {
          initialHistory: { limit: 20 },
          includeApprovals: true,
          includeLiveToolOutput: true,
        },
        ...(owned && requestSent ? [{ mode: "narration", includeApprovals: true }] : []),
      ]);
      const count = request.mock.calls.length;
      const peer = await coordinator.acquire("main", { mode: "narration" });
      await coordinator.release(peer);
      expect(request).toHaveBeenCalledTimes(count);
      expect(observers.size).toBe(1);
      await coordinator.release(sidebar);
      expect(observers.size).toBe(0);
      expectWireCalls(request, "unsubscribe", [{}]);
      expect(
        request.mock.calls.every(([, params]) => params.subscriptionId === subscriptionId),
      ).toBe(true);
    },
  );

  it.each([
    { outcome: "sent", owned: true, recovery: "reopen" },
    { outcome: "unsent", owned: true, recovery: "reopen" },
    { outcome: "rejected", owned: true, recovery: "reopen" },
    { outcome: "acknowledged", owned: true, recovery: "reopen" },
    { outcome: "sent", owned: false, recovery: "reopen" },
    { outcome: "sent", owned: true, recovery: "sidebar-release" },
    { outcome: "sent", owned: true, recovery: "sidebar-retry" },
    { outcome: "sent", owned: true, recovery: "pending-sidebar-release" },
    { outcome: "sent", owned: true, recovery: "retry-release" },
    { outcome: "sent", owned: true, recovery: "successive-reopen" },
    { outcome: "sent", owned: true, recovery: "successive-first-retry" },
    { outcome: "sent", owned: true, recovery: "successive-second-retry" },
  ] as const)(
    "reconciles a late history lease's downgrade during recovery (%j)",
    async ({ outcome, owned, recovery }) => {
      const successive = recovery.startsWith("successive-");
      const retryAbandoned =
        recovery === "successive-first-retry" || recovery === "successive-second-retry";
      const history = createDeferred();
      const historySent = createDeferred();
      const readmission = createDeferred();
      const readmissionSent = createDeferred();
      const observers = new Map<unknown, Record<string, unknown>>();
      const failure =
        outcome === "rejected"
          ? new GatewayProtocolRequestError({ retryable: true })
          : new GatewayProtocolRequestTimeoutError({
              method: "sessions.messages.subscribe",
              timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
              requestSent: outcome === "sent",
            });
      let downgrading = false;
      let reopening = false;
      let rejectReadmission = recovery === "retry-release" || retryAbandoned;
      const readmissionFailure = new GatewayProtocolRequestError({ retryable: true });
      const cleanupFailure = new GatewayProtocolRequestError({ retryable: true });
      const cleanupRetries =
        recovery === "sidebar-retry" || recovery === "pending-sidebar-release" || retryAbandoned
          ? 2
          : 0;
      let cleanupFailures = cleanupRetries;
      const { coordinator, request } = createClient(async (method, params) => {
        if (method === "sessions.messages.unsubscribe") {
          if (cleanupFailures > 0) {
            cleanupFailures--;
            throw cleanupFailure;
          }
          observers.delete(params.subscriptionId);
          return {};
        }
        if (downgrading && (outcome === "unsent" || outcome === "rejected")) {
          throw failure;
        }
        if (reopening && rejectReadmission) {
          rejectReadmission = false;
          throw readmissionFailure;
        }
        observers.set(params.subscriptionId, {
          mode: params.mode,
          includeApprovals: params.includeApprovals,
          includeLiveToolOutput: params.includeLiveToolOutput,
        });
        if (params.initialHistory) {
          historySent.resolve();
          await history.promise;
        } else if (downgrading && outcome === "sent") {
          throw failure;
        } else if (reopening) {
          readmissionSent.resolve();
          await readmission.promise;
        }
        return { key: params.key };
      });
      const sidebar = await coordinator.acquire("main", {
        mode: successive ? undefined : "narration",
        includeApprovals: true,
        ...(successive ? { releaseOnTimeout: (run: () => Promise<void>) => run() } : {}),
      });
      const opening = coordinator.acquire("main", {
        initialHistory: { limit: 20 },
        includeLiveToolOutput: true,
        ...(owned ? { releaseOnTimeout: (run: () => Promise<void>) => run() } : {}),
      });
      await historySent.promise;
      const leaving = opening.then((handle) => {
        downgrading = true;
        return coordinator.release(handle);
      });
      history.resolve();
      if (outcome === "acknowledged") {
        await leaving;
      } else {
        await expect(leaving).rejects.toBe(failure);
      }
      const subscriptionId = request.mock.calls[0]?.[1].subscriptionId;
      const downgradeApplied = outcome === "sent" || outcome === "acknowledged";
      expect([...observers]).toEqual([
        [
          subscriptionId,
          {
            mode: downgradeApplied && !successive ? "narration" : undefined,
            includeApprovals: true,
            includeLiveToolOutput: downgradeApplied ? undefined : true,
          },
        ],
      ]);
      expect(request).toHaveBeenCalledTimes(3);
      downgrading = false;
      if (successive) {
        const unsubscribeFailure = new GatewayProtocolRequestTimeoutError({
          method: "sessions.messages.unsubscribe",
          timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
          requestSent: true,
        });
        request.mockRejectedValueOnce(unsubscribeFailure);
        await expect(coordinator.release(sidebar)).rejects.toBe(unsubscribeFailure);
        expect(request).toHaveBeenCalledTimes(4);
        expectWire(request, "unsubscribe", {});
        expect(observers.size).toBe(1);
      }
      if (
        recovery === "sidebar-release" ||
        recovery === "sidebar-retry" ||
        recovery === "pending-sidebar-release" ||
        retryAbandoned
      ) {
        const retryOwner = recovery === "successive-first-retry" ? await opening : sidebar;
        if (retryAbandoned) {
          reopening = true;
          await expect(coordinator.acquire("main", { mode: "narration" })).rejects.toBe(
            readmissionFailure,
          );
          expectWire(request, "subscribe", { mode: "narration" });
          reopening = false;
        }
        let closing: Promise<void> | undefined;
        if (recovery === "pending-sidebar-release") {
          reopening = true;
          const reopened = coordinator.acquire("main");
          const rejected = expect(reopened).rejects.toBe(readmissionFailure);
          await readmissionSent.promise;
          closing = coordinator.release(sidebar);
          expect(request).toHaveBeenCalledTimes(4);
          readmission.reject(readmissionFailure);
          await rejected;
          reopening = false;
        }
        for (let attempt = 0; attempt < cleanupRetries; attempt++) {
          await expect(closing ?? coordinator.release(retryOwner)).rejects.toBe(cleanupFailure);
          closing = undefined;
          expect(observers.size).toBe(1);
          expectWire(request, "unsubscribe", {});
        }
        await coordinator.release(retryOwner);
        expect(observers.size).toBe(0);
        const count = request.mock.calls.length;
        await coordinator.release(await opening);
        await coordinator.release(sidebar);
        expect(request).toHaveBeenCalledTimes(count);
      } else {
        reopening = true;
        if (recovery === "retry-release") {
          await expect(coordinator.acquire("main")).rejects.toBe(readmissionFailure);
          expect(request).toHaveBeenCalledTimes(4);
          reopening = false;
          await coordinator.release(await opening);
          expect(request).toHaveBeenCalledTimes(5);
          expectWire(request, "subscribe", { mode: "narration", includeApprovals: true });
          expect([...observers]).toEqual([
            [
              subscriptionId,
              { mode: "narration", includeApprovals: true, includeLiveToolOutput: undefined },
            ],
          ]);
          reopening = true;
        }
        const reopened = coordinator.acquire("main", successive ? { mode: "narration" } : {});
        const reconcile = outcome === "acknowledged" || (owned && outcome === "sent");
        if (reconcile) {
          const settled = vi.fn();
          void reopened.then(settled, () => {});
          await Promise.race([readmissionSent.promise, reopened]);
          expect(request).toHaveBeenCalledTimes(
            recovery === "retry-release" ? 6 : successive ? 5 : 4,
          );
          expect(settled).not.toHaveBeenCalled();
          expectWire(
            request,
            "subscribe",
            successive ? { mode: "narration" } : { includeApprovals: true },
          );
          expect([...observers]).toEqual([
            [
              subscriptionId,
              {
                mode: successive ? "narration" : undefined,
                includeApprovals: successive ? undefined : true,
                includeLiveToolOutput: undefined,
              },
            ],
          ]);
          readmission.resolve();
        } else {
          expect(request).toHaveBeenCalledTimes(3);
        }
        const foreground = await reopened;
        reopening = false;
        const count = request.mock.calls.length;
        await coordinator.release(await opening);
        if (successive) {
          await coordinator.release(sidebar);
          expect(request).toHaveBeenCalledTimes(count);
        }
        await coordinator.release(foreground);
        expect([...observers]).toEqual(
          successive
            ? []
            : [
                [
                  subscriptionId,
                  { mode: "narration", includeApprovals: true, includeLiveToolOutput: undefined },
                ],
              ],
        );
      }
      await coordinator.release(sidebar);
      expect(observers.size).toBe(0);
      expectWireCalls(
        request,
        "unsubscribe",
        Array.from({ length: cleanupRetries + 1 + Number(successive) }, () => ({})),
      );
      expect(
        request.mock.calls.every(([, params]) => params.subscriptionId === subscriptionId),
      ).toBe(true);
    },
  );

  it("retries a timed-out downgrade and drains overlapping releases without orphaning narration", async () => {
    const downgrade = createDeferred<unknown>();
    let holdDowngrade = false;
    const { coordinator, request } = createClient(async (_method, params) => {
      if (params.mode === "narration" && holdDowngrade) {
        holdDowngrade = false;
        return downgrade.promise;
      }
      return { key: params.key };
    });
    const foreground = await coordinator.acquire("main");
    const narration = await coordinator.acquire("main", { mode: "narration" });
    holdDowngrade = true;
    const firstRelease = coordinator.release(foreground);
    const failedRelease = expect(firstRelease).rejects.toBeInstanceOf(
      GatewayProtocolRequestTimeoutError,
    );
    downgrade.reject(
      new GatewayProtocolRequestTimeoutError({
        method: "sessions.messages.subscribe",
        timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
        requestSent: true,
      }),
    );
    await failedRelease;
    expectWire(request, "subscribe", { mode: "narration" });
    await Promise.all([coordinator.release(foreground), coordinator.release(narration)]);
    expectWire(request, "unsubscribe");
    const count = request.mock.calls.length;
    await coordinator.release(foreground);
    await coordinator.release(narration);
    expect(request).toHaveBeenCalledTimes(count);
    const subscriptionId = request.mock.calls[0]?.[1].subscriptionId;
    expect(request.mock.calls.every(([, params]) => params.subscriptionId === subscriptionId)).toBe(
      true,
    );
  });
});
