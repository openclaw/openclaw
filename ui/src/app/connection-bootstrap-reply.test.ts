import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.ts";
import { buildBrowserGatewayConnectPlan } from "../api/gateway-connect-plan.ts";
import {
  createRosterFixture,
  rosterResult,
} from "../lib/agents/roster-activity-store.test-support.ts";
import { loadModelCatalog } from "../lib/model-catalog-store.ts";
import { createConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import {
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
  stubGatewayStoreTestGlobals,
} from "./gateway-store.test-support.ts";

beforeEach(() => {
  vi.useFakeTimers();
  stubGatewayStoreTestGlobals();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function boot() {
  const coordinator = createConnectionBootstrapCoordinator();
  const target = { sessionKey: "agent:main:current", agentId: "main" };
  const { gateway, current } = createGatewayStoreTestStore({
    connectionBootstrap: coordinator,
    getModelCatalogTarget: () => target,
  });
  const pane = {};
  let turn: string | null | undefined;
  coordinator.setForegroundRoute(target.sessionKey);
  gateway.subscribe(({ client, phase }) => {
    coordinator.synchronize({ client, connected: phase === "connected" });
    coordinator.setForegroundPane(pane, {
      sessionKey: target.sessionKey,
      client,
      ready: true,
      replyRunId: () => turn,
    });
  });
  gateway.start();
  vi.stubGlobal("crypto", undefined);
  const client = current();
  const plan = (advertised = true) =>
    buildBrowserGatewayConnectPlan({
      opts: client.testOptions,
      nonce: "fixture",
      challengeTs: 1_800_000_000_000,
      generation: 1,
      serverCapabilities: advertised ? [GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT] : [],
      signal: new AbortController().signal,
      remoteIngress: false,
      pendingDeviceTokenRetry: false,
    });
  const accept = () => client.testOptions.onHello?.({ ...GATEWAY_STORE_TEST_HELLO });
  const close = () =>
    client.testOptions.onClose?.({ code: 1006, reason: "offline", willRetry: true });
  const queue = (task: () => Promise<void>, background = true) =>
    coordinator.run(task, task, { background });
  return {
    client,
    coordinator,
    target,
    gateway,
    pane,
    accept,
    close,
    plan,
    queue,
    pending(this: void, value: boolean, runId: string | null = "first-turn") {
      turn = value ? runId : undefined;
    },
  };
}

it.each([true, false])(
  "keeps the open turn ahead of reconnect reads (snapshot support: %s)",
  async (supported) => {
    const { plan, accept, close, queue, pending, target, coordinator, gateway, client, pane } =
      boot();
    expect((await plan(supported)).params.modelCatalog).toEqual(supported ? target : undefined);
    accept();
    close();
    pending(true);
    const offer = (await plan(supported)).params;
    expect(offer.modelCatalog).toBeUndefined();
    expect(offer.caps).not.toContain("model-catalog-snapshot");
    accept();
    const read = vi.fn(async () => {});
    const deferred = queue(read);
    const approval = vi.fn(async () => {});
    await queue(approval, false);
    expect(approval).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    client.request.mockResolvedValue({ models: [] });
    const picker = loadModelCatalog(client, target);
    expect(client.request.mock.calls.map(([method]) => method)).toContain("models.list");
    await picker;
    expect(read).not.toHaveBeenCalled();
    pending(false);
    coordinator.reconcileReply(pane);
    await deferred;
    expect(read).toHaveBeenCalledOnce();
    close();
    expect((await plan(supported)).params.modelCatalog).toEqual(supported ? target : undefined);
    gateway.stop();
  },
);

it("caps a warm turn once, without restarting the budget on activity", async () => {
  const { accept, close, queue, pending, coordinator, pane, gateway } = boot();
  accept();
  close();
  pending(true);
  accept();
  const read = vi.fn(async () => {});
  const deferred = queue(read);
  await vi.advanceTimersByTimeAsync(60_000);
  coordinator.reconcileReply(pane);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await deferred;
  expect(read).toHaveBeenCalledOnce();
  gateway.stop();
});

it("retires the old connection's work and releases current reads on navigation", async () => {
  const { accept, close, queue, pending, coordinator, gateway } = boot();
  accept();
  close();
  pending(true);
  accept();
  const old = vi.fn(async () => {});
  const first = queue(old);
  close();
  await first;
  expect(old).not.toHaveBeenCalled();
  accept();
  const current = vi.fn(async () => {});
  const second = queue(current);
  expect(current).not.toHaveBeenCalled();
  coordinator.setForegroundRoute(null);
  await second;
  expect(current).toHaveBeenCalledOnce();
  expect(old).not.toHaveBeenCalled();
  gateway.stop();
});

it("keeps the selected turn while recovery cannot yet read the outbox", async () => {
  const { accept, close, queue, pending, coordinator, pane, gateway } = boot();
  accept();
  close();
  pending(true);
  accept();
  pending(true, null);
  coordinator.reconcileReply(pane);
  const read = vi.fn(async () => {});
  const deferred = queue(read);
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).not.toHaveBeenCalled();
  pending(true);
  coordinator.reconcileReply(pane);
  expect(read).not.toHaveBeenCalled();
  pending(false);
  coordinator.reconcileReply(pane);
  await deferred;
  expect(read).toHaveBeenCalledOnce();
  gateway.stop();
});

it("does not extend priority to a replacement turn", async () => {
  const { accept, close, queue, pending, coordinator, pane, gateway } = boot();
  accept();
  close();
  pending(true);
  accept();
  const read = vi.fn(async () => {});
  const deferred = queue(read);
  pending(true, "another-turn");
  coordinator.reconcileReply(pane);
  expect(read).toHaveBeenCalledOnce();
  await deferred;
  gateway.stop();
});

it("keeps one total priority budget when the same turn reconnects again", async () => {
  const { accept, close, queue, pending, gateway } = boot();
  accept();
  close();
  pending(true);
  accept();
  const stale = vi.fn(async () => {});
  const previous = queue(stale);
  await vi.advanceTimersByTimeAsync(90_000);
  close();
  await previous;
  accept();
  const read = vi.fn(async () => {});
  const current = queue(read);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledOnce();
  expect(stale).not.toHaveBeenCalled();
  await current;
  close();
  accept();
  const later = vi.fn(async () => {});
  await queue(later);
  expect(later).toHaveBeenCalledOnce();
  gateway.stop();
});

it("keeps the original deadline after reconnecting through another unfinished conversation", async () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const client = {};
  const reconnect = (sessionKey: string) => {
    coordinator.synchronize({ client, connected: false });
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(
      {},
      { sessionKey, client, ready: true, replyRunId: () => "active" },
    );
    const waiting = coordinator.waitingForReply(client);
    coordinator.prioritizeReconnect(client);
    coordinator.synchronize({ client, connected: true });
    return waiting;
  };
  try {
    expect(reconnect("agent:main:a")).toBe(true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(reconnect("agent:main:b")).toBe(true);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(reconnect("agent:main:a")).toBe(true);
    const read = vi.fn(async () => {});
    const queued = coordinator.run("roster", read, { background: true });
    await vi.advanceTimersByTimeAsync(999);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledOnce();
    await queued;
    expect(reconnect("agent:main:a")).toBe(false);
    expect(reconnect("agent:main:b")).toBe(true);
  } finally {
    coordinator.reset();
  }
});

it("keeps a visible roster behind the answer without delaying manual refresh", async () => {
  const { accept, close, pending, coordinator, pane, gateway, client } = boot();
  accept();
  close();
  pending(true);
  accept();
  client.request.mockImplementation(async (method) =>
    method === "sessions.list" ? rosterResult("Warm") : { subscribed: true, groups: [] },
  );
  const f = createRosterFixture(client);
  const reads = vi.spyOn(f.sessions, "refreshList");
  const stop = f.store.subscribe(() => {});
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).not.toHaveBeenCalled();
    await f.store.refresh();
    expect(reads).toHaveBeenCalledOnce();
    pending(false);
    coordinator.reconcileReply(pane);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toHaveBeenCalledOnce();
  } finally {
    stop();
    f.sessions.dispose();
    gateway.stop();
  }
});
