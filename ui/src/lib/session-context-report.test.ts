// @vitest-environment jsdom
import {
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { asNullableObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import type { SessionSystemPromptReport } from "../../../src/config/sessions/session-system-prompt-report.js";
import { createDeferredCore } from "../../../src/shared/deferred.js";
import { createApplicationGateway } from "../test-helpers/application-context-fixtures.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { sessionContextReportsForGateway } from "./session-context-report.ts";

const target = {
  sessionKey: "agent:main:context",
  agentId: "main",
  sessionId: "incarnation",
  model: "example-model",
  provider: "example",
  used: 50000,
};
const report: SessionSystemPromptReport = {
  source: "run",
  generatedAt: 1,
  sessionId: target.sessionId,
  model: target.model,
  provider: target.provider,
  systemPrompt: { chars: 40000, projectContextChars: 16000, nonProjectContextChars: 24000 },
  injectedWorkspaceFiles: [],
  skills: { promptChars: 8000, entries: [] },
  tools: { listChars: 0, schemaChars: 12000, entries: [] },
};
const response = (value: SessionSystemPromptReport = report) => ({
  sessions: [{ key: target.sessionKey, sessionId: target.sessionId, contextWeight: value }],
});
function setup(...reads: Promise<ReturnType<typeof response>>[]) {
  const request = createGatewayRequestMock();
  for (const read of reads) {
    request.mockReturnValueOnce(read);
  }
  const { gateway, publish } = createApplicationGateway();
  const client = createTestGatewayClient(request);
  publish({
    ...gateway.snapshot,
    phase: "connected",
    client,
    hello: gatewayHelloForMethods([]),
  });
  return { gateway, publish, request, store: sessionContextReportsForGateway(gateway) };
}

it.each([true, false])(
  "keeps reports bound to exact stored keys and agents (session IDs known: %s)",
  async (knownSessionIds) => {
    const selections = [
      { sessionKey: "global", agentId: "main", sessionId: "raw-main" },
      { sessionKey: "agent:main:global", agentId: "main", sessionId: "literal-main" },
      { sessionKey: "global", agentId: "research", sessionId: "raw-research" },
    ];
    const rows = selections.map((selection, index) => ({
      key: selection.sessionKey,
      agentId: selection.agentId,
      sessionId: selection.sessionId,
      contextWeight: { ...report, sessionId: selection.sessionId, generatedAt: index + 1 },
    }));
    const pending = rows.map(() => createDeferredCore<{ sessions: typeof rows }>());
    const { store, request } = setup();
    request.mockImplementation((_method, params) => {
      const query = asNullableObjectRecord(params);
      const index = rows.findIndex(
        (row) => row.key === query?.key && row.agentId === query?.agentId,
      );
      return index < 0 ? Promise.resolve({ sessions: [] }) : pending[index]!.promise;
    });
    const targets = selections.map((selection) => ({
      sessionKey: selection.sessionKey,
      agentId: selection.agentId,
      sessionId: knownSessionIds ? selection.sessionId : undefined,
      model: target.model,
      provider: target.provider,
      used: target.used,
    }));
    const owners = targets.map(() => ({}));
    onTestFinished(() => owners.forEach((owner) => store.unwatch(owner)));
    targets.forEach((selected, index) => store.watch(owners[index]!, selected));
    const reads = targets.map((selected) => store.refresh(selected));
    for (const index of [2, 1, 0]) {
      pending[index]!.resolve({ sessions: [rows[index]!] });
    }
    await Promise.all(reads);
    expect(request).toHaveBeenCalledTimes(3);
    targets.forEach((selected, index) => {
      expect(store.get(selected).report).toEqual(rows[index]!.contextWeight);
    });

    request.mockResolvedValueOnce({ sessions: [{ ...rows[0], contextWeight: null }] });
    await store.refresh(targets[0]!);
    expect(store.get(targets[0]!).report).toBeNull();
    expect(store.get(targets[1]!).report).toEqual(rows[1]!.contextWeight);
  },
);

it("does not read restricted context breakdowns and retires results across scope changes", async () => {
  const { gateway, publish, request, store } = setup();
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  const setScopes = (scopes: string[]) =>
    publish({
      ...gateway.snapshot,
      hello: gatewayHelloForMethods([], scopes),
    });
  request.mockResolvedValue(response());
  setScopes(["operator.sessions.read"]);
  store.watch(owner, target);
  store.watch(owner, { ...target, used: target.used + 100 });
  await store.refresh(target);
  expect(request).not.toHaveBeenCalled();
  expect(store.get(target)).toMatchObject({ report: null, loading: false, failed: false });
  setScopes(["operator.read"]);
  await store.refresh(target);
  expect(store.get(target).report).toEqual(report);
  const pending = createDeferredCore<ReturnType<typeof response>>();
  request.mockReturnValueOnce(pending.promise);
  const read = store.refresh(target);
  setScopes(["operator.sessions.read"]);
  pending.resolve(response());
  await read;
  expect(store.get(target)).toMatchObject({ report: null, loading: false, failed: false });
  const calls = request.mock.calls.length;
  await store.refresh(target);
  expect(request).toHaveBeenCalledTimes(calls);
  setScopes(["operator.read"]);
  await store.refresh(target);
  expect(store.get(target).report).toEqual(report);
});

it("shares pending reads, cached tab return and explicit refresh while releasing final demand", async () => {
  const initial = createDeferredCore<ReturnType<typeof response>>();
  const updated = createDeferredCore<ReturnType<typeof response>>();
  const latest = createDeferredCore<ReturnType<typeof response>>();
  const retired = createDeferredCore<ReturnType<typeof response>>();
  const { request, store } = setup(initial.promise, updated.promise);
  const panel = {};
  const popover = {};
  store.watch(panel, target, false);
  expect(request).not.toHaveBeenCalled();
  store.watch(panel, target);
  store.watch(popover, { ...target });
  const first = store.refresh(target);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    key: target.sessionKey,
    agentId: "main",
    includeContextWeight: true,
  });
  initial.resolve(response());
  await first;
  expect(store.get(target).report).toEqual(report);
  store.watch(panel, target, false);
  store.watch(popover, target, false);
  store.watch(panel, target);
  expect(request).toHaveBeenCalledTimes(1);
  expect(store.get(target).report).toEqual(report);
  const nextTarget = { ...target, used: 51000 };
  store.watch(panel, nextTarget);
  store.watch(popover, nextTarget);
  const refresh = store.refresh(nextTarget);
  expect(store.refresh(nextTarget)).toBe(refresh);
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.get(nextTarget).report).toEqual(report);
  request.mockReturnValueOnce(latest.promise);
  const finalTarget = { ...nextTarget, used: 53000 };
  store.watch(panel, { ...nextTarget, used: 52000 });
  store.watch(panel, finalTarget);
  store.watch(popover, finalTarget);
  expect(request).toHaveBeenCalledTimes(2);
  updated.resolve(response({ ...report, generatedAt: 2 }));
  await refresh;
  expect(request).toHaveBeenCalledTimes(3);
  expect(store.get(finalTarget)).toMatchObject({ report: { generatedAt: 2 }, loading: true });
  const finalRead = store.refresh(finalTarget);
  latest.resolve(response({ ...report, generatedAt: 3 }));
  await finalRead;
  expect(store.get(finalTarget).report?.generatedAt).toBe(3);
  request.mockRejectedValueOnce(
    new GatewayProtocolRequestError({ code: "UNAVAILABLE", retryable: true }),
  );
  await store.refresh(finalTarget);
  expect(store.get(finalTarget)).toMatchObject({
    report: { generatedAt: 3 },
    failed: true,
    loading: false,
  });
  request.mockRejectedValueOnce(new GatewayProtocolRequestError({ code: "FORBIDDEN" }));
  await store.refresh(finalTarget);
  expect(store.get(finalTarget)).toMatchObject({ report: null, failed: true });
  request.mockReturnValueOnce(retired.promise);
  const pending = store.refresh(finalTarget);
  const signal = request.mock.calls[5]?.[2]?.signal;
  store.unwatch(panel);
  expect(signal?.aborted).toBe(false);
  store.unwatch(popover);
  expect(signal?.aborted).toBe(true);
  retired.resolve(response({ ...report, generatedAt: 3 }));
  await pending;
  expect(store.get(finalTarget).report).toBeNull();
});

it("fences a pending response across same-client reconnect and reloads only active readers", async () => {
  const old = createDeferredCore<ReturnType<typeof response>>();
  const fresh = createDeferredCore<ReturnType<typeof response>>();
  const { gateway, publish, request, store } = setup(old.promise, fresh.promise);
  const owner = {};
  store.watch(owner, target);
  const oldRead = store.refresh(target);
  const connected = gateway.snapshot;
  publish({ ...connected, phase: "reconnecting" });
  expect(request.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  expect(store.get(target)).toMatchObject({ report: null, offline: true, loading: false });
  publish(connected);
  const freshRead = store.refresh(target);
  expect(request).toHaveBeenCalledTimes(2);
  old.resolve(response());
  await oldRead;
  expect(store.get(target).report).toBeNull();
  expect(store.get(target).loading).toBe(true);
  fresh.resolve(response({ ...report, generatedAt: 2 }));
  await freshRead;
  expect(store.get(target).report?.generatedAt).toBe(2);
  store.watch(owner, target, false);
  publish({ ...connected, phase: "reconnecting" });
  publish(connected);
  expect(request).toHaveBeenCalledTimes(2);
  store.unwatch(owner);
});

it("paints the last known breakdown on remount and reconnect, never across scopes", async () => {
  const { gateway, publish, request, store } = setup();
  const withCost = (value: SessionSystemPromptReport) => ({
    sessions: [
      {
        key: target.sessionKey,
        sessionId: target.sessionId,
        contextWeight: value,
        usage: { totalCost: 1.5, missingCostEntries: 0, input: 10, output: 5 },
      },
    ],
  });
  const first = {};
  request.mockResolvedValueOnce(withCost(report));
  store.watch(first, target);
  await store.refresh(target);
  store.unwatch(first);

  const pending = createDeferredCore<ReturnType<typeof withCost>>();
  request.mockReturnValueOnce(pending.promise);
  const second = {};
  onTestFinished(() => store.unwatch(second));
  const later = { ...target, used: target.used + 4000 };
  store.watch(second, later);
  expect(store.get(later)).toMatchObject({
    report,
    cost: { usd: 1.5, partial: true, cacheHitRate: null },
    loading: true,
  });
  expect(store.get({ ...later, sessionId: "other" })).toMatchObject({ report: null, cost: null });
  expect(store.get({ ...later, model: "other-model" }).report).toBeNull();
  pending.resolve(withCost({ ...report, generatedAt: 2 }));
  await store.refresh(later);
  expect(store.get(later)).toMatchObject({
    report: { generatedAt: 2 },
    cost: { partial: false },
    loading: false,
  });

  const connected = gateway.snapshot;
  publish({ ...connected, phase: "reconnecting" });
  expect(store.get(later)).toMatchObject({ report: { generatedAt: 2 }, offline: true });
  request.mockReturnValueOnce(new Promise(() => {}));
  publish(connected);
  expect(store.get(later)).toMatchObject({
    report: { generatedAt: 2 },
    cost: { usd: 1.5 },
    loading: true,
  });

  publish({ ...connected, hello: gatewayHelloForMethods([], ["operator.sessions.read"]) });
  request.mockResolvedValueOnce(withCost(report));
  publish(connected);
  expect(store.get(later)).toMatchObject({ report: null, cost: null });
  await store.refresh(later);
  expect(store.get(later).report).toEqual(report);
  store.unwatch(second);
  expect(store.get(later).report).toEqual(report);
  Object.assign(gateway, { connectionRevision: gateway.connectionRevision + 1 });
  expect(store.get(later)).toMatchObject({ report: null, cost: null });
  request.mockReturnValue(new Promise(() => {}));
  store.watch(second, later);
  expect(store.get(later)).toMatchObject({ report: null, cost: null });
});

it("shows a read that lands after the token count moved, then refreshes the total once", async () => {
  const first = createDeferredCore<ReturnType<typeof response>>();
  const second = createDeferredCore<ReturnType<typeof response>>();
  const { request, store } = setup(first.promise, second.promise);
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  const latest = { ...target, used: target.used + 16_000 };
  store.watch(owner, { ...target, used: target.used + 8_000 });
  store.watch(owner, latest);
  expect(request).toHaveBeenCalledTimes(1);
  const read = store.refresh(latest);
  first.resolve(response());
  await read;
  expect(store.get(latest)).toMatchObject({ report, loading: true });
  expect(request).toHaveBeenCalledTimes(2);
  const refresh = store.refresh(latest);
  second.resolve(response({ ...report, generatedAt: 2 }));
  await refresh;
  expect(store.get(latest)).toMatchObject({ report: { generatedAt: 2 }, loading: false });
  expect(request).toHaveBeenCalledTimes(2);
});

it("keeps a total provisional when the token count returns to the requested value mid-read", async () => {
  const priced = (generatedAt: number, totalCost: number) => ({
    sessions: [
      {
        key: target.sessionKey,
        sessionId: target.sessionId,
        contextWeight: { ...report, generatedAt },
        usage: {
          totalCost,
          missingCostEntries: 0,
          input: 10,
          output: 5,
          cacheRead: 30,
          cacheWrite: 0,
        },
      },
    ],
  });
  const held = createDeferredCore<ReturnType<typeof priced>>();
  const final = createDeferredCore<ReturnType<typeof priced>>();
  const request = createGatewayRequestMock();
  request.mockResolvedValueOnce(priced(1, 1.5));
  request.mockReturnValueOnce(held.promise);
  request.mockReturnValueOnce(final.promise);
  const { gateway, publish } = createApplicationGateway();
  publish({
    ...gateway.snapshot,
    phase: "connected",
    client: createTestGatewayClient(request),
    hello: gatewayHelloForMethods([]),
  });
  const store = sessionContextReportsForGateway(gateway);
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  await store.refresh(target);
  expect(store.get(target).cost).toMatchObject({ partial: false, cacheHitRate: 0.75 });

  const moved = { ...target, used: target.used + 8_000 };
  store.watch(owner, moved);
  store.watch(owner, { ...target });
  expect(store.get(target).cost).toMatchObject({ partial: true, cacheHitRate: null });
  const read = store.refresh(target);
  held.resolve(priced(2, 1.75));
  await read;
  expect(store.get(target)).toMatchObject({
    report: { generatedAt: 2 },
    cost: { partial: true, cacheHitRate: null },
    loading: true,
  });
  expect(request).toHaveBeenCalledTimes(3);
  const refresh = store.refresh(target);
  final.resolve(priced(3, 2));
  await refresh;
  expect(store.get(target)).toMatchObject({
    report: { generatedAt: 3 },
    cost: { usd: 2, partial: false, cacheHitRate: 0.75 },
    loading: false,
  });
  expect(request).toHaveBeenCalledTimes(3);
});

it.each([target.used, undefined])(
  "refreshes the retained report and cost on reopen after a newer session row at occupancy %s",
  async (used) => {
    const initial = { ...target, used, updatedAt: 1 };
    const updated = { ...initial, updatedAt: 2 };
    const priced = (generatedAt: number, totalCost: number) => ({
      sessions: [
        {
          ...response({ ...report, generatedAt }).sessions[0],
          usage: {
            totalCost,
            missingCostEntries: 0,
            input: 10,
            output: 5,
            cacheRead: 30,
            cacheWrite: 0,
          },
        },
      ],
    });
    const held = Promise.withResolvers<ReturnType<typeof priced>>();
    const { request, store } = setup();
    request.mockResolvedValueOnce(priced(1, 1.5));
    request.mockReturnValueOnce(held.promise);
    const owner = {};
    onTestFinished(() => store.unwatch(owner));
    store.watch(owner, initial);
    await store.refresh(initial);
    store.watch(owner, initial, false);
    store.watch(owner, initial);
    expect(request).toHaveBeenCalledTimes(1);

    store.watch(owner, initial, false);
    store.watch(owner, updated, false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(store.get(updated).cost).toMatchObject({ usd: 1.5, partial: true, cacheHitRate: null });

    store.watch(owner, updated);
    store.watch(owner, { ...updated });
    expect(request).toHaveBeenCalledTimes(2);
    const refresh = store.refresh(updated);
    held.resolve(priced(2, 2));
    await refresh;
    expect(store.get(updated)).toMatchObject({
      report: { generatedAt: 2 },
      cost: { usd: 2, partial: false, cacheHitRate: 0.75 },
    });
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it("keeps a retained total provisional after a reconnect or remount at the same count", async () => {
  const priced = {
    sessions: [
      {
        key: target.sessionKey,
        sessionId: target.sessionId,
        contextWeight: report,
        usage: {
          totalCost: 1.5,
          missingCostEntries: 0,
          input: 10,
          output: 5,
          cacheRead: 30,
          cacheWrite: 0,
        },
      },
    ],
  };
  const { gateway, publish, request, store } = setup();
  request.mockResolvedValueOnce(priced);
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  await store.refresh(target);
  expect(store.get(target).cost).toMatchObject({ partial: false, cacheHitRate: 0.75 });

  const connected = gateway.snapshot;
  request.mockReturnValue(new Promise(() => {}));
  publish({ ...connected, phase: "reconnecting" });
  publish(connected);
  expect(store.get(target)).toMatchObject({
    report,
    cost: { usd: 1.5, partial: true, cacheHitRate: null },
  });
  request.mockResolvedValueOnce(priced);
  store.unwatch(owner);
  store.watch(owner, target);
  expect(store.get(target).cost).toMatchObject({ partial: true, cacheHitRate: null });
});

it("never retains a breakdown for a row without an instance id", async () => {
  const unidentified = { sessionKey: target.sessionKey, used: target.used };
  const { gateway, publish, request, store } = setup();
  request.mockResolvedValueOnce(response());
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, unidentified);
  await store.refresh(unidentified);
  expect(store.get(unidentified).report).toEqual(report);
  const connected = gateway.snapshot;
  publish({ ...connected, phase: "reconnecting" });
  expect(store.get(unidentified).report).toBeNull();
  request.mockResolvedValueOnce(response());
  publish(connected);
  await store.refresh(unidentified);
  expect(store.get(unidentified).report).toEqual(report);
  store.unwatch(owner);
  request.mockReturnValue(new Promise(() => {}));
  store.watch(owner, unidentified);
  expect(store.get(unidentified).report).toBeNull();
});

it("keeps a priced session's total and breakdown while a drifting read is unfinished", async () => {
  const priced = (
    totalCost: number | null,
    computing = false,
    weight: SessionSystemPromptReport | null | "omitted" = report,
  ) => ({
    sessions: [
      {
        key: target.sessionKey,
        sessionId: target.sessionId,
        contextWeight: weight === "omitted" ? undefined : weight,
        computing,
        usage:
          totalCost === null
            ? null
            : {
                totalCost,
                missingCostEntries: 0,
                input: 10,
                output: 5,
                cacheRead: 30,
                cacheWrite: 0,
              },
      },
    ],
  });
  const pending = createDeferredCore<ReturnType<typeof priced>>();
  const next = createDeferredCore<ReturnType<typeof priced>>();
  const { request, store } = setup();
  request
    .mockResolvedValueOnce(priced(1.5))
    .mockReturnValueOnce(pending.promise)
    .mockReturnValueOnce(next.promise);
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  await store.refresh(target);
  expect(store.get(target).cost).toMatchObject({ usd: 1.5, cacheHitRate: 0.75 });
  const moved = { ...target, used: target.used + 4000 };
  store.watch(owner, moved);
  const latest = { ...target, used: target.used + 8000 };
  store.watch(owner, latest);
  const read = store.refresh(latest);
  pending.resolve(priced(null, true, "omitted"));
  await read;
  expect(store.get(latest)).toMatchObject({
    report,
    cost: { usd: 1.5, partial: true, cacheHitRate: null },
    loading: true,
  });
  const refresh = store.refresh(latest);
  next.resolve(priced(2.5, false, { ...report, generatedAt: 2 }));
  await refresh;
  expect(store.get(latest)).toMatchObject({
    report: { generatedAt: 2 },
    cost: { usd: 2.5, partial: false, cacheHitRate: 0.75 },
    loading: false,
  });
  expect(request).toHaveBeenCalledTimes(3);
  request.mockResolvedValueOnce(priced(2.5, false, null));
  await store.refresh(latest);
  expect(store.get(latest).report).toBeNull();
});

const computingRow = (totalCost: number | null, computing: boolean) => ({
  sessions: [
    {
      key: target.sessionKey,
      sessionId: target.sessionId,
      contextWeight: report,
      computing,
      usage:
        totalCost === null
          ? null
          : {
              totalCost,
              missingCostEntries: 0,
              input: 10,
              output: 5,
              cacheRead: 0,
              cacheWrite: 0,
            },
    },
  ],
});

it("refreshes a still-computing total while demanded without another token change", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { request, store } = setup();
  request
    .mockResolvedValueOnce(computingRow(1.5, false))
    .mockResolvedValueOnce(computingRow(null, true))
    .mockResolvedValueOnce(computingRow(2.5, false));
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  await store.refresh(target);
  await store.refresh(target);
  expect(store.get(target).cost).toMatchObject({ usd: 1.5, partial: true });
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(store.get(target).cost).toMatchObject({ usd: 2.5, partial: false });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(3);
});

it("recovers a breakdown after a time-budget row without another token change", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { request, store } = setup();
  const fresh = { ...report, systemPrompt: { ...report.systemPrompt, chars: 999 } };
  const withWeight = (contextWeight: unknown) => {
    const body = computingRow(1.5, false);
    const [row] = body.sessions;
    return { ...body, sessions: [{ ...row, contextWeight }] };
  };
  const unhydrated = () => {
    const [row] = computingRow(1.5, false).sessions;
    return {
      partial: { reason: "time-budget" as const, message: "budget" },
      sessions: [{ key: row?.key, sessionId: row?.sessionId, computing: false, usage: row?.usage }],
    };
  };
  request
    .mockResolvedValueOnce(withWeight(report))
    .mockResolvedValueOnce(unhydrated())
    .mockResolvedValueOnce(withWeight(fresh))
    .mockResolvedValueOnce(unhydrated())
    .mockResolvedValueOnce(withWeight(null));
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  await store.refresh(target);
  await store.refresh(target);
  expect(store.get(target).report).toEqual(report);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(store.get(target).report).toEqual(fresh);
  await store.refresh(target);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(5);
  expect(store.get(target).report).toBeNull();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(5);
});

it("keeps a refreshing summary provisional and recovers it without another token change", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { request, store } = setup();
  const cacheStatus = (status: "fresh" | "refreshing") => ({
    status,
    cachedFiles: 1,
    pendingFiles: status === "fresh" ? 0 : 1,
    staleFiles: 0,
  });
  request
    .mockResolvedValueOnce({ ...computingRow(1.5, false), cacheStatus: cacheStatus("refreshing") })
    .mockResolvedValueOnce({ ...computingRow(2.5, false), cacheStatus: cacheStatus("fresh") });
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  await store.refresh(target);
  expect(store.get(target).cost).toMatchObject({ usd: 1.5, partial: true, cacheHitRate: null });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.get(target).cost).toMatchObject({ usd: 2.5, partial: false });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(2);
});

it("keeps known values through a budget-expired empty response and clears on an authoritative one", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { request, store } = setup();
  const expired = {
    sessions: [],
    partial: { reason: "time-budget" as const, message: "budget" },
  };
  request
    .mockResolvedValueOnce(computingRow(1.5, false))
    .mockResolvedValueOnce(expired)
    .mockResolvedValueOnce(computingRow(2.5, false))
    .mockResolvedValueOnce({ sessions: [] });
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  await store.refresh(target);
  await store.refresh(target);
  expect(store.get(target)).toMatchObject({
    report,
    cost: { usd: 1.5, partial: true, cacheHitRate: null },
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(store.get(target).cost).toMatchObject({ usd: 2.5, partial: false });
  await store.refresh(target);
  expect(store.get(target)).toMatchObject({ report: null, cost: null });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(4);
});

it("keeps a fresh first response provisional when the token count moved while it was held", async () => {
  const first = createDeferredCore<ReturnType<typeof computingRow>>();
  const next = createDeferredCore<ReturnType<typeof computingRow>>();
  const { request, store } = setup();
  request.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  const moved = { ...target, used: target.used + 10_000 };
  store.watch(owner, moved);
  first.resolve(computingRow(1.5, false));
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  expect(store.get(moved)).toMatchObject({
    report,
    cost: { usd: 1.5, partial: true, cacheHitRate: null },
  });
  next.resolve(computingRow(2.5, false));
  await vi.waitFor(() => expect(store.get(moved).cost).toMatchObject({ usd: 2.5, partial: false }));
});

it("marks a shown cost provisional as soon as the token count moves", async () => {
  const next = createDeferredCore<ReturnType<typeof computingRow>>();
  const { request, store } = setup();
  request.mockResolvedValueOnce(computingRow(1.5, false)).mockReturnValueOnce(next.promise);
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  await store.refresh(target);
  expect(store.get(target).cost).toMatchObject({ partial: false });
  const moved = { ...target, used: target.used + 10_000 };
  store.watch(owner, moved);
  expect(store.get(moved)).toMatchObject({
    report,
    cost: { usd: 1.5, partial: true, cacheHitRate: null },
  });
  next.resolve(computingRow(2.5, false));
  await store.refresh(moved);
  expect(store.get(moved).cost).toMatchObject({ usd: 2.5, partial: false });
});

it("lets a token change replace a pending still-computing poll", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { request, store } = setup();
  request
    .mockResolvedValueOnce(computingRow(null, true))
    .mockResolvedValue(computingRow(2.5, false));
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, target);
  await store.refresh(target);
  expect(request).toHaveBeenCalledTimes(1);
  const moved = { ...target, used: target.used + 10_000 };
  store.watch(owner, moved);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.get(moved).cost).toMatchObject({ usd: 2.5, partial: false });
});

it.each(["sessionId", "model", "provider"] as const)(
  "does not cache a report for a different %s as current usage",
  async (field) => {
    const { store, request } = setup();
    request.mockResolvedValue(response({ ...report, [field]: "other" }));
    const owner = {};
    store.watch(owner, target);
    await store.refresh(target);
    expect(store.get(target)).toEqual({
      report: null,
      cost: null,
      loading: false,
      loaded: true,
      failed: false,
      offline: false,
    });
    store.watch(owner, target, false);
    store.watch(owner, target);
    expect(request).toHaveBeenCalledTimes(1);
    store.unwatch(owner);
  },
);

it.each([
  {
    provider: "fireworks",
    model: "accounts/fireworks/routers/example-router",
    activeProvider: "fireworks",
    activeModel: "example-router",
  },
  {
    provider: "anthropic",
    model: "example-model",
    activeProvider: "claude-cli",
    activeModel: "example-model",
  },
])(
  "keeps the configured $provider report while the runtime exposes a different identity",
  async (identity) => {
    const { store, request } = setup();
    const selected = { ...target, ...identity };
    const current = { ...report, model: identity.model, provider: identity.provider };
    request.mockResolvedValue(response(current));
    const owner = {};
    onTestFinished(() => store.unwatch(owner));
    store.watch(owner, selected);
    await store.refresh(selected);
    expect(store.get(selected).report).toEqual(current);
  },
);

it.each([
  { route: "active", model: "fallback-model", provider: "fallback", accepted: true },
  { route: "mixed", model: "fallback-model", provider: target.provider, accepted: false },
  { route: "partial", model: "fallback-model", provider: undefined, accepted: false },
  {
    route: "configured but inactive",
    model: target.model,
    provider: target.provider,
    accepted: false,
  },
  {
    route: "retired",
    model: "fallback-model",
    provider: "fallback",
    sessionId: "older-instance",
    accepted: false,
  },
])("checks the $route report against live route and incarnation", async (fixture) => {
  const { store, request } = setup();
  const selected = { ...target, activeModel: "fallback-model", activeProvider: "fallback" };
  const value = {
    ...report,
    model: fixture.model,
    provider: fixture.provider,
    sessionId: fixture.sessionId ?? report.sessionId,
  };
  request.mockResolvedValue(response(value));
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  store.watch(owner, selected);
  await store.refresh(selected);
  expect(store.get(selected).report).toEqual(fixture.accepted ? value : null);
});

it("recovers once for two consumers and preserves server backoff while demand is paused", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const { store, request } = setup();
  request
    .mockRejectedValueOnce(
      new GatewayProtocolRequestError({ code: "UNAVAILABLE", retryable: true }),
    )
    .mockRejectedValueOnce(
      new GatewayProtocolRequestTimeoutError({
        method: "sessions.usage",
        timeoutMs: 30_000,
        requestSent: true,
      }),
    )
    .mockResolvedValue(response());
  const panel = {};
  const popover = {};
  onTestFinished(() => {
    store.unwatch(panel);
    store.unwatch(popover);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  store.watch(panel, target);
  store.watch(popover, target);
  await store.refresh(target);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(store.get(target).report).toEqual(report);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);

  const held = createDeferredCore<ReturnType<typeof response>>();
  request.mockReturnValueOnce(held.promise);
  const refresh = store.refresh(target);
  const latest = { ...target, used: target.used + 100 };
  store.watch(panel, latest);
  store.watch(popover, latest);
  held.reject(
    new GatewayProtocolRequestError({
      code: "UNAVAILABLE",
      retryable: true,
      retryAfterMs: 600_000,
    }),
  );
  await refresh;
  expect(request).toHaveBeenCalledTimes(4);
  expect(store.get(latest).report).toEqual(report);
  store.watch(panel, latest, false);
  expect(vi.getTimerCount()).toBe(1);
  store.watch(popover, latest, false);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(300_000);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  store.watch(panel, latest);
  await vi.advanceTimersByTimeAsync(200_000);
  expect(request).toHaveBeenCalledTimes(4);
  vi.setSystemTime(Date.now() + 3_600_000);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(99_999);
  expect(request).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledTimes(5);
  expect(store.get(latest)).toMatchObject({ report, failed: false });
  for (const state of ["hidden", "visible"] as const) {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  }
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(5);
  expect(vi.getTimerCount()).toBe(0);
});

it("reads the bound instance's lifetime cost, flagging lower bounds and unpriced usage", async () => {
  const { request, store } = setup();
  const owner = {};
  onTestFinished(() => store.unwatch(owner));
  const usage = (totalCost: number, missingCostEntries = 0) => ({
    totalCost,
    missingCostEntries,
    input: 1_000,
    output: 200,
    cacheRead: 3_000,
    cacheWrite: 0,
  });
  const read = async (row: Record<string, unknown>, partial?: object) => {
    request.mockResolvedValueOnce({
      sessions: [{ key: target.sessionKey, sessionId: target.sessionId, ...row }],
      ...(partial ? { partial } : {}),
    });
    await store.refresh(target);
    return store.get(target).cost;
  };
  request.mockResolvedValue({ sessions: [] });
  store.watch(owner, target);
  await store.refresh(target);
  request.mockClear();

  expect(await read({ usage: usage(99.14) })).toEqual({
    usd: 99.14,
    partial: false,
    unpriced: false,
    cacheHitRate: 0.75,
    input: 1_000,
    output: 200,
  });
  expect(request).toHaveBeenCalledWith(
    "sessions.usage",
    expect.objectContaining({ key: target.sessionKey, range: "all", groupBy: "instance" }),
    expect.anything(),
  );
  expect(asNullableObjectRecord(request.mock.calls[0]?.[1])).not.toHaveProperty("startDate");
  expect(await read({ usage: usage(4, 2) })).toMatchObject({ usd: 4, partial: true });
  expect(await read({ usage: usage(4), computing: true })).toMatchObject({
    partial: true,
    cacheHitRate: null,
  });
  expect(await read({ usage: usage(4) }, { reason: "time-budget", message: "slow" })).toMatchObject(
    { partial: true, cacheHitRate: null },
  );
  expect(
    await read({ usage: { ...usage(4), input: 2_000, cacheUnmeasuredInput: 1_000 } }),
  ).toMatchObject({ cacheHitRate: 0.75 });
  expect(await read({ usage: usage(0, 3) })).toMatchObject({ unpriced: true });
  expect(await read({ sessionId: "previous", usage: usage(12) })).toBeNull();
});
