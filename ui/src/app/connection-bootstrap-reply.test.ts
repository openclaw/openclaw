import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.ts";
import { buildBrowserGatewayConnectPlan } from "../api/gateway-connect-plan.ts";
import {
  createRosterFixture,
  rosterResult,
} from "../lib/agents/roster-activity-store.test-support.ts";
import { loadModelCatalog } from "../lib/model-catalog-store.ts";
import {
  createConnectionBootstrapCoordinator,
  releasePendingReconnectReply,
} from "./connection-bootstrap.ts";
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
  const plan = (advertised = true, revisions = false) =>
    buildBrowserGatewayConnectPlan({
      opts: client.testOptions,
      nonce: "fixture",
      challengeTs: 1_800_000_000_000,
      generation: 1,
      serverCapabilities: [
        ...(advertised ? [GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT] : []),
        ...(revisions ? [GATEWAY_SERVER_CAPS.MODEL_CATALOG_REVISION] : []),
      ],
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

it("omits the catalog revision together with the snapshot during a foreground reconnect", async () => {
  const { plan, accept, close, pending, target, gateway } = boot();
  expect((await plan(true, true)).params).toMatchObject({
    modelCatalog: target,
    knownModelCatalogRevision: "",
  });
  accept();
  close();
  pending(true);
  const offer = (await plan(true, true)).params;
  expect(offer.caps).toContain("presence-on-demand");
  expect(offer.caps).not.toContain("model-catalog-snapshot");
  expect(offer).not.toHaveProperty("modelCatalog");
  expect(offer).not.toHaveProperty("knownModelCatalogRevision");
  gateway.stop();
});

it.each([true, false])(
  "requests presence only for a reconnect with a foreground turn (support: %s)",
  async (supported) => {
    const { plan, accept, close, pending, coordinator, gateway, client, pane } = boot();
    expect((await plan()).params.caps).not.toContain("presence-on-demand");
    accept();
    close();
    pending(true);
    const offer = (await plan()).params.caps;
    expect(offer).toContain("presence-on-demand");
    expect(offer).toContain("chat-cursor-commands-on-demand");
    expect(offer).toContain("chat-history-silent-reply");
    const presence = [{ instanceId: "peer", ts: 1 }];
    client.request.mockResolvedValue({ reset: true, version: 4, keys: ["peer"], presence });
    client.testOptions.onHello?.({
      ...GATEWAY_STORE_TEST_HELLO,
      features: { capabilities: supported ? ["presence-on-demand"] : [] },
    });
    expect(client.request).not.toHaveBeenCalledWith("system-presence", { snapshot: true });
    pending(false);
    coordinator.reconcileReply(pane);
    await vi.advanceTimersByTimeAsync(0);
    const requests = client.request.mock.calls.filter(([m]) => m === "system-presence");
    expect(requests).toHaveLength(supported ? 1 : 0);
    if (supported) {
      expect(gateway.readPresence?.()).toEqual(presence);
    }
    close();
    expect((await plan()).params.caps).not.toContain("presence-on-demand");
    gateway.stop();
  },
);

it("honors roster demand inside the connected notification", async () => {
  const { plan, accept, close, pending, coordinator, gateway, client } = boot();
  accept();
  close();
  pending(true);
  await plan();
  const peer = { instanceId: "online-peer", ts: 3 };
  client.request.mockResolvedValue({ reset: true, version: 4, keys: ["peer"], presence: [peer] });
  let requested = false;
  const stop = gateway.subscribe(({ phase }) => {
    if (phase === "connected" && !requested) {
      requested = true;
      gateway.requestPresence?.();
    }
  });
  try {
    client.testOptions.onHello?.({
      ...GATEWAY_STORE_TEST_HELLO,
      features: { capabilities: ["presence-on-demand"] },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway.readPresence?.()).toEqual([peer]);
    expect(coordinator.foregroundReady).toBe(false);
  } finally {
    stop();
    gateway.stop();
  }
});

it("loads the current roster on demand once without releasing the reply", async () => {
  const { plan, accept, close, pending, coordinator, gateway, client, pane } = boot();
  accept();
  close();
  pending(true);
  await plan();
  client.testOptions.onHello?.({
    ...GATEWAY_STORE_TEST_HELLO,
    features: { capabilities: ["presence-on-demand"] },
  });
  const peer = { instanceId: "new-peer", ts: 4 };
  client.request.mockResolvedValue({ reset: true, version: 5, keys: ["peer"], presence: [peer] });
  gateway.requestPresence?.();
  gateway.requestPresence?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(gateway.readPresence?.()).toEqual([peer]);
  expect(coordinator.foregroundReady).toBe(false);
  pending(false);
  coordinator.reconcileReply(pane);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.request.mock.calls.filter(([m]) => m === "system-presence")).toHaveLength(1);
  gateway.stop();
});

it("does not release an old presence hold onto a replacement", async () => {
  const { plan, accept, close, pending, gateway, client } = boot();
  accept();
  close();
  pending(true);
  await plan();
  client.testOptions.onHello?.({
    ...GATEWAY_STORE_TEST_HELLO,
    features: { capabilities: ["presence-on-demand"] },
  });
  close();
  pending(false);
  await plan();
  client.testOptions.onHello?.({
    ...GATEWAY_STORE_TEST_HELLO,
    features: { capabilities: ["presence-on-demand"] },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(client.request.mock.calls.filter(([m]) => m === "system-presence")).toHaveLength(0);
  gateway.stop();
});

it("keeps a terminal foreground turn held until its own rendered outcome", async () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const client = {};
  const pane = {};
  const host = {};
  const sessionKey = "agent:main:current";
  const runId = "foreground-run";
  try {
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(pane, {
      sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => runId,
    });
    coordinator.prioritizeReconnect(client);
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const deferred = coordinator.run("roster", read, { background: true });
    coordinator.completeReply([sessionKey], runId);
    releasePendingReconnectReply(client, {}, runId);
    releasePendingReconnectReply(client, host, "another-run");
    expect(read).not.toHaveBeenCalled();
    releasePendingReconnectReply(client, host, runId);
    await deferred;
    expect(read).toHaveBeenCalledOnce();
  } finally {
    coordinator.reset();
  }
});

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

it("reserves the reconnect window when a connected send outlives its initial hold", async () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const client = {};
  const host = {};
  const sessionKey = "agent:main:current";
  const pane = { sessionKey, client, ready: true, replyHost: host, replyRunId: () => "long-run" };
  const read = vi.fn(async () => {});
  const connect = () => {
    coordinator.synchronize({ client, connected: false });
    coordinator.setForegroundPane(host, pane);
    coordinator.prioritizeReconnect(client);
    coordinator.synchronize({ client, connected: true });
  };
  try {
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(host, pane);
    coordinator.synchronize({ client, connected: true });
    coordinator.prioritizeReconnect(client, { host, runId: "long-run" });
    void coordinator.run("connected", read, { background: true });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledOnce();
    connect();
    void coordinator.run("first", read, { background: true });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(read).toHaveBeenCalledOnce();
    connect();
    void coordinator.run("again", read, { background: true });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    coordinator.reset();
  }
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
