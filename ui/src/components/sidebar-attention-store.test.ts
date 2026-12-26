/* @vitest-environment jsdom */

import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../test/helpers/promise.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { ModelAuthStatusResult } from "../api/types.ts";
import { createAgentSelectionCapability } from "../app/agent-selection.ts";
import { createConnectionBootstrapCoordinator } from "../app/connection-bootstrap.ts";
import type { ApplicationContext } from "../app/context.ts";
import {
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
} from "../app/gateway-store.test-support.ts";
import { client as mockClient, createGatewayHarness } from "../app/overlays-access.test-support.ts";
import type { SidebarAttentionStore } from "../app/sidebar-attention-store.ts";
import { listStoredChatOutboxes } from "../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../lib/chat/outbox-store.ts";
import { readCronInventory } from "../lib/cron/inventory.ts";
import { invalidateModelAuthStatusRequests } from "../lib/model-auth-request-state.ts";
import {
  admitStoredChatComposerQueueItemResult,
  updateStoredChatComposerQueueItems,
} from "../pages/chat/composer-queue-persistence.ts";
import { gatewayRequestError } from "../test-helpers/gateway-errors.test-support.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { createUpdateRunFixture } from "../test-helpers/update-run.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import {
  deferredCronFailurePrefix,
  dismissSidebarAttention,
  loadDismissals,
  resolveSidebarAttentionKey,
} from "./sidebar-attention-dismissals.ts";
import { sidebarInboxTabCounts } from "./sidebar-attention-entries.ts";
import {
  createStore,
  cronPage,
  eventJob,
  inventoryRequest,
  startAuthenticatedStore,
  type CompactCronPage,
} from "./sidebar-attention-store.test-support.ts";
import { SidebarAttentionStoreOwner } from "./sidebar-attention-store.ts";
import { inboxMention } from "./sidebar-inbox.test-support.ts";

describe("sidebar attention source publication", () => {
  let store: SidebarAttentionStore | undefined;
  const pendingCleanup: (() => void)[] = [];
  const emptyAuth = (ts = 1): ModelAuthStatusResult => ({ ts, providers: [] });
  const missingAuth = (ts: number, displayName = "OpenAI"): ModelAuthStatusResult => ({
    ts,
    providers: [{ provider: "openai", displayName, status: "missing", profiles: [] }],
  });
  function pending<T>(fallback: T) {
    const result = deferred<T>();
    pendingCleanup.push(() => result.resolve(fallback));
    return result;
  }
  function gateway(request: Parameters<typeof mockClient>[0], authenticated = false) {
    const harness = createGatewayHarness(mockClient(request));
    if (authenticated) {
      harness.update({ selfUser: { id: "alice", name: "Alice" } });
    }
    return harness;
  }
  const modelAuthRequests = (request: ReturnType<typeof inventoryRequest>) =>
    request.mock.calls.filter(([name]) => name === "models.authStatus");
  const dismissalState = (harness: ReturnType<typeof createGatewayHarness>) =>
    loadDismissals(resolveSidebarAttentionKey(harness.gateway));
  function containsLabel(label: string) {
    expect(store?.entries).toEqual(expect.arrayContaining([expect.objectContaining({ label })]));
  }

  function activate(harness: ReturnType<typeof createGatewayHarness>) {
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner);
    return store;
  }
  function expectLabels(...labels: string[]) {
    expect(store?.entries).toMatchObject(labels.map((label) => ({ label })));
  }
  const waitLabels = (...labels: string[]) => waitForFast(() => expectLabels(...labels));
  function visibilityControl() {
    let state: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
    return (next: DocumentVisibilityState, notify = true) => {
      state = next;
      if (notify) {
        document.dispatchEvent(new Event("visibilitychange"));
      }
    };
  }
  function expectCalls(
    request: ReturnType<typeof inventoryRequest>,
    count: number,
    methods = ["cron.list"],
  ) {
    for (const method of methods) {
      const calls = request.mock.calls.filter(([name]) => name === method);
      expect(calls, method).toHaveLength(count);
    }
  }
  function repeatEvent(emit: () => void) {
    for (let index = 0; index < 20; index++) {
      emit();
    }
  }
  function settleRefresh() {
    return new Promise<void>((resolve) => {
      globalThis.setTimeout(resolve, 0);
    });
  }
  function respond(responses: Record<string, (params?: unknown) => unknown>) {
    return vi.fn(async (method: string, params?: unknown) => {
      const response = responses[method];
      if (!response) {
        throw new Error(`Unexpected request: ${method}`);
      }
      return response(params);
    });
  }

  afterEach(async () => {
    store?.dispose();
    store = undefined;
    pendingCleanup.splice(0).forEach((cleanup) => cleanup());
    if (vi.isFakeTimers()) {
      await vi.advanceTimersByTimeAsync(0);
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const healthSnapshot = (fields: Record<string, unknown> = {}) => ({
    ok: true,
    ts: Date.now(),
    durationMs: 4,
    channels: {},
    channelOrder: [],
    channelLabels: {},
    ...fields,
  });
  function runtimeGateway(
    read: () => unknown,
    role = "operator.admin",
    health: () => unknown = () => healthSnapshot(),
  ) {
    const request = respond({
      "system.info": read,
      health,
      "cron.list": () => cronPage(),
      "models.authStatus": () => emptyAuth(),
    });
    const harness = gateway(request, true);
    const connect = (
      scope = role,
      methods = ["system.info", "health", "sessions.create", "chat.send"],
    ) =>
      harness.update({
        phase: "connected",
        hello: {
          ...harness.gateway.snapshot.hello!,
          auth: { role: "operator", scopes: [scope] },
          features: { methods, events: ["health"] },
        },
      });
    connect();
    const attention = activate(harness);
    return { ...harness, connect, attention, request };
  }

  it("reports the running Node security patch once without an update and waits for a verified fix", async () => {
    let nodeVersion = "v26.15.0";
    const harness = runtimeGateway(() => ({ runtime: "node", nodeVersion }));
    await waitLabels("Gateway Node.js security patch");
    expect(harness.attention.entries[0]).toMatchObject({
      category: "system",
      requiresAction: true,
      dismissal: null,
      detail: "Running v26.15.0 · Recommended 26.15.1+",
      action: { canOpenChat: true, facts: [expect.stringContaining("26.15.1")] },
    });
    repeatEvent(() => harness.emitEvent("health", { ok: true }));
    harness.update({ sessionKey: "other" });
    await settleRefresh();
    expect(harness.request.mock.calls.filter(([name]) => name === "system.info")).toHaveLength(1);
    nodeVersion = "unknown";
    harness.connect();
    await settleRefresh();
    expectLabels("Gateway Node.js security patch");
    nodeVersion = "v26.15.1";
    harness.connect();
    await waitLabels();
  });

  it("defers hidden checks and keeps a known risk when a reconnect check fails", async () => {
    vi.useFakeTimers();
    const visibility = visibilityControl();
    visibility("hidden");
    const read = vi
      .fn()
      .mockResolvedValueOnce({ runtime: "node", nodeVersion: "v24.23.0" })
      .mockRejectedValueOnce(new Error("temporarily offline"))
      .mockResolvedValue({ runtime: "node", nodeVersion: "v24.24.0" });
    const harness = runtimeGateway(read);
    expect(read).not.toHaveBeenCalled();
    visibility("visible");
    await vi.advanceTimersByTimeAsync(0);
    expectLabels("Gateway Node.js security patch");
    harness.update({ phase: "reconnecting", hello: null });
    harness.connect("operator.admin", ["system.info"]);
    await vi.advanceTimersByTimeAsync(0);
    repeatEvent(() => harness.emitEvent("health", { ok: true }));
    expect(read).toHaveBeenCalledTimes(2);
    expect(harness.attention.entries[0]).toMatchObject({
      action: { canOpenChat: false },
      detail: expect.stringContaining("24.24.0"),
    });
    await vi.advanceTimersByTimeAsync(60_000);
    harness.emitEvent("health", { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(3);
    expectLabels();
  });

  it("isolates Gateway health by admin access and rejects late results after revocation", async () => {
    const late = pending({ runtime: "node", nodeVersion: "v24.23.0" });
    const harness = runtimeGateway(() => late.promise, "operator.read");
    await settleRefresh();
    expect(harness.request.mock.calls.some(([name]) => name === "system.info")).toBe(false);
    harness.connect("operator.admin");
    await waitForFast(() =>
      expect(harness.request.mock.calls.some(([name]) => name === "system.info")).toBe(true),
    );
    harness.connect("operator.read");
    late.resolve({ runtime: "node", nodeVersion: "v24.23.0" });
    harness.emitEvent("health", { plugins: { errors: [{ id: "plugin" }] } });
    await settleRefresh();
    expectLabels();
  });

  it("coalesces actionable plugin health events without relaying plugin errors and clears independently", async () => {
    const harness = runtimeGateway(() => ({ runtime: "node", nodeVersion: "v24.23.0" }));
    await waitLabels("Gateway Node.js security patch");
    repeatEvent(() =>
      harness.emitEvent("health", {
        plugins: { errors: [{ id: "plugin", error: "private diagnostics" }], unavailable: [] },
      }),
    );
    expect(sidebarInboxTabCounts(harness.attention.entries).system).toBe(2);
    expect(JSON.stringify(harness.attention.entries)).not.toContain("private diagnostics");
    for (const invalid of [
      {},
      healthSnapshot({ ts: 0 }),
      { ok: true, ts: 1 },
      healthSnapshot({ plugins: { errors: null } }),
    ]) {
      harness.emitEvent("health", invalid);
      expect(sidebarInboxTabCounts(harness.attention.entries).system).toBe(2);
    }
    harness.emitEvent("health", healthSnapshot());
    expectLabels("Gateway Node.js security patch");
    harness.connect("operator.read");
    expectLabels();
  });

  it.each(["bun", "unknown", undefined])(
    "never infers Node from the compatibility version (%s)",
    async (runtime) => {
      const read = vi.fn(() => ({ runtime, nodeVersion: "v26.12.1" }));
      runtimeGateway(read);
      await settleRefresh();
      expect(read).toHaveBeenCalledOnce();
      expectLabels();
    },
  );

  it("reads passive health on connection, deduplicates account signals and clears independently", async () => {
    const health = healthSnapshot({
      channels: {
        discord: {
          accounts: {
            one: { tokenStatus: "configured_unavailable" },
            two: { botTokenStatus: "configured_unavailable", lastError: "private credential" },
          },
        },
        telegram: { healthState: "ingress-unavailable", running: true },
        signal: {
          healthState: "not-running",
          lifecycle: "stopped",
          running: false,
          restartPending: false,
          reconnectAttempts: 10,
        },
      },
      configReload: { hotReloadStatus: "disabled" },
      eventLoop: { degraded: true, degradedSinceMs: 59_999 },
    });
    const harness = runtimeGateway(
      () => ({ runtime: "bun", nodeVersion: "v26.12.1" }),
      "operator.admin",
      () => health,
    );
    const kinds = () =>
      harness.attention.entries
        .flatMap((entry) => (entry.type === "attention" ? [entry.kind] : []))
        .toSorted();
    await waitForFast(() =>
      expect(kinds()).toEqual([
        "channelAuth",
        "channelIngress",
        "channelRecovery",
        "configWatcher",
      ]),
    );
    expect(
      harness.request.mock.calls
        .filter(([method]) => method === "health")
        .map(([, params]) => params),
    ).toEqual([{ probe: false }]);
    repeatEvent(() => harness.emitEvent("health", health));
    expect(kinds()).toHaveLength(4);
    harness.emitEvent(
      "health",
      healthSnapshot({
        channels: {
          discord: { probe: { timedOut: true } },
          telegram: { running: true },
          signal: { configured: false },
        },
      }),
    );
    expect(kinds()).toEqual(["channelAuth", "configWatcher"]);
    expect(JSON.stringify(harness.attention.entries)).not.toContain("private credential");
    harness.emitEvent(
      "health",
      healthSnapshot({
        channels: {
          discord: { running: true, tokenStatus: "available" },
          signal: { running: false, reconnectAttempts: 10, restartPending: true },
          telegram: { ingressUnavailable: true },
        },
        configReload: { hotReloadStatus: "active" },
        eventLoop: { degraded: true, degradedSinceMs: 60_000 },
      }),
    );
    expect(kinds()).toEqual(["channelIngress", "gatewayOverload"]);
    harness.emitEvent(
      "health",
      healthSnapshot({
        channels: {
          discord: { enabled: false, tokenStatus: "configured_unavailable" },
          telegram: { lifecycle: "recovering", ingressUnavailable: true },
          signal: {
            running: false,
            restartPending: false,
            reconnectAttempts: 2,
            healthState: "not-running",
          },
          slack: { lifecycle: "stopped", running: false, tokenStatus: "configured_unavailable" },
        },
        configReload: { hotReloadStatus: "off" },
        eventLoop: { degraded: false },
      }),
    );
    expectLabels();
  });

  it("prefers a live health event to the late passive read and ignores incomplete samples", async () => {
    const initial = pending(healthSnapshot());
    const harness = runtimeGateway(
      () => ({}),
      "operator.admin",
      () => initial.promise,
    );
    await settleRefresh();
    harness.emitEvent(
      "health",
      healthSnapshot({ eventLoop: { degraded: true, degradedSinceMs: 80_000 } }),
    );
    initial.resolve(healthSnapshot());
    await settleRefresh();
    harness.emitEvent("health", { ok: true, ts: 0, channels: {}, eventLoop: { degraded: false } });
    expectLabels("Gateway overload");
    harness.emitEvent("health", healthSnapshot({ eventLoop: { degraded: false } }));
    expectLabels();
  });

  it.each([true, false])(
    "uses health received while connecting in a hidden tab on return (complete: %s)",
    async (complete) => {
      const visibility = visibilityControl();
      visibility("hidden");
      const fallback = pending(healthSnapshot());
      const harness = runtimeGateway(
        () => ({}),
        "operator.admin",
        () => fallback.promise,
      );
      const overloaded = healthSnapshot({ eventLoop: { degraded: true, degradedSinceMs: 80_000 } });
      harness.emitEvent("health", complete ? overloaded : { ok: true });
      expectCalls(harness.request, 0, ["health", "system.info"]);
      visibility("visible");
      await settleRefresh();
      expectLabels(...(complete ? ["Gateway overload"] : []));
      expectCalls(harness.request, complete ? 0 : 1, ["health"]);
      expectCalls(harness.request, 1, ["system.info"]);
      fallback.resolve(overloaded);
      await settleRefresh();
      expectLabels("Gateway overload");
    },
  );

  it("samples only the state volume on visible ticks and waits for disk headroom before clearing", async () => {
    vi.useFakeTimers();
    const visibility = visibilityControl();
    const mib = 1024 ** 2;
    let diskAvailableBytes: number | undefined = 300 * mib;
    const read = vi.fn(() => ({
      diskTotalBytes: 64 * 1024 * mib,
      diskAvailableBytes,
      disks: [{ availableBytes: 0, totalBytes: 1024 * mib }],
    }));
    const harness = runtimeGateway(read);
    await vi.advanceTimersByTimeAsync(0);
    expectLabels("Gateway disk space is critical");
    visibility("hidden");
    const tick = async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      harness.emitEvent("tick", {});
      await vi.advanceTimersByTimeAsync(0);
    };
    await tick();
    expect(read).toHaveBeenCalledOnce();
    diskAvailableBytes = undefined;
    visibility("visible");
    await vi.advanceTimersByTimeAsync(0);
    expectLabels("Gateway disk space is critical");
    diskAvailableBytes = 1100 * mib;
    await tick();
    expectLabels("Gateway disk space is critical");
    diskAvailableBytes = 1800 * mib;
    await tick();
    expectLabels();
    diskAvailableBytes = 0;
    await vi.advanceTimersByTimeAsync(240_000);
    await tick();
    expectLabels("Gateway disk space is critical");
  });

  it("keeps health attention across a same-client blip but clears it for another identity", async () => {
    vi.useFakeTimers();
    const refreshed = deferred<CompactCronPage>();
    let reads = 0;
    const harness = startAuthenticatedStore(
      inventoryRequest(() => (++reads === 1 ? cronPage("retained") : refreshed.promise)),
    );
    store = harness.attention;
    await vi.advanceTimersByTimeAsync(0);
    expect(store.hasFailedAutomation).toBe(true);
    const { hello, selfUser } = harness.gateway.snapshot;
    harness.update({ phase: "reconnecting", hello: null, selfUser: undefined });
    expect(store.hasFailedAutomation).toBe(true);
    harness.update({ phase: "connected", hello });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.hasFailedAutomation).toBe(true);
    expect(reads).toBe(1);
    harness.update({ selfUser });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.hasFailedAutomation).toBe(true);
    expect(reads).toBe(2);
    refreshed.resolve(cronPage());
    await vi.advanceTimersByTimeAsync(0);
    expect(store.hasFailedAutomation).toBe(false);
    harness.emitEvent("cron", { action: "finished" });
    harness.update({ phase: "reconnecting", client: mockClient(async () => ({})) });
    expect(store.hasFailedAutomation).toBe(false);
  });

  it("keeps requested automation reads scoped when switching agents with Inbox closed", async () => {
    vi.useFakeTimers();
    const writer = pending(cronPage());
    const scopes: unknown[] = [];
    const request = inventoryRequest((params) => {
      const agentId = isRecord(params) && params.agentId;
      scopes.push(agentId);
      return agentId === "main" ? cronPage("main-job") : writer.promise;
    });
    const harness = gateway(request, true);
    const selection = createAgentSelectionCapability(harness.gateway, {
      state: { agentsList: null },
      subscribe: () => () => undefined,
    });
    pendingCleanup.push(() => selection.dispose());
    store = createStore(harness.gateway, undefined, selection);
    store.activate(SidebarAttentionStoreOwner, false);
    selection.set("writer");
    selection.set("main");
    expect(scopes).toEqual([]);
    const close = store.observeAutomations();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.hasFailedAutomation).toBe(true);
    close?.();
    selection.set("writer");
    expect(store.hasFailedAutomation).toBe(false);
    expect(scopes).toEqual(["main", "writer"]);
    writer.resolve(cronPage("writer-job", "ok"));
    await vi.advanceTimersByTimeAsync(0);
    const finish = (job: ReturnType<typeof eventJob>) =>
      harness.emitEvent("cron", { action: "finished", jobId: job.id, job });
    finish(eventJob({ id: "main-job" }));
    expect(store.hasFailedAutomation).toBe(false);
    finish(eventJob({ id: "writer-job", agentId: "writer" }));
    expect(store.hasFailedAutomation).toBe(true);
    harness.update({ selfUser: { id: "bob", name: "Bob" } });
    selection.set("main");
    harness.emitEvent("cron.inventory.changed", {});
    await vi.advanceTimersByTimeAsync(50);
    expect(store.hasFailedAutomation).toBe(false);
    expect(scopes).toEqual(["main", "writer"]);
  });

  it.each(["same owner", "replaced owner"] as const)(
    "retains queued Inbox automation demand for the %s",
    async (owner) => {
      const bootstrap = createConnectionBootstrapCoordinator();
      pendingCleanup.push(() => bootstrap.reset());
      const request = inventoryRequest(() => cronPage("incident"));
      const client = mockClient(request);
      const harness = createGatewayHarness(client);
      harness.update({ selfUser: { id: "alice", name: "Alice" } });
      bootstrap.setForegroundRoute("agent:main:current");
      bootstrap.synchronize({ client, connected: true });
      store = createStore(harness.gateway, bootstrap);
      store.activate(SidebarAttentionStoreOwner, false);
      const close = store.observeAutomations();
      expectCalls(request, 0);
      close?.();
      if (owner === "replaced owner") {
        harness.update({ selfUser: { id: "bob", name: "Bob" } });
      }
      bootstrap.setForegroundPane({}, { sessionKey: "agent:main:current", client, ready: true });
      if (owner === "same owner") {
        await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
        expectCalls(request, 1);
      } else {
        await settleRefresh();
        expectCalls(request, 0);
        expect(store.hasFailedAutomation).toBe(false);
      }
    },
  );

  it.each(["same owner", "replaced user", "replaced client"] as const)(
    "retains suspended Inbox demand only for the same connection (%s)",
    async (owner) => {
      const request = inventoryRequest(() => cronPage("incident"));
      const harness = gateway(request, true);
      store = createStore(harness.gateway);
      store.activate(SidebarAttentionStoreOwner, false);
      harness.update({ suspensionPhase: "draining" });
      const close = store.observeAutomations();
      close?.();
      expectCalls(request, 0);
      if (owner === "replaced user") {
        harness.update({ selfUser: { id: "bob", name: "Bob" } });
      } else if (owner === "replaced client") {
        harness.update({ client: mockClient(request) });
      }
      harness.update({ suspensionPhase: "accepting" });
      await settleRefresh();
      expectCalls(request, owner === "same owner" ? 1 : 0);
      expect(store.hasFailedAutomation).toBe(owner === "same owner");
    },
  );

  it.each([
    "reconnecting",
    "profile pending",
    "profile pending and suspended",
    "initially suspended",
  ] as const)("retains dismissed Inbox demand for the same profile while %s", async (phase) => {
    const request = inventoryRequest(() => cronPage("incident"));
    const harness = gateway(request, true);
    const { hello, selfUser } = harness.gateway.snapshot;
    if (phase === "initially suspended") {
      harness.update({ suspensionPhase: "draining" });
    }
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner, false);
    await settleRefresh();
    harness.update({ phase: "reconnecting", hello: null, selfUser: undefined });
    if (phase !== "reconnecting") {
      harness.update({
        phase: "connected",
        hello,
        suspensionPhase:
          phase === "profile pending and suspended" || phase === "initially suspended"
            ? "draining"
            : undefined,
      });
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const close = store.observeAutomations();
      close?.();
    }
    expectCalls(request, 0);
    harness.update({ phase: "connected", hello, suspensionPhase: "draining" });
    harness.update({ suspensionPhase: "accepting" });
    await settleRefresh();
    expectCalls(request, 0);
    harness.update({ selfUser });
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
    expectCalls(request, 1);
  });

  it.each(
    (["reconnecting", "profile pending"] as const).flatMap((stage) =>
      (
        ["user", "legacy profile", "client", "connection", "access", "retired recovery"] as const
      ).map((boundary) => ({
        stage,
        boundary,
      })),
    ),
  )("does not transfer Inbox demand across $boundary while $stage", async ({ stage, boundary }) => {
    const request = inventoryRequest(() => cronPage("incident"));
    const harness = gateway(request, true);
    const { hello, selfUser } = harness.gateway.snapshot;
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner, false);
    await settleRefresh();
    harness.update({ phase: "reconnecting", hello: null, selfUser: undefined });
    if (stage === "profile pending") {
      harness.update({ phase: "connected", hello });
    }
    const close = store.observeAutomations();
    close?.();
    expectCalls(request, 0);
    if (boundary === "user") {
      harness.update({ phase: "connected", hello, selfUser: { id: "bob", name: "Bob" } });
    } else if (boundary === "legacy profile") {
      harness.update({ phase: "connected", hello, selfUser: null });
    } else if (boundary === "client") {
      harness.update({ client: mockClient(request) });
      harness.update({ phase: "connected", hello, selfUser });
    } else if (boundary === "connection") {
      harness.gateway.connectionRevision += 1;
      harness.update({ phase: "connected", hello, selfUser });
    } else if (boundary === "access") {
      harness.update({
        phase: "connected",
        hello: { ...hello!, auth: { role: "operator", scopes: ["operator.pairing"] } },
      });
      harness.update({ hello, selfUser });
    } else {
      Object.defineProperty(harness.gateway.snapshot.client!, "offlineRecoveryRetired", {
        value: true,
      });
      harness.update({ phase: "reconnecting", hello: null });
      harness.update({ phase: "connected", hello, selfUser });
    }
    await settleRefresh();
    expectCalls(request, 0);
    expect(store.hasFailedAutomation).toBe(false);
  });

  it("does not read inventory on an untouched profile reconnect", async () => {
    const request = inventoryRequest(() => cronPage("incident"));
    const harness = gateway(request, true);
    const { hello, selfUser } = harness.gateway.snapshot;
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner, false);
    await settleRefresh();
    harness.update({ phase: "reconnecting", hello: null, selfUser: undefined });
    harness.update({ phase: "connected", hello });
    expectCalls(request, 0);
    harness.update({ selfUser });
    await settleRefresh();
    expectCalls(request, 0);
    expect(store.hasFailedAutomation).toBe(false);
  });

  it.each(["connecting", "profile pending"] as const)(
    "does not retain Inbox demand from a profile-less connection while %s",
    async (stage) => {
      const request = inventoryRequest(() => cronPage("incident"));
      const harness = gateway(request);
      const { hello } = harness.gateway.snapshot;
      if (stage === "connecting") {
        harness.update({ phase: "connecting", hello: null, selfUser: undefined });
      }
      store = createStore(harness.gateway);
      store.activate(SidebarAttentionStoreOwner, false);
      const close = store.observeAutomations();
      close?.();
      expectCalls(request, 0);
      harness.update({ phase: "connected", hello, selfUser: { id: "alice", name: "Alice" } });
      await settleRefresh();
      expectCalls(request, 0);
      expect(store.hasFailedAutomation).toBe(false);
    },
  );

  it("does not transfer a dismissed initial request to a legacy profile", async () => {
    const request = inventoryRequest(() => cronPage("incident"));
    const harness = gateway(request);
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner, false);
    const close = store.observeAutomations();
    close?.();
    expectCalls(request, 0);
    harness.update({ selfUser: null });
    await settleRefresh();
    expectCalls(request, 0);
    expect(store.hasFailedAutomation).toBe(false);
  });

  it("reads legacy inventory only after Inbox demand", async () => {
    const request = inventoryRequest(() => cronPage("incident"));
    const harness = gateway(request);
    harness.update({ selfUser: null });
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner, false);
    expectCalls(request, 0);
    const close = store.observeAutomations();
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
    expectCalls(request, 1);
    close?.();
  });

  it.each(["profile", "legacy"] as const)(
    "fulfills an open Inbox after the initial %s identity resolves",
    async (identity) => {
      const request = inventoryRequest(() => cronPage("incident"));
      const harness = gateway(request);
      store = createStore(harness.gateway);
      store.activate(SidebarAttentionStoreOwner, false);
      const close = store.observeAutomations();
      expectCalls(request, 0);
      harness.update({ selfUser: identity === "profile" ? { id: "alice", name: "Alice" } : null });
      await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
      expectCalls(request, 1);
      close?.();
    },
  );

  it("retries a first automation read that fails after Inbox closes", async () => {
    vi.useFakeTimers();
    const first = pending(cronPage());
    let reads = 0;
    const request = inventoryRequest(() => (++reads === 1 ? first.promise : cronPage("incident")));
    const harness = gateway(request, true);
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner, false);
    await vi.advanceTimersByTimeAsync(0);
    const close = store.observeAutomations();
    expectCalls(request, 1);
    close?.();
    const settled = deferred();
    const stop = store.subscribe(() => settled.resolve());
    first.reject(new Error("temporarily unavailable"));
    await settled.promise;
    stop();
    await vi.advanceTimersByTimeAsync(59_999);
    expectCalls(request, 1);
    await vi.advanceTimersByTimeAsync(1);
    expectCalls(request, 2);
    expect(store.hasFailedAutomation).toBe(true);
  });

  it("retires closed Inbox interest when the client changes during a restart", async () => {
    vi.useFakeTimers();
    const request = inventoryRequest(() => cronPage("old-job"));
    const harness = gateway(request, true);
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner, false);
    const close = store.observeAutomations();
    await vi.advanceTimersByTimeAsync(0);
    close?.();
    expect(store.hasFailedAutomation).toBe(true);
    harness.update({ client: mockClient(request), restartPending: true });
    expect(store.hasFailedAutomation).toBe(false);
    harness.update({ restartPending: false });
    await vi.advanceTimersByTimeAsync(0);
    expectCalls(request, 1);
  });

  it("retains cron inventory without reviving stale auth when returning to an agent", async () => {
    vi.useFakeTimers();
    const inventory = pending(cronPage("incident"));
    const oldAuth = pending(emptyAuth(2));
    const writerAuth = pending(emptyAuth(2));
    const currentAuth = pending(emptyAuth(2));
    let mainAuthCalls = 0;
    const request = respond({
      "cron.list": () => inventory.promise,
      "models.authStatus": (params) =>
        isRecord(params) && params.agentId === "main"
          ? (++mainAuthCalls === 1 ? oldAuth : currentAuth).promise
          : writerAuth.promise,
    });
    const harness = gateway(request);
    harness.update({ selfUser: null });
    let selectionListener = () => {};
    const selection = {
      state: { selectedId: "main", scopeId: null },
      subscribe: (listener: () => void) => {
        selectionListener = listener;
        return () => {};
      },
    } as unknown as ApplicationContext["agentSelection"];
    store = createStore(harness.gateway, undefined, selection);
    store.activate(SidebarAttentionStoreOwner);
    selection.state.selectedId = "writer";
    selectionListener();
    selectionListener();
    harness.update({});
    await vi.advanceTimersByTimeAsync(0);

    invalidateModelAuthStatusRequests(harness.gateway.snapshot.client!);
    harness.emitEvent("chat.metadata.changed", { authChanged: true });
    selection.state.selectedId = "main";
    selectionListener();
    inventory.resolve(cronPage("incident"));
    currentAuth.resolve(emptyAuth(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(store?.hasFailedAutomation).toBe(true);
    expect(mainAuthCalls).toBe(2);

    oldAuth.resolve(missingAuth(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.entries).toEqual([]);
    expectCalls(request, 1);
    expect(modelAuthRequests(request)).toEqual([
      ["models.authStatus", { agentId: "main" }],
      ["models.authStatus", { agentId: "writer" }],
      ["models.authStatus", { agentId: "main" }],
    ]);
  });

  it.each([{ restartPending: true }, { suspensionPhase: "draining" as const }])(
    "retains attention while pausing retries and events during %j",
    async (unavailable) => {
      vi.useFakeTimers();
      let failed = false;
      const request = inventoryRequest(() => {
        if (failed) {
          throw new Error("temporarily unavailable");
        }
        return cronPage("incident");
      });
      const harness = startAuthenticatedStore(request);
      store = harness.attention;
      await vi.advanceTimersByTimeAsync(0);
      expect(store?.hasFailedAutomation).toBe(true);

      failed = true;
      harness.emitEvent("cron.inventory.changed", {});
      await vi.advanceTimersByTimeAsync(50);
      request.mockClear();
      harness.update(unavailable);
      harness.emitEvent("cron.inventory.changed", {});
      harness.emitEvent("config.changed", {});
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(request).not.toHaveBeenCalled();
      expect(store?.hasFailedAutomation).toBe(true);

      failed = false;
      harness.update({ restartPending: false, suspensionPhase: "accepting" });
      await vi.advanceTimersByTimeAsync(50);
      expectCalls(request, 1);
      expect(store?.hasFailedAutomation).toBe(true);
    },
  );

  it("keeps cron inventory after recovering a read, visibility, and idle time", async () => {
    vi.useFakeTimers();
    const setVisibility = visibilityControl();
    let failuresRemaining = 2;
    const request = vi.fn(async (method: string) => {
      if (method === "cron.list" && failuresRemaining > 0) {
        failuresRemaining -= 1;
        throw new Error("temporarily unavailable");
      }
      return method === "cron.list" ? cronPage("incident") : emptyAuth(Date.now());
    });
    const harness = gateway(request);
    harness.update({ selfUser: null });
    store = activate(harness);
    await vi.advanceTimersByTimeAsync(0);
    const cronCalls = () => request.mock.calls.filter(([name]) => name === "cron.list").length;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(cronCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cronCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cronCalls()).toBe(3);
    expect(store?.hasFailedAutomation).toBe(true);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(60_001);
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(0);
    expectCalls(request, 3);
    expect(modelAuthRequests(request)).toHaveLength(1);
    harness.emitEvent("config.changed", {});
    await vi.advanceTimersByTimeAsync(50);
    expectCalls(request, 4);
    harness.update({ phase: "reconnecting" });
    harness.update({ phase: "connected" });
    await vi.advanceTimersByTimeAsync(0);
    expectCalls(request, 5);
  });

  it("keeps a dismissed personal failure across default switches until that account recovers", async () => {
    vi.stubGlobal("localStorage", createStorageMock());
    const reconnect = { provider: "openai", displayName: "OpenAI", type: "oauth" as const };
    const failed = { profileId: "first", reconnect };
    const status: ModelAuthStatusResult = { ...emptyAuth(), personalAccounts: [failed] };
    const harness = gateway(
      inventoryRequest(
        () => cronPage(),
        () => status,
      ),
      true,
    );
    const attention = activate(harness);
    const select = async (
      account: NonNullable<ModelAuthStatusResult["personalAccounts"]>[number],
    ) => {
      status.personalAccounts = [account];
      invalidateModelAuthStatusRequests(harness.gateway.snapshot.client!);
      harness.emitEvent("chat.metadata.changed", { authChanged: true });
      await settleRefresh();
    };
    await vi.dynamicImportSettled();
    expectLabels("OpenAI");
    attention.dismiss(attention.entries[0]!.dismissal!);
    await select({ profileId: "second" });
    await select(failed);
    expectLabels();
    await select({ profileId: "first", reconnectUnavailable: true });
    await select(failed);
    expectLabels();
    await select({ profileId: "second", reconnect });
    expectLabels("OpenAI");
    await select({ profileId: "first" });
    await select(failed);
    expectLabels("OpenAI");
  });

  it("dismisses only the broken account until it recovers", async () => {
    vi.stubGlobal("localStorage", createStorageMock());
    let accounts = ["work", "studio"];
    let lastUsedAt = 1;
    let workStatus: "failed" | "local" | "healthy" = "failed";
    const deadline = Date.now() + 3_600_000;
    const auth = (): ModelAuthStatusResult => ({
      ts: Date.now(),
      providers: [
        {
          provider: "openai",
          displayName: "OpenAI",
          status: accounts.includes("work") && workStatus === "failed" ? "expired" : "ok",
          profiles: accounts.map((name) => ({
            profileId: `openai:${name}`,
            email: `${name}@example.test`,
            type: name === "work" ? "oauth" : "api_key",
            status: name === "work" ? (workStatus === "failed" ? "expired" : "ok") : "static",
            shared: name === "work" && workStatus !== "local" ? true : undefined,
            refreshExpiresAt: name === "work" && workStatus === "failed" ? deadline : undefined,
            reconnectRequired: name === "studio" ? true : undefined,
            logoutSupported: true,
            lastUsedAt,
          })),
        },
      ],
    });
    const harness = gateway(
      inventoryRequest(() => cronPage(), auth),
      true,
    );
    const key = resolveSidebarAttentionKey(harness.gateway);
    const legacy = { kind: "modelAuthExpired", signature: "agent:main\nopenai" } as const;
    dismissSidebarAttention(key, legacy);
    store = activate(harness);
    await waitLabels("OpenAI", "OpenAI");
    await vi.dynamicImportSettled();
    const work = store.entries[0]?.dismissal;
    if (!work) {
      throw new Error("Expected an account notice");
    }
    store.dismiss(work);
    const refresh = () => {
      invalidateModelAuthStatusRequests(harness.gateway.snapshot.client!);
      harness.emitEvent("chat.metadata.changed", { authChanged: true });
    };
    refresh();
    await settleRefresh();
    expect(store.entries).toMatchObject([
      {
        meta: { status: "API key needs attention", context: "studio@example.test" },
        inlineAction: { label: "Update API key" },
        action: {
          kind: "navigate",
          routeId: "model-providers",
          search: "?provider=openai&connect=1&connectProfile=openai%3Astudio&connectAgent=main",
        },
      },
    ]);
    workStatus = "local";
    refresh();
    await settleRefresh();
    workStatus = "failed";
    refresh();
    await settleRefresh();
    expectLabels("OpenAI");
    lastUsedAt += 1;
    refresh();
    await waitLabels("OpenAI", "OpenAI");
    store.dismiss(store.entries[0]!.dismissal!);
    accounts = ["studio"];
    refresh();
    await settleRefresh();
    expect(dismissalState(harness).modelAuthExpired).toHaveLength(1);
    accounts.push("work");
    workStatus = "healthy";
    refresh();
    await waitForFast(() => expect(dismissalState(harness).modelAuthExpired).toBeUndefined());
    workStatus = "failed";
    refresh();
    await waitLabels("OpenAI", "OpenAI");
  });

  it("keeps a provider dismissal on its agent and shows a different expired account", async () => {
    vi.stubGlobal("localStorage", createStorageMock());
    const status: ModelAuthStatusResult = {
      ...emptyAuth(),
      providers: [
        {
          provider: "openai",
          displayName: "OpenAI",
          status: "expired",
          profileOrder: ["openai:work"],
          profiles: ["work", "studio"].map((name) => ({
            profileId: `openai:${name}`,
            email: `${name}@example.test`,
            type: "oauth",
            status: name === "work" ? "expired" : "ok",
            reasonCode: name === "work" ? "refresh_failed" : undefined,
            shared: true,
          })),
        },
      ],
    };
    const harness = gateway(
      inventoryRequest(
        () => cronPage(),
        () => status,
      ),
      true,
    );
    const key = resolveSidebarAttentionKey(harness.gateway);
    const legacy = { kind: "modelAuthExpired", signature: "agent:main\nopenai" } as const;
    dismissSidebarAttention(key, legacy);
    store = activate(harness);
    await waitForFast(() =>
      expect(loadDismissals(key).modelAuthExpired).toEqual([
        expect.stringContaining(legacy.signature + "\n"),
      ]),
    );
    expectLabels();
    store.dispose();

    const provider = status.providers[0]!;
    provider.profiles[0]!.status = "ok";
    provider.profiles[0]!.reasonCode = undefined;
    provider.profiles[1]!.status = "expired";
    provider.profiles[1]!.reasonCode = "refresh_failed";
    provider.profileOrder = ["openai:studio"];
    invalidateModelAuthStatusRequests(harness.gateway.snapshot.client!);
    store = activate(harness);
    await waitLabels("OpenAI");
    expect(store.entries[0]).toMatchObject({ meta: { context: "studio@example.test" } });
    expect(loadDismissals(key).modelAuthExpired).toBeUndefined();
  });

  it.each(["account", "reconnect", "tenant"] as const)(
    "keeps snoozes isolated across %s switches and reloads",
    async (boundary) => {
      vi.stubGlobal("localStorage", createStorageMock());
      const request = inventoryRequest(
        () => cronPage(),
        () => ({
          ts: 1,
          providers: [
            { provider: "openai", displayName: "OpenAI", status: "missing", profiles: [] },
            { provider: "anthropic", displayName: "Anthropic", status: "missing", profiles: [] },
          ],
        }),
      );
      const harness = gateway(request);
      const profile = (id: string) => ({
        id,
        identity: { type: "profile" as const, id },
        name: id,
      });
      const connect = (id: string) => {
        if (boundary === "tenant") {
          harness.update({ phase: "reconnecting", selfUser: null });
          harness.gateway.connection.gatewayUrl = `wss://gateway.test/path?tenant=${id}`;
          harness.gateway.connectionRevision += 1;
        }
        harness.update({
          phase: "connected",
          selfUser: profile(boundary === "tenant" ? "alice" : id),
        });
      };
      connect("alice");
      store = activate(harness);
      await waitForFast(() => expect(store?.entries).toHaveLength(2));
      store.dismiss({ kind: "modelAuthExpired", signature: "agent:main\nopenai" });
      expectLabels("Anthropic");
      if (boundary === "reconnect") {
        harness.update({ phase: "reconnecting", selfUser: null });
        store.dismiss({ kind: "modelAuthExpired", signature: "agent:main\nanthropic" });
        expect(store.entries).toEqual([]);
      }
      connect("bob");
      await waitForFast(() => expect(store?.entries).toHaveLength(2));
      store.dispose();
      store = activate(harness);
      await waitForFast(() => expect(store?.entries).toHaveLength(2));
      const dismissal = { kind: "modelAuthExpired" as const, signature: "agent:main\nanthropic" };
      if (boundary === "tenant") {
        store.dismiss(dismissal);
      } else {
        const key = resolveSidebarAttentionKey(harness.gateway);
        if (!key) {
          throw new Error("expected authenticated storage scope");
        }
        dismissSidebarAttention(key, dismissal);
        globalThis.dispatchEvent(new StorageEvent("storage", { key }));
      }
      expectLabels("OpenAI");
      connect("alice");
      await waitLabels(...(boundary === "reconnect" ? [] : ["Anthropic"]));
    },
  );

  it("imports saved automation dismissals without showing failures in the Inbox", async () => {
    vi.stubGlobal("localStorage", createStorageMock());
    const legacyImport = pending({ acknowledgedAtMs: 17 });
    const deferredImport = pending({ acknowledgedAtMs: 23 });
    const request = respond({
      "cron.list": () => cronPage("archive"),
      "models.authStatus": () => emptyAuth(),
      "users.prefs.get": () => ({ status: "ok", entries: {} }),
      "cron.acknowledgeFailure": (params) =>
        isRecord(params) && params.id === "paused" ? legacyImport.promise : deferredImport.promise,
    });
    const harness = gateway(request, true);
    const key = resolveSidebarAttentionKey(harness.gateway)!;
    const deferredKey = deferredCronFailurePrefix(key) + "index";
    localStorage.setItem(
      key,
      JSON.stringify({ cronFailed: ["paused"], openClawIdRecoveryUse: ["existing"] }),
    );
    localStorage.setItem(deferredKey, "23");
    store = activate(harness);
    await vi.dynamicImportSettled();

    await waitForFast(() => {
      expect(request).toHaveBeenCalledWith("cron.acknowledgeFailure", {
        id: "paused",
        adopt: true,
      });
      expect(store?.hasFailedAutomation).toBe(true);
    });
    expectLabels();
    expect(loadDismissals(key).cronFailed).toEqual(["paused"]);
    legacyImport.resolve({ acknowledgedAtMs: 17 });

    await waitForFast(() =>
      expect(request).toHaveBeenCalledWith("cron.acknowledgeFailure", {
        id: "index",
        failedAtMs: 23,
      }),
    );
    expect(localStorage.getItem(deferredKey)).toBe("23");
    deferredImport.resolve({ acknowledgedAtMs: 23 });

    await waitForFast(() => expect(localStorage.getItem(deferredKey)).toBeNull());
    expect(loadDismissals(key)).toEqual({ openClawIdRecoveryUse: ["existing"] });
  });

  it("retries temporary automation errors but retires missing jobs across connections", async () => {
    vi.stubGlobal("localStorage", createStorageMock());
    const retry = vi.fn();
    const request = respond({
      "cron.list": () => cronPage("archive"),
      "models.authStatus": () => emptyAuth(),
      "users.prefs.get": () => ({ status: "ok", entries: {} }),
      "cron.acknowledgeFailure": (params) => {
        const id = isRecord(params) ? params.id : undefined;
        if (id === "retry") {
          retry();
          throw new GatewayRequestError({ code: "UNAVAILABLE", message: "Try again" });
        }
        throw gatewayRequestError("INVALID_REQUEST", "Automation not found", {
          details: { code: "CRON_JOB_NOT_FOUND", jobId: id },
        });
      },
    });
    const harness = gateway(request, true);
    const key = resolveSidebarAttentionKey(harness.gateway)!;
    const deferredKey = deferredCronFailurePrefix(key) + "deleted-deferred";
    localStorage.setItem(key, JSON.stringify({ cronFailed: ["deleted-legacy", "retry"] }));
    localStorage.setItem(deferredKey, "17");
    store = activate(harness);
    await vi.dynamicImportSettled();

    await waitForFast(() => expect(localStorage.getItem(deferredKey)).toBeNull());
    expect(loadDismissals(key).cronFailed).toEqual(["retry"]);
    store.dispose();
    store = activate(harness);
    await waitForFast(() => expect(retry).toHaveBeenCalledTimes(2));
    expect(request.mock.calls.filter(([method]) => method === "cron.acknowledgeFailure")).toEqual([
      ["cron.acknowledgeFailure", { id: "deleted-legacy", adopt: true }],
      ["cron.acknowledgeFailure", { id: "retry", adopt: true }],
      ["cron.acknowledgeFailure", { id: "deleted-deferred", failedAtMs: 17 }],
      ["cron.acknowledgeFailure", { id: "retry", adopt: true }],
    ]);
  });

  it.each([
    { name: "clears both saved records", newerTimestamp: null },
    { name: "keeps a newer deferred timestamp", newerTimestamp: "23" },
  ])("$name when both storage forms refer to a missing automation", async ({ newerTimestamp }) => {
    vi.stubGlobal("localStorage", createStorageMock());
    const acknowledgement = pending({ acknowledgedAtMs: 17 });
    const request = respond({
      "cron.list": () => cronPage("archive"),
      "models.authStatus": () => emptyAuth(),
      "users.prefs.get": () => ({ status: "ok", entries: {} }),
      "cron.acknowledgeFailure": () => acknowledgement.promise,
    });
    const harness = gateway(request, true);
    const key = resolveSidebarAttentionKey(harness.gateway)!;
    const id = "deleted-overlap";
    const deferredKey = deferredCronFailurePrefix(key) + id;
    localStorage.setItem(key, JSON.stringify({ cronFailed: [id] }));
    localStorage.setItem(deferredKey, "17");
    store = activate(harness);
    await vi.dynamicImportSettled();

    await waitForFast(() =>
      expect(request).toHaveBeenCalledWith("cron.acknowledgeFailure", { id, failedAtMs: 17 }),
    );
    if (newerTimestamp !== null) {
      localStorage.setItem(deferredKey, newerTimestamp);
    }
    acknowledgement.reject(
      gatewayRequestError("INVALID_REQUEST", "Automation not found", {
        details: { code: "CRON_JOB_NOT_FOUND", jobId: id },
      }),
    );

    await waitForFast(() => {
      expect(loadDismissals(key).cronFailed).toBeUndefined();
      expect(localStorage.getItem(deferredKey)).toBe(newerTimestamp);
    });
  });

  it("keeps a saved account dismissal while its auth status is unavailable", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", createStorageMock());
    let status: ModelAuthStatusResult = {
      ...emptyAuth(),
      unavailable: { code: "PREPARED_MODEL_AUTH_UNAVAILABLE", message: "Auth status is preparing" },
    };
    const request = inventoryRequest(
      () => cronPage(),
      () => status,
    );
    const harness = gateway(request, true);
    const dismissal = { kind: "modelAuthExpired", signature: "agent:main\nopenai" } as const;
    const key = resolveSidebarAttentionKey(harness.gateway);
    dismissSidebarAttention(key, dismissal);
    store = activate(harness);

    await vi.advanceTimersByTimeAsync(0);
    expectCalls(request, 1, ["models.authStatus"]);
    expect(loadDismissals(key)).toEqual({ modelAuthExpired: [dismissal.signature] });

    status = missingAuth(2);
    harness.emitEvent("chat.metadata.changed", { agentId: "main", authChanged: true });
    await vi.advanceTimersByTimeAsync(0);
    expectCalls(request, 2, ["models.authStatus"]);
    expect(store.entries).toEqual([]);
  });

  it("observes a Gateway connection during attention owner activation", async () => {
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal("sessionStorage", createStorageMock());
    const profile = pending({ profile: { id: "alice", emails: [] } });
    const harness = createGatewayStoreTestStore();
    harness.gateway.start();
    pendingCleanup.push(() => harness.gateway.stop());
    const client = harness.current();
    client.request.mockImplementation((method) => {
      if (method === "users.self") {
        return profile.promise;
      }
      return Promise.resolve(method === "cron.list" ? cronPage("connected") : emptyAuth());
    });
    store = createStore(harness.gateway);
    let connected = false;
    store.subscribe(() => {
      if (!connected) {
        connected = true;
        client.testOptions.onHello?.({
          ...GATEWAY_STORE_TEST_HELLO,
          auth: { role: "operator", scopes: ["operator.read"] },
        });
      }
    });

    store.activate(SidebarAttentionStoreOwner);
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
    expect(client.request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(1);
  });

  it("retires attention listeners when disposed during activation", () => {
    const request = inventoryRequest(() => cronPage("connected"));
    const harness = createGatewayHarness(null);
    harness.setScopes(["operator.read"]);
    store = createStore(harness.gateway);
    store.subscribe(() => store?.dispose());

    expect(() => store?.activate(SidebarAttentionStoreOwner)).not.toThrow();
    harness.update({
      phase: "connected",
      client: mockClient(request),
      selfUser: { id: "alice", name: "Alice" },
    });
    harness.emitEvent("cron.inventory.changed", {});
    expect(request).not.toHaveBeenCalled();
  });

  it("retires old-account health before the eager facade publishes a storage refresh", async () => {
    const otherAccount = deferred<CompactCronPage>();
    const request = inventoryRequest(() =>
      profile === "alice" ? cronPage("alice") : otherAccount.promise,
    );
    const harness = gateway(request);
    let profile = "alice";
    harness.update({ selfUser: { id: profile, name: profile } });
    store = activate(harness);
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
    const published: boolean[] = [];
    store.subscribe(() => {
      if (harness.gateway.snapshot.selfUser?.id === "bob") {
        published.push(store?.hasFailedAutomation ?? false);
      }
    });

    profile = "bob";
    harness.update({ selfUser: { id: profile, name: profile } });
    expect(published).not.toContain(true);
    expect(store.hasFailedAutomation).toBe(false);
    otherAccount.resolve(cronPage("bob"));
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
  });

  it("shows a finishing restart over a dismissed run and keeps that dismissal for later", async () => {
    vi.stubGlobal("localStorage", createStorageMock());
    const request = inventoryRequest(() => cronPage());
    const harness = gateway(request, true);
    harness.update({
      hello: {
        ...harness.gateway.snapshot.hello!,
        auth: { role: "operator", scopes: ["operator.admin"] },
        features: { methods: ["update.run", "update.status"], events: [] },
      },
    });
    const run = createUpdateRunFixture({
      status: "succeeded",
      phase: "finished",
      finishedAtMs: Date.now() - 60_000,
    });
    const runDismissal = {
      kind: "updateAvailable" as const,
      signature: JSON.stringify(["run", run.runId]),
    };
    dismissSidebarAttention(resolveSidebarAttentionKey(harness.gateway), runDismissal);
    const snapshot = {
      approvalQueue: [],
      updateRun: run,
      updateRunAcknowledged: false,
      updateCampaignStatusHydrated: true,
      updateAvailable: null,
      updateSchedule: {
        channel: "stable",
        autoEnabled: true,
        campaign: {
          id: "owed",
          state: "countdown",
          announcedAtMs: 0,
          forceAtMs: 1,
          updatedAtMs: 0,
        },
      },
    };
    const overlays = { snapshot, subscribe: () => () => undefined };
    store = createStore(
      harness.gateway,
      undefined,
      undefined,
      undefined,
      overlays as unknown as ApplicationContext["overlays"],
    );
    const published = vi.fn();
    store.subscribe(published);
    store.activate(SidebarAttentionStoreOwner);
    await waitForFast(() => expect(published.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(store.entries).toEqual([expect.objectContaining({ type: "update", dismissal: null })]);
    expect(dismissalState(harness)).toEqual({ updateAvailable: [runDismissal.signature] });

    snapshot.updateSchedule = { channel: "stable", autoEnabled: false } as never;
    expect(store.entries).toEqual([]);
  });

  it.each(["ready", "hidden", "disposed"] as const)(
    "holds automatic cron inventory until chat is ready and respects a %s owner",
    async (boundary) => {
      const setVisibility = visibilityControl();
      const bootstrap = createConnectionBootstrapCoordinator();
      pendingCleanup.push(() => bootstrap.reset());
      const offsets: number[] = [];
      const request = inventoryRequest((params) => {
        const offset = isRecord(params) ? Number(params.offset ?? 0) : 0;
        offsets.push(offset);
        return offset === 0
          ? {
              ...cronPage("first", "ok"),
              snapshotRevision: "inventory",
              total: 2,
              hasMore: true,
              nextOffset: 1,
            }
          : { ...cronPage("later"), snapshotRevision: "inventory", total: 2, offset: 1 };
      });
      const client = mockClient(request);
      const harness = createGatewayHarness(client);
      harness.update({ selfUser: null });
      bootstrap.setForegroundRoute("agent:main:current");
      bootstrap.synchronize({ client, connected: true });
      store = createStore(harness.gateway, bootstrap);
      store.activate(SidebarAttentionStoreOwner);
      expect(request.mock.calls.filter(([method]) => method.startsWith("cron."))).toEqual([]);
      if (boundary === "hidden") {
        setVisibility("hidden", false);
      } else if (boundary === "disposed") {
        store.dispose();
      }
      bootstrap.setForegroundPane({}, { sessionKey: "agent:main:current", client, ready: true });
      if (boundary === "ready") {
        await waitForFast(() => expect(offsets).toEqual([0, 1]));
        await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
      } else {
        await Promise.resolve();
        expect(offsets).toEqual([]);
        expect(store?.hasFailedAutomation).toBe(false);
      }
    },
  );

  it.each(["hidden", "disposed"] as const)(
    "does not restart a changed inventory snapshot after becoming %s during append",
    async (boundary) => {
      const setVisibility = visibilityControl();
      const pendingAppend = deferred<CompactCronPage>();
      const offsets: number[] = [];
      const request = inventoryRequest((params) => {
        const offset = isRecord(params) ? Number(params.offset ?? 0) : 0;
        offsets.push(offset);
        if (offset === 1) {
          return pendingAppend.promise;
        }
        return offsets.length === 1
          ? { ...cronPage("previous"), total: 2, hasMore: true, nextOffset: 1 }
          : cronPage("current");
      });
      const { attention, emitEvent } = startAuthenticatedStore(request);
      store = attention;
      await waitForFast(() => expect(offsets).toEqual([0, 1]));

      if (boundary === "hidden") {
        setVisibility("hidden");
      } else {
        attention.dispose();
      }
      emitEvent("cron.inventory.changed", {});
      pendingAppend.resolve({ ...cronPage("changed"), total: 2, offset: 1 });
      await settleRefresh();
      expect(offsets).toEqual([0, 1]);

      if (boundary === "hidden") {
        setVisibility("visible");
        await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
        expect(offsets).toEqual([0, 1, 0]);
      }
    },
  );

  it("keeps the last known failure while hidden and catches up once on return", async () => {
    const setVisibility = visibilityControl();
    let listCalls = 0;
    const request = inventoryRequest(
      () => (++listCalls === 1 ? cronPage("previous") : cronPage()),
      () => emptyAuth(),
    );
    const harness = startAuthenticatedStore(request);
    store = harness.attention;
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));

    setVisibility("hidden");
    repeatEvent(() => harness.emitEvent("cron.inventory.changed", {}));
    expect(store.hasFailedAutomation).toBe(true);
    expectCalls(request, 1);

    setVisibility("visible");
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(false));
    expectCalls(request, 2);
    expectCalls(request, 1, ["models.authStatus"]);
  });

  it("reads scoped failure membership without sorting display rows for each table page", async () => {
    const names = vi.fn();
    const jobs = Array.from({ length: 201 }, (_, index) => {
      const id = `job-${index}`;
      const job = cronPage(id, index === 200 ? "error" : "ok").jobs[0]!;
      return Object.defineProperty(job, "name", {
        get() {
          names();
          return id;
        },
      });
    });
    const offsets: number[] = [];
    const request = inventoryRequest((params) => {
      const offset = isRecord(params) ? Number(params.offset) : 0;
      offsets.push(offset);
      return {
        jobs: jobs.slice(offset, offset + 200),
        snapshotRevision: "membership",
        total: jobs.length,
        limit: 200,
        offset,
        hasMore: offset === 0,
        nextOffset: offset === 0 ? 200 : null,
      };
    });
    store = startAuthenticatedStore(request).attention;
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
    expect(offsets).toEqual([0, 200]);
    expect(names).not.toHaveBeenCalled();
  });

  it.each([{ job: null }, { job: {} }])(
    "keeps the last failure and retries if a later page contains a malformed job ($job)",
    async ({ job }) => {
      vi.useFakeTimers();
      const offsets: number[] = [];
      const request = inventoryRequest((params) => {
        const offset = isRecord(params) ? Number(params.offset) : 0;
        offsets.push(offset);
        if (offsets.length === 1) {
          return cronPage("previous");
        }
        const page = cronPage("healthy", "ok");
        if (offsets.length === 2) {
          return { ...page, total: 2, hasMore: true, nextOffset: 1 };
        }
        if (offset === 1) {
          return { ...page, jobs: [job], total: 2, offset };
        }
        return page;
      });
      const harness = startAuthenticatedStore(request);
      store = harness.attention;
      await vi.advanceTimersByTimeAsync(0);
      expect(store.hasFailedAutomation).toBe(true);

      harness.emitEvent("cron.inventory.changed", {});
      await vi.advanceTimersByTimeAsync(50);
      expect(offsets).toEqual([0, 0, 1]);
      expect(store.hasFailedAutomation).toBe(true);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(offsets).toEqual([0, 0, 1, 0]);
      expect(store.hasFailedAutomation).toBe(false);
    },
  );

  it.each(["malformed", "rejected"] as const)(
    "applies live failures after a %s superseded request",
    async (response) => {
      vi.useFakeTimers();
      const previous = pending<unknown>(cronPage());
      let reads = 0;
      const request = inventoryRequest(() =>
        ++reads === 1 ? previous.promise : cronPage("incident", "ok"),
      );
      const harness = startAuthenticatedStore(request);
      store = harness.attention;
      const result = Promise.allSettled([
        readCronInventory(harness.gateway.snapshot.client!, { compact: true }),
      ]);
      expectCalls(request, 1);
      harness.emitEvent("cron.inventory.changed", {});
      if (response === "malformed") {
        previous.resolve({ ...cronPage("obsolete"), jobs: [null] });
      } else {
        previous.reject(new Error("inventory unavailable"));
      }
      await vi.advanceTimersByTimeAsync(50);
      if (response === "malformed") {
        expect(await result).toMatchObject([
          { status: "fulfilled", value: { jobs: [{ id: "incident" }] } },
        ]);
      } else {
        expect(await result).toMatchObject([{ status: "rejected" }]);
      }
      expectCalls(request, 2);
      expect(store.hasFailedAutomation).toBe(false);
      const job = eventJob();
      harness.emitEvent("cron", { action: "finished", jobId: job.id, job });
      expect(store.hasFailedAutomation).toBe(true);
      expectCalls(request, 2);
    },
  );

  it.each(["blocked", "needs_attention"] as const)(
    "projects %s from scoped inventory and clears it on meaningful recovery or removal",
    async (outcome) => {
      vi.useFakeTimers();
      const lastMeaningfulResult = { outcome, summary: "Source access required", atMs: 10 };
      const request = inventoryRequest(() => {
        const page = cronPage("incident", "ok");
        page.jobs[0]!.lastMeaningfulResult = lastMeaningfulResult;
        return page;
      });
      const harness = startAuthenticatedStore(request);
      store = harness.attention;
      await vi.advanceTimersByTimeAsync(0);
      expect(store.hasFailedAutomation).toBe(true);
      const publish = (job: ReturnType<typeof eventJob>, action = "finished") =>
        harness.emitEvent("cron", { action, jobId: job.id, job });
      const quiet = eventJob({
        state: { lastRunStatus: "ok", lastRunAtMs: 20, lastMeaningfulResult },
      });
      publish(quiet);
      publish({ ...quiet, state: { ...quiet.state, lastRunAtMs: 30 } });
      expect(store.hasFailedAutomation).toBe(true);
      publish({ ...quiet, enabled: false }, "scheduled");
      expect(store.hasFailedAutomation).toBe(false);
      publish(quiet, "scheduled");
      expect(store.hasFailedAutomation).toBe(true);
      for (const recovered of ["progress", "done"] as const) {
        publish({
          ...quiet,
          state: {
            lastRunStatus: "ok",
            lastMeaningfulResult: { outcome: recovered, summary: "Source processed", atMs: 40 },
          },
        });
        expect(store.hasFailedAutomation).toBe(false);
        publish({ ...quiet, id: "outside-inventory" });
        expect(store.hasFailedAutomation).toBe(false);
        publish(quiet);
        expect(store.hasFailedAutomation).toBe(true);
      }
      publish(quiet, "removed");
      publish(quiet);
      expect(store.hasFailedAutomation).toBe(false);
      expectCalls(request, 1);
    },
  );

  it("shows one Inbox row per automation review offer until it is dismissed or applied", async () => {
    vi.useFakeTimers();
    const script = { kind: "script" as const, script: "return {};", reason: "Same steps." };
    const request = inventoryRequest(() => {
      const page = cronPage("disk", "ok");
      page.jobs[0]!.review = {
        reviewedAtMs: 1,
        configRevision: "r1",
        offer: { ...script, tokensPerRun: 15_900 },
      };
      return page;
    });
    const harness = startAuthenticatedStore(request);
    const attention = harness.attention;
    store = attention;
    await vi.advanceTimersByTimeAsync(0);
    const offers = () => attention.entries.filter((entry) => entry.type === "attention");
    expect(offers()).toMatchObject([
      {
        label: "disk",
        detail: "Can run as a script and save about 15.9k tokens per run",
        action: { kind: "navigate", routeId: "cron", search: "?job=disk" },
      },
    ]);
    const job = eventJob({ id: "disk", name: "disk", state: { lastRunStatus: "ok" } });
    harness.emitEvent("cron", { action: "finished", jobId: job.id, job });
    expect(offers()).toEqual([]);
    const reviewed = (reviewedAtMs: number) => ({
      ...job,
      state: {
        ...job.state,
        review: {
          reviewedAtMs,
          configRevision: "r2",
          offer: { kind: "prompt" as const, message: "Check disk.", reason: "Less noise." },
        },
      },
    });
    harness.emitEvent("cron", { action: "updated", jobId: job.id, job: reviewed(2) });
    expect(offers()).toMatchObject([
      { label: "disk", detail: "Has suggested instructions from its daily review" },
    ]);
    attention.dismiss({ kind: "automationOffer", signature: "disk:2" });
    expect(offers()).toEqual([]);
    harness.emitEvent("cron", { action: "updated", jobId: job.id, job: reviewed(3) });
    expect(offers()).toHaveLength(1);
  });

  it("keeps the indicator while a replacement inventory is only partially loaded", async () => {
    const remaining = deferred<CompactCronPage>();
    let reads = 0;
    const request = inventoryRequest(() => {
      switch (++reads) {
        case 1:
          return cronPage("failed-job");
        case 2:
          return { ...cronPage("healthy-job", "ok"), total: 2, hasMore: true, nextOffset: 1 };
        default:
          return remaining.promise;
      }
    });
    const harness = startAuthenticatedStore(request);
    store = harness.attention;
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));

    harness.emitEvent("cron.inventory.changed", {});
    await waitForFast(() => expectCalls(request, 3));
    expect(store.hasFailedAutomation).toBe(true);
    remaining.resolve({
      ...cronPage("another-healthy-job", "ok"),
      snapshotRevision: "healthy-job",
      total: 2,
      offset: 1,
    });
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(false));
  });

  it("queues auth invalidations, publishes progress, and keeps settled auth cached", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    let now = 120_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const auth = Array.from({ length: 4 }, () => pending(emptyAuth(now)));
    let authCalls = 0;
    const harness = gateway(
      inventoryRequest(
        () => cronPage("failed-cron"),
        () => auth[authCalls++]!.promise,
      ),
    );
    harness.update({ selfUser: null });
    store = createStore(harness.gateway);
    store.activate(SidebarAttentionStoreOwner);
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
    expect(store.entries).toEqual([]);

    for (const index of [0, 1]) {
      now += 60_001;
      repeatEvent(() => {
        invalidateModelAuthStatusRequests(harness.gateway.snapshot.client!);
        harness.emitEvent("chat.metadata.changed", {});
      });
      expect(authCalls).toBe(index + 1);
      auth[index]!.resolve(missingAuth(now, `Current ${index}`));
      await waitForFast(() => expect(authCalls).toBe(index + 2));
      containsLabel(`Current ${index}`);
    }
    repeatEvent(() => harness.emitEvent("cron.inventory.changed", {}));
    auth[2]!.resolve(missingAuth(now, "Cached auth"));
    await waitForFast(() => containsLabel("Cached auth"));
    expect(store.hasFailedAutomation).toBe(true);
    now += 60_002;
    repeatEvent(() => harness.emitEvent("cron.inventory.changed", {}));
    await settleRefresh();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(authCalls).toBe(3);
    containsLabel("Cached auth");
    invalidateModelAuthStatusRequests(harness.gateway.snapshot.client!);
    harness.emitEvent("chat.metadata.changed", {
      agentId: "other",
      modelCatalogChanged: true,
      authChanged: true,
      commandsChanged: false,
    });
    await Promise.resolve();
    expect(authCalls).toBe(3);
    containsLabel("Cached auth");
    harness.emitEvent("chat.metadata.changed", {
      agentId: "main",
      usageUpdatedAt: now,
      modelCatalogChanged: false,
      authChanged: false,
    });
    await Promise.resolve();
    expect(authCalls).toBe(3);
    harness.emitEvent("chat.metadata.changed", {});
    expect(authCalls).toBe(4);
    auth[3]!.resolve(missingAuth(now, "Refreshed auth"));
    await waitForFast(() => containsLabel("Refreshed auth"));
  });

  it("preserves a known failure when a refresh fails", async () => {
    let failing = false;
    const request = inventoryRequest(() => {
      if (failing) {
        throw new Error("temporarily unavailable");
      }
      return cronPage("incident");
    });
    const harness = startAuthenticatedStore(request);
    store = harness.attention;
    await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
    failing = true;
    harness.emitEvent("cron.inventory.changed", {});
    await waitForFast(() => expectCalls(request, 2));
    expect(store.hasFailedAutomation).toBe(true);
  });

  it.each(["disconnect", "replace", "dispose"] as const)(
    "retires queued inventory and auth refreshes on %s",
    async (boundary) => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const list = pending(cronPage());
      const auth = pending(emptyAuth());
      const request = respond({
        "cron.list": () => list.promise,
        "models.authStatus": () => auth.promise,
      });
      const harness = gateway(request, true);
      store = createStore(harness.gateway);
      const publish = vi.fn();
      store.subscribe(publish);
      store.activate(SidebarAttentionStoreOwner);
      harness.emitEvent("cron.inventory.changed", {});
      document.dispatchEvent(new Event("visibilitychange"));

      if (boundary === "disconnect") {
        harness.update({ phase: "reconnecting" });
      } else if (boundary === "replace") {
        harness.update({
          client: mockClient(inventoryRequest(() => cronPage("replacement"))),
        });
        await waitForFast(() => expect(store?.hasFailedAutomation).toBe(true));
      } else {
        store.dispose();
      }
      publish.mockClear();
      list.resolve(cronPage("retired"));
      auth.resolve(emptyAuth());
      await settleRefresh();

      expectCalls(request, 1, ["cron.list", "models.authStatus"]);
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it("reads each pending ID once per Inbox build and skips them without mentions", () => {
    store = createStore(gateway(respond({})).gateway);
    const mentions = store.activate(SidebarAttentionStoreOwner);
    const items = Array.from({ length: 100 }, (_, index) => inboxMention(`mention-${index}`));
    const ids = items.map((item) => item.id);
    let reads = 0;
    const dismissing = new Proxy(ids, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) {
          reads++;
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const snapshot = { ...mentions.snapshot, phase: "ready" as const, items, dismissing };
    const current = vi.spyOn(mentions, "snapshot", "get").mockReturnValue(snapshot);
    expect(sidebarInboxTabCounts(store.entries).mentions).toBe(0);
    expect(reads).toBe(ids.length);

    reads = 0;
    current.mockReturnValue({ ...snapshot, items: [] });
    expect(sidebarInboxTabCounts(store.entries).mentions).toBe(0);
    expect(reads).toBe(0);
  });

  it("preserves mention order and restores visibility on rollback or profile replacement", () => {
    store = createStore(gateway(respond({})).gateway);
    const mentions = store.activate(SidebarAttentionStoreOwner);
    const items = Object.freeze([inboxMention("c"), inboxMention("a"), inboxMention("b")]);
    const snapshot = { ...mentions.snapshot, phase: "ready" as const, items };
    const current = vi.spyOn(mentions, "snapshot", "get");
    current.mockReturnValue({ ...snapshot, dismissing: ["b"] });
    const visible = store.entries;
    expect(sidebarInboxTabCounts(visible).mentions).toBe(2);
    expect(visible.filter((entry) => entry.type === "mention")).toMatchObject([
      { mention: { id: "a" } },
      { mention: { id: "c" } },
    ]);

    current.mockReturnValue({ ...snapshot, dismissing: [], error: "Dismiss failed" });
    expect(sidebarInboxTabCounts(store.entries).mentions).toBe(3);
    current.mockReturnValue({ ...snapshot, dismissing: ["b"] });
    expect(sidebarInboxTabCounts(store.entries).mentions).toBe(2);
    const replacement = { ...inboxMention("b"), excerpt: "Another profile" };
    current.mockReturnValue({ ...snapshot, items: [replacement], dismissing: [] });
    expect(store.entries.filter((entry) => entry.type === "mention")).toMatchObject([
      { mention: replacement },
    ]);
  });

  it.each(["operator.read", "operator.sessions.read", "operator.sessions.write"])(
    "creates and retains one mention owner without broadening inventory access (%s)",
    async (scope) => {
      const mention = inboxMention("mention-first");
      let result = { gatewayInstanceId: "boot-a", revision: 1, items: [mention] };
      const request = respond({
        "mentions.list": () => result,
        "cron.list": () => ({ ...cronPage(), snapshotRevision: "lifecycle" }),
        "models.authStatus": () => emptyAuth(),
      });
      const harness = gateway(request);
      harness.update({
        hello: {
          type: "hello-ok",
          protocol: 1,
          server: { bootId: "boot-a", connId: "connection-a" },
          auth: { role: "operator", scopes: [scope] },
          features: { methods: ["mentions.list", "mentions.dismiss"] },
        },
        selfUser: { id: "bob", identity: { type: "profile", id: "bob" }, name: "Bob" },
      });
      store = createStore(harness.gateway);
      expect(request).not.toHaveBeenCalled();
      const mentions = store.activate(SidebarAttentionStoreOwner);
      expect(store.activate(SidebarAttentionStoreOwner)).toBe(mentions);
      await waitForFast(() => expect(mentions.snapshot.items).toEqual([mention]));
      expect(request.mock.calls.filter(([method]) => method === "mentions.list")).toHaveLength(1);
      if (scope !== "operator.read") {
        expect(request.mock.calls.map(([method]) => method)).toEqual(["mentions.list"]);
      }

      result = { ...result, revision: 2, items: [{ ...mention, id: "mention-second" }] };
      harness.emitEvent("mentions.changed", { gatewayInstanceId: "boot-a", revision: 2 });
      await waitForFast(() =>
        expect(store?.entries.filter((entry) => entry.type === "mention")).toMatchObject([
          { mention: { id: "mention-second" } },
        ]),
      );

      store.dispose();
      store = undefined;
      request.mockClear();
      harness.emitEvent("mentions.changed", { gatewayInstanceId: "boot-a", revision: 3 });
      await mentions.refresh();
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("clears reviewed local incidents offline without deleting their drafts", async () => {
    vi.stubGlobal("sessionStorage", createStorageMock());
    const request = respond({
      "cron.list": () => cronPage("failed-job"),
      "models.authStatus": () => missingAuth(1),
    });
    const client = mockClient(request);
    Object.defineProperties(client, {
      recoveryScope: { value: "owner-a" },
      recoveryScopeReady: { value: true },
    });
    const harness = createGatewayHarness(client);
    const host = {
      client,
      connected: true,
      settings: harness.gateway.connection,
      sessionKey: "agent:main:review",
    };
    const row = {
      id: "local-review",
      storageScope: outboxStorageScope(host),
      text: "private submission",
      createdAt: 1,
      sendState: "held" as const,
      sendRunId: "run-review",
    };
    expect(
      admitStoredChatComposerQueueItemResult(
        host,
        captureChatOutboxAdmission(host, host.sessionKey),
        row,
      ),
    ).toBe("admitted");
    const storedOutboxes = listStoredChatOutboxes(host);
    const storedRow = storedOutboxes[0]?.queue[0];
    expect(storedRow).toMatchObject({
      id: row.id,
      text: row.text,
      sessionKey: host.sessionKey,
      agentId: "main",
    });
    store = activate(harness);
    await import("../lib/chat/outbox-attention.ts");
    await waitForFast(() =>
      expect(store?.entries.map((entry) => entry.type)).toEqual(["outbox", "attention"]),
    );
    const hello = harness.gateway.snapshot.hello;
    const dismissal = store.entries[0]?.dismissal;
    expect(dismissal?.kind).toBe("outbox");
    expect(JSON.stringify(store.entries[0])).not.toContain("private submission");
    harness.update({ phase: "reconnecting", hello: null });
    const calls = request.mock.calls.length;
    expect(store.entries.map((entry) => entry.type)).toEqual(["outbox", "attention"]);
    expect(sidebarInboxTabCounts(store.entries)).toMatchObject({
      all: 2,
      system: 2,
    });
    store.dismiss(dismissal!);
    expect(store.entries.map((entry) => entry.type)).toEqual(["attention"]);
    expect(request.mock.calls).toHaveLength(calls);
    harness.update({ phase: "connected", hello });
    expect(store.entries.some((entry) => entry.type === "outbox")).toBe(false);
    expect(listStoredChatOutboxes(host)).toEqual(storedOutboxes);
    expect(
      updateStoredChatComposerQueueItems(host, host.sessionKey, [
        { expected: storedRow!, next: null },
      ]),
    ).toBe("committed");
    expect(store.entries.map((entry) => entry.type)).toEqual(["attention"]);
  });
});
