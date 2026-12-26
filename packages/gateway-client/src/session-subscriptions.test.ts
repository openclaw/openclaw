import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
} from "./protocol-request.js";
import {
  GatewaySessionMessageSubscriptionCoordinator as Coordinator,
  getGatewaySessionMessageSubscriptionCoordinator as getCoordinator,
  releaseGatewaySessionMessageSubscription as releaseSubscription,
  resetGatewaySessionMessageSubscriptionCoordinator as resetCoordinator,
} from "./session-subscriptions.js";
import {
  createClient,
  createStalledRequestClient,
  expectWire,
  expectWireCalls,
} from "./session-subscriptions.test-support.js";
import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "./timeouts.js";
afterEach(() => {
  vi.useRealTimers();
});
function approvalClient(replay: () => unknown) {
  return createClient(async (method, params) =>
    method === "sessions.messages.subscribe"
      ? { key: params.key, ...(params.includeApprovals ? { approvalReplay: replay() } : {}) }
      : {},
  );
}
function pendingApprovalClient() {
  const approval = createDeferred<unknown>();
  return {
    approval,
    ...createClient(async (method, params) => {
      if (method === "sessions.messages.unsubscribe") {
        return {};
      }
      return params.includeApprovals ? await approval.promise : { key: params.key };
    }),
  };
}
it("merges provisional and committed live-output interest without changing the wire observer", async () => {
  const admission = createDeferred<unknown>();
  const { coordinator, request } = createClient(async (method, params) =>
    method === "sessions.messages.subscribe" && !params.includeLiveToolOutput
      ? await admission.promise
      : { key: params.key },
  );
  const plainPending = coordinator.acquire("main");
  const inlinePending = coordinator.acquire("main", { includeLiveToolOutput: true });
  admission.resolve({ key: "main" });
  const [plain, inline] = await Promise.all([plainPending, inlinePending]);
  expect(plain.includeLiveToolOutput).toBeUndefined();
  expect(inline.includeLiveToolOutput).toBe(true);
  expectWireCalls(request, "subscribe", [{}, { includeLiveToolOutput: true }]);
  const secondInline = await coordinator.acquire("main", { includeLiveToolOutput: true });
  await coordinator.release(inline);
  expectWireCalls(request, "subscribe", [{}, { includeLiveToolOutput: true }]);
  await coordinator.release(secondInline);
  expectWireCalls(request, "subscribe", [{}, { includeLiveToolOutput: true }, {}]);
  const ids = request.mock.calls.map(([, params]) => params.subscriptionId);
  expect(new Set(ids).size).toBe(1);
  await coordinator.release(plain);
  expectWire(request, "unsubscribe");
});

it.each([false, true])(
  "drops a departed approval owner (live output: %s) while preserving the shared replay",
  async (includeLiveToolOutput) => {
    const { approval, coordinator, request } = pendingApprovalClient();
    const original = coordinator.acquire("main", { includeApprovals: true });
    const view = new AbortController();
    const joining = coordinator.acquire("main", {
      includeApprovals: true,
      includeLiveToolOutput,
      initialHistory: { limit: 20 },
      signal: view.signal,
    });
    view.abort();
    const replay = { approvals: [{ id: "pending" }] };
    approval.resolve({ key: "main", approvalReplay: replay });
    const owner = await original;
    await expect(joining).rejects.toMatchObject({ name: "AbortError" });
    expect(owner.approvalReplay).toEqual(replay);
    expectWireCalls(request, "subscribe", [{ includeApprovals: true }]);
    await coordinator.release(owner);
    expectWire(request, "unsubscribe");
  },
);

const approvals = { includeApprovals: true };
const liveApproval = { ...approvals, includeLiveToolOutput: true };
const subscribe = "sessions.messages.subscribe";
const unsubscribeMethod = "sessions.messages.unsubscribe";
it.each([false, true])(
  "isolates approval replay deadlines (inline first: %s)",
  async (inlineFirst) => {
    vi.useFakeTimers();
    const { client, request } = createStalledRequestClient(subscribe, "main");
    const coordinator = new Coordinator(client);
    request.mockResolvedValueOnce({ key: "main" });
    await coordinator.acquire("main");
    const approval = createDeferred<unknown>();
    if (!inlineFirst) {
      request.mockImplementationOnce(() => approval.promise);
    }
    const inline = { ...liveApproval, opening: { deadline: performance.now() + 500 } };
    const order = inlineFirst ? [inline, approvals] : [approvals, inline];
    const requests = order.map((options) => coordinator.acquire("main", options));
    const failure = { code: "CLIENT_TIMEOUT", requestSent: inlineFirst };
    const timeout = expect(requests[inlineFirst ? 0 : 1]).rejects.toMatchObject(failure);
    await vi.advanceTimersByTimeAsync(500);
    approval.resolve({ key: "main" });
    await timeout;
    expect(await requests[inlineFirst ? 1 : 0]).toMatchObject(approvals);
    expect(request.mock.lastCall?.[2]).toEqual({ timeoutMs: 30_000 });
    const observer = { key: "main", subscriptionId: request.mock.calls[0]?.[1].subscriptionId };
    expect(observer.subscriptionId).toEqual(expect.any(String));
    const sequence = inlineFirst ? [{}, liveApproval, null, {}, approvals] : [{}, approvals];
    expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual(
      sequence.map((p) => [p ? subscribe : unsubscribeMethod, { ...observer, ...p }]),
    );
  },
);

it("times out public bundled history without a compensating request", async () => {
  vi.useFakeTimers();
  const { client, request } = createStalledRequestClient(subscribe, "main");
  const timeoutMs = 30_000;
  const opening = new Coordinator(client).acquire("main", { initialHistory: { limit: 10 } });
  const failed = expect(opening).rejects.toMatchObject({ requestSent: true, timeoutMs });
  expect(request.mock.calls[0]?.[2]).toEqual({ timeoutMs, initialHistoryResponseWindow: true });
  await vi.advanceTimersByTimeAsync(timeoutMs);
  await failed;
  expect(request).toHaveBeenCalledTimes(1);
});

function lostOpening(method: string) {
  return new GatewayProtocolRequestTimeoutError({ method, timeoutMs: 45_000, requestSent: true });
}

it.each([false, true, "joining", "inline"] as const)(
  "releases every observer after a lost opening reply (%s)",
  async (mode) => {
    const cleanup = createDeferred();
    const observers = new Set<unknown>();
    const retainFailedCleanup = vi.fn<(retry: () => Promise<void>) => () => void>(() => () => {});
    const { coordinator, request } = createClient(async (method, params) => {
      if (method === "sessions.messages.unsubscribe") {
        if (mode === "joining" && !retainFailedCleanup.mock.calls.length) {
          throw new Error("busy");
        }
        observers.delete(params.subscriptionId);
        return cleanup.promise;
      }
      observers.add(params.subscriptionId);
      if (params.initialHistory || (mode === "inline" && params.includeLiveToolOutput)) {
        throw lostOpening(method);
      }
      return { key: params.key };
    });
    const opening = coordinator.acquire("main", {
      initialHistory: mode === "inline" ? undefined : { limit: 10 },
      includeLiveToolOutput: mode === "inline",
      includeApprovals: mode === true,
      opening: { timeoutMs: 45_000 },
      retainFailedCleanup,
    });
    const joining = mode === "joining" && coordinator.acquire("main", { mode: "narration" });
    await expect(opening).rejects.toMatchObject({ requestSent: true });
    if (mode === "joining") {
      await expect(joining).rejects.toMatchObject({ requestSent: true });
      await vi.waitFor(() => expect(retainFailedCleanup).toHaveBeenCalledOnce());
      void retainFailedCleanup.mock.calls[0]?.[0]();
    }
    expect(observers.size).toBe(0);
    const retry = { includeApprovals: mode === true, opening: { timeoutMs: 14_500 } };
    const reopened = coordinator.acquire("main", retry);
    expect([...observers]).toEqual([request.mock.calls[0]?.[1].subscriptionId]);
    cleanup.resolve();
    await coordinator.release(await reopened);
    expect(observers.size).toBe(0);
  },
);

const sidebarPeers = ["narration", "approval narration", "queued approval narration"];
const stalledPeers = ["boot narration", "queued boot approval narration", "missing narration"];
const failingPeers = ["busy narration", "held narration", "timeout narration"];
const fullPeers = ["full", "full approvals", "live", "inline"];
it.each([...sidebarPeers, ...failingPeers, ...stalledPeers, ...fullPeers])(
  "restores %s after two applied opening upgrades lose their replies",
  async (peer) => {
    let observer: Record<string, unknown> | undefined;
    const inflight = new Set<unknown>();
    vi.useFakeTimers();
    const cleanupByCaller = peer.includes("boot");
    const inline = peer === "inline" || cleanupByCaller;
    const restore = createDeferred<unknown>();
    const rejected = peer === "held narration" ? unsubscribeMethod : subscribe;
    const queued = peer.startsWith("queued");
    let busy = failingPeers.includes(peer);
    const { coordinator, client } = createClient(async (method, params) => {
      if (busy && !params.initialHistory && wire.mock.calls.length > 1 && method === rejected) {
        busy = false;
        throw peer === "timeout narration" ? lostOpening(method) : new Error("busy");
      }
      if (method === unsubscribeMethod) {
        observer = undefined;
        return inflight.delete(params.subscriptionId) ? createDeferred().promise : {};
      }
      observer = params;
      if (params.initialHistory || (inline && params.includeLiveToolOutput)) {
        inflight.add(params.subscriptionId);
        throw lostOpening(method);
      }
      const held = peer === "missing narration" && wire.mock.calls.length > 1;
      return held ? restore.promise : { key: params.key };
    });
    const wire = vi.spyOn(client, "request");
    const interest = {
      mode: peer.endsWith("narration") ? "narration" : undefined,
      includeApprovals: peer.includes("approval"),
      includeLiveToolOutput: peer === "live",
    } as const;
    const survivor = await coordinator.acquire("main", interest);
    const original = observer;
    const initialHistory = inline ? undefined : { limit: 8 };
    const viewer = { ...liveApproval, initialHistory, includeApprovals: !queued };
    for (const timeoutMs of [45_000, 14_500]) {
      const boot = cleanupByCaller && (await coordinator.acquire("main", approvals));
      const opening = { timeoutMs, deadline: performance.now() + timeoutMs, cleanupByCaller };
      const upgrade = coordinator.acquire("main", { ...viewer, opening });
      const replay = queued ? coordinator.acquire("main", interest) : undefined;
      const failed = expect(upgrade).rejects.toMatchObject({ requestSent: true });
      await Promise.all([failed, vi.advanceTimersByTimeAsync(timeoutMs)]);
      if (boot) {
        coordinator.abandon(boot);
      }
      await replay?.then((lease) => coordinator.release(lease));
      await vi.waitFor(() => expect([observer, inflight.size]).toEqual([original, 0]));
      expect.soft(wire.mock.lastCall?.[2]).toMatchObject({ background: true, timeoutMs: 30_000 });
    }
    restore.resolve({ key: "main" });
    await coordinator.release(await coordinator.acquire("main", { mode: "narration" }));
    await coordinator.release(survivor);
    expect(observer).toBeUndefined();
    expect(wire.mock.lastCall?.[2]).toEqual({ timeoutMs: 30_000 });
  },
);

it("unsubscribes when the only provisional owner leaves before admission", async () => {
  const { approval, coordinator, request } = pendingApprovalClient();
  const view = new AbortController();
  const pending = coordinator.acquire("main", { includeApprovals: true, signal: view.signal });
  view.abort();
  approval.resolve({ key: "main", approvalReplay: { approvals: [] } });
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expectWireCalls(request, "subscribe", [{ includeApprovals: true }]);
  expectWireCalls(request, "unsubscribe", [{}]);
});

it.each([false, true])(
  "re-establishes the same observer after canceled cleanup loses its reply (unsubscribe applied: %s)",
  async (applied) => {
    const admission = createDeferred();
    const observers = new Set<unknown>();
    const timeout = new GatewayProtocolRequestTimeoutError({
      method: "sessions.messages.unsubscribe",
      timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
      requestSent: applied,
    });
    let loseReply = true;
    const { coordinator, request } = createClient(async (method, params) => {
      if (method === "sessions.messages.subscribe") {
        observers.add(params.subscriptionId);
        await admission.promise;
        return { key: params.key };
      }
      if (loseReply) {
        loseReply = false;
        if (applied) {
          observers.delete(params.subscriptionId);
        }
        throw timeout;
      }
      observers.delete(params.subscriptionId);
      return {};
    });
    const view = new AbortController();
    const pending = coordinator.acquire("main", { includeApprovals: true, signal: view.signal });
    const id = request.mock.calls[0]?.[1].subscriptionId;
    view.abort();
    admission.resolve();
    await expect(pending).rejects.toBe(timeout);
    const reopened = await coordinator.acquire("main");
    expect([...observers]).toEqual([id]);
    expectWireCalls(request, "subscribe", [{ includeApprovals: true }, {}]);
    expect(request.mock.lastCall?.[1].subscriptionId).toBe(id);
    await coordinator.release(reopened);
    expect(observers.size).toBe(0);
  },
);

it("restores the full stream after a canceled chat's downgrade applies without a reply", async () => {
  const sent = createDeferred();
  const reply = createDeferred();
  const timeout = new GatewayProtocolRequestTimeoutError({
    method: "sessions.messages.subscribe",
    timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
    requestSent: true,
  });
  let gatewayMode: "narration" | "full" | undefined;
  let holdFull = true;
  let loseDowngrade = true;
  const { coordinator, request } = createClient(async (method, params) => {
    if (method === "sessions.messages.unsubscribe") {
      return {};
    }
    if (holdFull && !params.mode) {
      holdFull = false;
      sent.resolve();
      await reply.promise;
    }
    gatewayMode = params.mode === "narration" ? "narration" : "full";
    if (!holdFull && loseDowngrade && params.mode === "narration") {
      loseDowngrade = false;
      throw timeout;
    }
    return { key: params.key };
  });
  const sidebar = await coordinator.acquire("main", { mode: "narration", includeApprovals: true });
  const view = new AbortController();
  const pending = coordinator.acquire("main", { signal: view.signal });
  await sent.promise;
  view.abort();
  reply.resolve();
  await expect(pending).rejects.toBe(timeout);
  expect(gatewayMode).toBe("narration");
  request.mockRejectedValueOnce(timeout);
  await expect(coordinator.acquire("main")).rejects.toBe(timeout);
  expect(request).toHaveBeenCalledTimes(4);
  const reopened = await coordinator.acquire("main");
  expect(gatewayMode).toBe("full");
  expectWire(request, "subscribe", { includeApprovals: true });
  expect(new Set(request.mock.calls.map(([, params]) => params.subscriptionId)).size).toBe(1);
  await coordinator.release(reopened);
  await coordinator.release(sidebar);
  expectWireCalls(request, "unsubscribe", [{}]);
});

it.each(["none", "approvals", "history"] as const)(
  "samples surviving history demand when dispatching a queued replay (peer: %s)",
  async (peer) => {
    const sent = createDeferred();
    const reply = createDeferred();
    const firstQuery = { limit: 10 };
    const peerQuery = { limit: 30 };
    const replay = { approvals: [{ id: "still-pending" }] };
    const { coordinator, request } = createClient(async (_method, params) => {
      if (params.initialHistory && !params.includeApprovals) {
        sent.resolve();
        await reply.promise;
      }
      return {
        key: params.key,
        ...(params.includeApprovals ? { approvalReplay: replay } : {}),
        ...(params.initialHistory
          ? { initialHistory: { ok: true, payload: params.initialHistory } }
          : {}),
      };
    });
    const sidebar = await coordinator.acquire("main", { mode: "narration" });
    const first = coordinator.acquire("main", { initialHistory: firstQuery });
    await sent.promise;
    const view = new AbortController();
    const departed = coordinator.acquire("main", {
      includeApprovals: true,
      initialHistory: { limit: 20 },
      signal: view.signal,
    });
    const surviving =
      peer === "none"
        ? undefined
        : coordinator.acquire("main", {
            includeApprovals: true,
            ...(peer === "history" ? { initialHistory: peerQuery } : {}),
          });
    await Promise.resolve();
    view.abort();
    reply.resolve();
    const firstOwner = await first;
    await expect(departed).rejects.toMatchObject({ name: "AbortError" });
    expect(firstOwner.initialHistory).toEqual({ ok: true, payload: firstQuery });
    const peerOwner = await surviving;
    if (peerOwner) {
      expect(peerOwner.approvalReplay).toEqual(replay);
      expect(peerOwner.initialHistory).toEqual(
        peer === "history" ? { ok: true, payload: peerQuery } : undefined,
      );
    }
    expectWireCalls(request, "subscribe", [
      { mode: "narration" },
      { initialHistory: firstQuery },
      ...(peerOwner
        ? [{ includeApprovals: true, ...(peer === "history" ? { initialHistory: peerQuery } : {}) }]
        : []),
    ]);
    if (peerOwner) {
      await coordinator.release(peerOwner);
    }
    await coordinator.release(firstOwner);
    await coordinator.release(sidebar);
    expectWireCalls(request, "unsubscribe", [{}]);
  },
);

it("drops a canceled history upgrade queued behind another viewer's request", async () => {
  const sent = createDeferred();
  const reply = createDeferred<{ key: string }>();
  const { coordinator, request } = createClient(async (_method, params) => {
    if (params.initialHistory) {
      sent.resolve();
      return reply.promise;
    }
    return { key: params.key };
  });
  const sidebar = await coordinator.acquire("main", { mode: "narration" });
  const first = coordinator.acquire("main", { initialHistory: { limit: 10 } });
  await sent.promise;
  const view = new AbortController();
  const queued = coordinator.acquire("main", {
    initialHistory: { limit: 20 },
    signal: view.signal,
  });
  await Promise.resolve();
  view.abort();
  reply.resolve({ key: "main" });
  const owner = await first;
  await expect(queued).rejects.toMatchObject({ name: "AbortError" });
  expectWireCalls(request, "subscribe", [{ mode: "narration" }, { initialHistory: { limit: 10 } }]);
  await coordinator.release(owner);
  await coordinator.release(sidebar);
  expectWire(request, "unsubscribe");
});

it("replays pending approvals for a viewer that reopens after a queued replay was skipped", async () => {
  const replay = { approvals: [{ id: "still-pending" }] };
  const { coordinator, request } = approvalClient(() => replay);
  const sidebar = await coordinator.acquire("main", { mode: "narration" });
  const sent = createDeferred();
  const reply = createDeferred<unknown>();
  request.mockImplementationOnce(async () => {
    sent.resolve();
    return await reply.promise;
  });
  const full = coordinator.acquire("main");
  await sent.promise;
  const view = new AbortController();
  const departed = expect(
    coordinator.acquire("main", { includeApprovals: true, signal: view.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  await Promise.resolve();
  view.abort();
  const reopen = full.then(() => coordinator.acquire("main", { includeApprovals: true }));
  reply.resolve({ key: "main" });
  const viewer = await reopen;
  await departed;
  expect(viewer.approvalReplay).toEqual(replay);
  expectWireCalls(request, "subscribe", [{ mode: "narration" }, {}, { includeApprovals: true }]);
  await coordinator.release(sidebar);
  await coordinator.release(await full);
  expectWireCalls(request, "unsubscribe", []);
  await coordinator.release(viewer);
  expectWireCalls(request, "unsubscribe", [{}]);
});

it("restores narration when a shared replay has already sampled a departing full viewer", async () => {
  const { approval, coordinator, request } = pendingApprovalClient();
  const sidebar = await coordinator.acquire("main", { mode: "narration" });
  const view = new AbortController();
  const replay = coordinator.acquire("main", { mode: "narration", includeApprovals: true });
  queueMicrotask(() => view.abort());
  const departed = expect(
    coordinator.acquire("main", { signal: view.signal }),
  ).rejects.toMatchObject({
    name: "AbortError",
  });
  await Promise.resolve();
  expectWire(request, "subscribe", { includeApprovals: true });
  approval.resolve({ key: "main", approvalReplay: { approvals: [] } });
  const peer = await replay;
  await departed;
  expect(peer.mode).toBe("narration");
  expectWireCalls(request, "subscribe", [
    { mode: "narration" },
    { includeApprovals: true },
    { mode: "narration", includeApprovals: true },
  ]);
  await coordinator.release(peer);
  await coordinator.release(sidebar);
  expectWireCalls(request, "unsubscribe", [{}]);
});

it("settles the final plain release after a failed provisional output/approval admission", async () => {
  const { approval, coordinator, request } = pendingApprovalClient();
  const plain = await coordinator.acquire("main");
  const inline = coordinator.acquire("main", {
    includeLiveToolOutput: true,
    includeApprovals: true,
  });
  const release = coordinator.release(plain);
  approval.reject(new Error("approval replay unavailable"));
  await expect(inline).rejects.toThrow("approval replay unavailable");
  await release;
  expectWireCalls(request, "subscribe", [
    {},
    { includeApprovals: true, includeLiveToolOutput: true },
  ]);
  expectWire(request, "unsubscribe");
});

it.each([
  { ok: true as const, payload: { messages: [{ role: "assistant", content: "initial" }] } },
  { ok: false as const, error: { code: "UNAVAILABLE", message: "history unavailable" } },
])("keeps an initial history outcome with its acquiring viewer ($ok)", async (initialHistory) => {
  const { coordinator, request } = createClient(async () => ({ key: "main", initialHistory }));
  const first = await coordinator.acquire("main", {
    initialHistory: { limit: 80, cursor: "first" },
  });
  const later = await coordinator.acquire("main", {
    initialHistory: { limit: 20, cursor: "later" },
  });
  expect(first.initialHistory).toEqual(initialHistory);
  expect(later).not.toHaveProperty("initialHistory");
  expectWireCalls(request, "subscribe", [{ initialHistory: { limit: 80, cursor: "first" } }]);
  await coordinator.release(first);
  await coordinator.release(later);
  expectWire(request, "unsubscribe");
});
it.each([false, true])(
  "returns fresh initial history to the viewer upgrading sidebar narration (approvals: %s)",
  async (includeApprovals) => {
    const fresh = { ok: true, payload: { messages: ["saved answer"] } };
    const query = { limit: 20 };
    const { coordinator, request } = createClient(async (_method, params) => ({
      key: params.key,
      ...(params.initialHistory ? { initialHistory: fresh } : {}),
    }));
    const sidebar = await coordinator.acquire("main", { mode: "narration" });
    const viewer = coordinator.acquire("main", { includeApprovals, initialHistory: query });
    const peer = coordinator.acquire("main", { mode: "narration", includeApprovals });
    expect((await viewer).initialHistory).toEqual(fresh);
    expect(await peer).not.toHaveProperty("initialHistory");
    expect(sidebar).not.toHaveProperty("initialHistory");
    expectWireCalls(request, "subscribe", [
      { mode: "narration" },
      { initialHistory: query, ...(includeApprovals ? { includeApprovals: true } : {}) },
    ]);
  },
);
it("coalesces configured main aliases before the first canonical acknowledgment", async () => {
  const requestedKey = "agent:ops:main";
  const canonicalKey = "agent:ops:work";
  const acknowledgement = createDeferred<unknown>();
  const { coordinator, request } = createClient(async (method) =>
    method === "sessions.messages.subscribe" ? await acknowledgement.promise : {},
  );
  const requested = coordinator.acquire(requestedKey);
  const canonical = coordinator.acquire(canonicalKey);
  expectWireCalls(request, "subscribe", [{ key: requestedKey }]);
  acknowledgement.resolve({ key: canonicalKey });
  const [first, second] = await Promise.all([requested, canonical]);
  expect(first).not.toBe(second);
  expect([first.key, second.key]).toEqual([canonicalKey, canonicalKey]);
  expectWireCalls(request, "subscribe", [{ key: requestedKey }]);
  await coordinator.release(first);
  expectWireCalls(request, "unsubscribe", []);
  await coordinator.release(second);
  expectWireCalls(request, "unsubscribe", [{ key: canonicalKey }]);
});
it("upgrades a provisional canonical alias without creating a competing plain observer", async () => {
  const acknowledgement = createDeferred<unknown>();
  const replay = { approvals: [{ id: "approval-after-ack" }] };
  const { coordinator, request } = createClient(async (method, params) => {
    if (method === "sessions.messages.unsubscribe") {
      return {};
    }
    if (params.includeApprovals) {
      return { key: "agent:main:main", approvalReplay: replay };
    }
    return await acknowledgement.promise;
  });
  const requested = coordinator.acquire("main");
  const approval = coordinator.acquire("agent:main:main", { includeApprovals: true });
  expect(request).toHaveBeenCalledOnce();
  acknowledgement.resolve({ key: "agent:main:main" });
  const [plain, upgraded] = await Promise.all([requested, approval]);
  expect(upgraded.approvalReplay).toEqual(replay);
  expect(request).toHaveBeenCalledTimes(2);
  expectWire(request, "subscribe", { key: "agent:main:main", includeApprovals: true });
  await coordinator.release(plain);
  expect(request).toHaveBeenCalledTimes(2);
  await coordinator.release(upgraded);
  expect(request).toHaveBeenCalledTimes(3);
  expectWire(request, "unsubscribe", { key: "agent:main:main" });
});
it("keeps unacknowledged subscriptions isolated by canonical agent", async () => {
  const acknowledgement = createDeferred<unknown>();
  const { coordinator, request } = createClient(async (_method, params) =>
    params.agentId === "main" ? await acknowledgement.promise : { key: params.key },
  );
  const main = coordinator.acquire("global", { agentId: "main", includeLiveToolOutput: true });
  const research = await coordinator.acquire("global", { agentId: "research" });
  expect(research).toEqual({ key: "global", agentId: "research" });
  expectWireCalls(request, "subscribe", [
    { key: "global", agentId: "main", includeLiveToolOutput: true },
    { key: "global", agentId: "research" },
  ]);
  acknowledgement.resolve({ key: "global" });
  await expect(main).resolves.toEqual({
    key: "global",
    agentId: "main",
    includeLiveToolOutput: true,
  });
});
it("subscribes another session before its agent's stalled subscription times out", async () => {
  vi.useFakeTimers();
  const { client, request } = createStalledRequestClient("sessions.messages.subscribe", "stalled");
  const coordinator = new Coordinator(client);
  let failure: unknown;
  void coordinator.acquire("stalled").catch((error: unknown) => {
    failure = error;
  });
  const recovered = coordinator.acquire("healthy");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenNthCalledWith(
    2,
    "sessions.messages.subscribe",
    { subscriptionId: expect.any(String), key: "healthy" },
    { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
  );
  await expect(recovered).resolves.toEqual({ key: "healthy", agentId: null });
  expect(failure).toBeUndefined();
  await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS);
  expect(failure).toBeInstanceOf(GatewayProtocolRequestTimeoutError);
  expect(request).toHaveBeenCalledTimes(2);
});
it("keeps a timed-out final unsubscribe retryable on its original lease", async () => {
  vi.useFakeTimers();
  const { client, request } = createStalledRequestClient("sessions.messages.unsubscribe", "main");
  const coordinator = new Coordinator(client);
  const subscription = await coordinator.acquire("main");
  let failure: unknown;
  void coordinator.release(subscription).catch((error: unknown) => {
    failure = error;
  });
  await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS);
  expect(failure).toBeInstanceOf(GatewayProtocolRequestTimeoutError);
  await expect(coordinator.release(subscription)).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(3);
});
it.each([
  new GatewayProtocolRequestError({ retryable: true }),
  new GatewayProtocolRequestTimeoutError({
    method: "sessions.messages.unsubscribe",
    timeoutMs: 30_000,
    requestSent: false,
  }),
])("shares an observer when the failed unsubscribe did not commit: %s", async (error) => {
  const { coordinator, request } = createClient();
  const original = await coordinator.acquire("main");
  request.mockRejectedValueOnce(error);
  await expect(coordinator.release(original)).rejects.toBe(error);
  const replacement = await coordinator.acquire("main");
  await coordinator.release(original);
  expect(request).toHaveBeenCalledTimes(2);
  await coordinator.release(replacement);
  expect(request).toHaveBeenCalledTimes(3);
});
it("shares final release settlement before acquiring a replacement", async () => {
  const unsubscribe = createDeferred<unknown>();
  const { coordinator, request } = createClient(async (method, params) =>
    method === "sessions.messages.subscribe" ? { key: params.key } : await unsubscribe.promise,
  );
  const first = await coordinator.acquire("main");
  const release = coordinator.release(first);
  expect(coordinator.release(first)).toBe(release);
  const options = { includeApprovals: false };
  const replacement = coordinator.acquire("main", options);
  options.includeApprovals = true;
  expect(request).toHaveBeenCalledTimes(2);
  unsubscribe.resolve({});
  await release;
  await expect(replacement).resolves.toEqual({ key: "main", agentId: null });
  expect(request).toHaveBeenCalledTimes(3);
  expectWire(request, "subscribe");
});
it("shares approval upgrades without downgrade and refreshes a reopened pane", async () => {
  let replay: { approvals: { id: string }[] } = { approvals: [{ id: "approval-2" }] };
  const { coordinator, request } = approvalClient(() => replay);
  const plain = await coordinator.acquire("main");
  const [firstApproval, secondApproval] = await Promise.all([
    coordinator.acquire("main", { includeApprovals: true }),
    coordinator.acquire("main", { includeApprovals: true }),
  ]);
  const laterPlain = await coordinator.acquire("main");
  expect(request).toHaveBeenCalledTimes(2);
  expectWireCalls(request, "subscribe", [{}, { includeApprovals: true }]);
  expect([firstApproval.approvalReplay, secondApproval.approvalReplay]).toEqual([replay, replay]);
  await coordinator.release(firstApproval);
  await coordinator.release(secondApproval);
  await coordinator.release(plain);
  expect(request).toHaveBeenCalledTimes(2);
  replay = { approvals: [] };
  const reopened = await coordinator.acquire("main", { includeApprovals: true });
  expect(reopened.approvalReplay).toEqual(replay);
  await coordinator.release(laterPlain);
  expect(request).toHaveBeenCalledTimes(3);
  await coordinator.release(reopened);
  expectWireCalls(request, "unsubscribe", [{}]);
});
it("preserves the plain observer when an approval upgrade is unauthorized", async () => {
  let rejectApproval = true;
  const { coordinator, request } = approvalClient(() => {
    if (rejectApproval) {
      throw new Error("operator.approvals scope required");
    }
    return { approvals: [] };
  });
  const plain = await coordinator.acquire("main");
  await expect(coordinator.acquire("main", { includeApprovals: true })).rejects.toThrow(
    "operator.approvals scope required",
  );
  expect(request).toHaveBeenCalledTimes(2);
  const anotherPlain = await coordinator.acquire("main");
  expect(request).toHaveBeenCalledTimes(2);
  rejectApproval = false;
  await expect(coordinator.acquire("main", { includeApprovals: true })).resolves.toMatchObject({
    includeApprovals: true,
    approvalReplay: { approvals: [] },
  });
  expect(request).toHaveBeenCalledTimes(3);
  await coordinator.release(plain);
  await coordinator.release(anotherPlain);
});
it("lets concurrent plain observers recover when the first approval request is unauthorized", async () => {
  const { approval, coordinator, request } = pendingApprovalClient();
  const denied = coordinator.acquire("main", { includeApprovals: true });
  const firstPlain = coordinator.acquire("main");
  const secondPlain = coordinator.acquire("main");
  approval.reject(new Error("operator.approvals scope required"));
  await expect(denied).rejects.toThrow("operator.approvals scope required");
  await expect(Promise.all([firstPlain, secondPlain])).resolves.toEqual([
    { key: "main", agentId: null },
    { key: "main", agentId: null },
  ]);
  expect(request).toHaveBeenCalledTimes(2);
  expectWireCalls(request, "subscribe", [{ includeApprovals: true }, {}]);
});
it("releases the last plain owner after its provisional approval upgrade fails", async () => {
  const { approval, coordinator, request } = pendingApprovalClient();
  const plain = await coordinator.acquire("main");
  const pendingApproval = coordinator.acquire("main", { includeApprovals: true });
  void pendingApproval.catch(() => undefined);
  await Promise.resolve();
  const release = coordinator.release(plain);
  approval.reject(new Error("approval replay unavailable"));
  await expect(pendingApproval).rejects.toThrow("approval replay unavailable");
  await expect(release).resolves.toBeUndefined();
  expectWire(request, "unsubscribe");
  expect(request).toHaveBeenCalledTimes(3);
});
it("retires an old generation without unsubscribing a replacement connection", async () => {
  const { client, request } = createClient();
  const firstCoordinator = getCoordinator(client);
  const oldLease = await firstCoordinator.acquire("main");
  resetCoordinator(client);
  const nextCoordinator = getCoordinator(client);
  expect(nextCoordinator).not.toBe(firstCoordinator);
  const replacement = await nextCoordinator.acquire("main");
  await expect(releaseSubscription(oldLease)).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  await releaseSubscription(replacement);
  expect(request).toHaveBeenCalledTimes(3);
  expectWire(request, "unsubscribe");
});
it("rejects a subscribe acknowledgment from a retired connection", async () => {
  const response = createDeferred<unknown>();
  const { client, request } = createClient(async () => await response.promise);
  const coordinator = getCoordinator(client);
  const pending = coordinator.acquire("main");
  resetCoordinator(client);
  response.resolve({ key: "main" });
  await expect(pending).rejects.toThrow("replaced Gateway connection");
  expect(request).toHaveBeenCalledOnce();
});
it("configures a cached coordinator before sharing UI session aliases", async () => {
  const { client, request } = createClient(async (method) =>
    method === "sessions.messages.subscribe" ? { key: "agent:main:main" } : {},
  );
  getCoordinator(client);
  const keysEquivalent = (left: string, right: string) =>
    left.toLowerCase() === right.toLowerCase();
  const configured = getCoordinator(client, {
    keysEquivalent,
  });
  const [first, second] = await Promise.all([
    configured.acquire("MAIN"),
    getCoordinator(client, { keysEquivalent }).acquire("main"),
  ]);
  expect(first).not.toBe(second);
  expectWireCalls(request, "subscribe", [{ key: "MAIN" }]);
  expect([first.key, second.key]).toEqual(["agent:main:main", "agent:main:main"]);
  expect(() =>
    getCoordinator(client, {
      keysEquivalent: (left, right) => left === right,
    }),
  ).toThrow("key equivalence cannot change for an active connection");
  await releaseSubscription(first);
  expect(request).toHaveBeenCalledOnce();
  await releaseSubscription(second);
  expect(request).toHaveBeenCalledTimes(2);
  expectWire(request, "unsubscribe", { key: "agent:main:main" });
});
