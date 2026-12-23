// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import {
  routeRunningReads,
  sessionActivityListing,
  useSessionActivityControllerFixture,
} from "./session-activity-controller.test-support.ts";
import { ACTIVITY_SUMMARY_ENSURE_METHOD, createSessionActivity } from "./session-activity-owner.ts";
import * as sessionActivity from "./session-activity.ts";

type BackfillResponse =
  | SessionsListResult
  | { sessions: Array<Pick<GatewaySessionRow, "key" | "agentId" | "activitySummary">> };

const result = sessionActivityListing([]);
const { active, setup } = useSessionActivityControllerFixture();
let client: ReturnType<typeof setup>["client"];
let controller: ReturnType<typeof createSessionActivity>;
const dayAt = (month: number, day: number, hour = 0, minute = 0, year = 2026) =>
  new Date(year, month, day, hour, minute);
let request: ReturnType<typeof setup>["request"];
let held: ReturnType<typeof createDeferred<BackfillResponse>>;
const advance = async (ms: number, calls: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  expect(request).toHaveBeenCalledTimes(calls);
};
beforeEach(() => {
  vi.useFakeTimers();
  ({ client, controller, request } = setup());
  request.mockResolvedValue(result);
  held = createDeferred<BackfillResponse>();
});
afterEach(async () => {
  held.resolve(result);
  controller.dispose();
  await held.promise;
  vi.unstubAllGlobals();
});

function setupPage(visibilityState: DocumentVisibilityState = "visible") {
  controller.dispose();
  const documentEvents = Object.assign(new EventTarget(), { visibilityState });
  const pageEvents = new EventTarget();
  vi.stubGlobal("document", documentEvents);
  vi.stubGlobal("addEventListener", pageEvents.addEventListener.bind(pageEvents));
  vi.stubGlobal("removeEventListener", pageEvents.removeEventListener.bind(pageEvents));
  controller = createSessionActivity(() => {});
  return {
    pageEvents,
    setVisibility: (next: DocumentVisibilityState) => {
      documentEvents.visibilityState = next;
      documentEvents.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

it("keeps only the resolved person across superseded period reads", async () => {
  const filters = { personId: "a1b2c3d41234", time: "7d" as const, query: "design" };
  const id = "a1b2c3d4-1234-4567-89ab-0123456789ab";
  request.mockResolvedValueOnce(sessionActivityListing([active], { involvingProfileId: id }));
  await controller.load(client, filters);
  request.mockReturnValueOnce(held.promise);
  const older = controller.load(client, { ...filters, time: "15d" });
  expect(controller.resolvedPersonId).toBe(id);
  expect(controller.result).toBeUndefined();
  request.mockResolvedValueOnce(sessionActivityListing([], { involvingProfileId: id }));
  await controller.load(client, { ...filters, time: "90d" });
  held.resolve(sessionActivityListing([active], { involvingProfileId: "obsolete" }));
  await older;
  expect(controller.resolvedPersonId).toBe(id);
  expect(controller.result?.sessions).toEqual([]);
  void controller.load(client, { ...filters, personId: "other" });
  expect(controller.resolvedPersonId).toBeUndefined();
});

it("reads the time filter once per load while the same route is pending or settled", async () => {
  let reads = 0;
  const filters = () => ({
    personId: null,
    query: "",
    get time() {
      reads += 1;
      return "7d" as const;
    },
  });
  const route = filters();
  const pending = controller.load(client, route);
  expect(controller.load(client, route)).toBe(pending);
  await pending;
  await controller.load(client, filters());

  expect(request).toHaveBeenCalledTimes(1);
  expect(reads).toBe(3);
});

it("shares Activity reads without serializing fixed list options", async () => {
  const filters = { personId: "first", time: "7d" as const, query: "release" };
  await controller.load(client, filters);
  const stringify = vi.spyOn(JSON, "stringify");
  await controller.load(client, { ...filters });
  expect(stringify).not.toHaveBeenCalledWith(expect.objectContaining({ source: "activity" }));
  stringify.mockRestore();
  expect(request).toHaveBeenCalledTimes(1);

  await controller.load(client, { ...filters, query: "design" });
  expect(request).toHaveBeenLastCalledWith(
    "sessions.list",
    expect.objectContaining({
      involvingProfileId: "first",
      search: "design",
      activeMinutes: 10_080,
    }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it("retains same-query rows across conditional refreshes and clears changed people", async () => {
  const filters = { personId: "former", time: "7d" as const, query: "" };
  const initial = sessionActivityListing([active], {
    rowsRevision: "first",
    involvingProfileId: "current",
  });
  request.mockResolvedValueOnce(initial);
  const initialRead = controller.load(client, filters);
  expect(controller.initialReadPending).toBe(true);
  await initialRead;
  expect(controller.result).toEqual(initial);
  request.mockResolvedValueOnce(
    sessionActivityListing([], {
      rowsRevision: "first",
      rowsUnchanged: true,
      count: 1,
      totalCount: 20,
    }),
  );
  const refreshing = controller.load(client, filters, "refresh");
  expect(controller.result).toEqual(initial);
  expect(controller.initialReadPending).toBe(false);
  await refreshing;
  expect(request).toHaveBeenLastCalledWith(
    "sessions.list",
    expect.objectContaining({
      ifRowsRevision: "delta:first",
      involvingProfileId: "former",
      excludeDock: true,
      includePeople: true,
      sortBy: "activity",
    }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(controller.result).toMatchObject({ sessions: [active], totalCount: 20 });
  const renamed = { ...active, label: "Renamed" };
  request.mockResolvedValueOnce(
    sessionActivityListing([renamed], {
      rowsRevision: "next",
      rowsDelta: { baseRevision: "first", order: [1] },
    }),
  );
  await controller.load(client, filters, "refresh");
  expect(controller.result?.sessions).toEqual([renamed]);
  void controller.load(client, { ...filters, personId: "other" });
  expect(controller.result).toBeUndefined();
  expect(controller.initialReadPending).toBe(true);
});

it.each([
  ["7d", 10_080],
  ["15d", 21_600],
  ["30d", 43_200],
  ["90d", 129_600],
] as const)(
  "requests %s as a rolling window without pulse buckets",
  async (time, activeMinutes) => {
    await controller.load(client, { personId: null, time, query: "" });
    const params = request.mock.calls[0]![1] as Record<string, unknown>;
    expect(params.activeMinutes).toBe(activeMinutes);
    expect(params).not.toHaveProperty("activityPulseBoundaries");
  },
);

it.each([
  { action: "retry", phase: "pending" },
  { action: "retry", phase: "cooldown" },
  { action: "filter", phase: "pending" },
  { action: "filter", phase: "cooldown" },
])("bypasses automatic Activity $phase for an explicit $action", async ({ action, phase }) => {
  vi.setSystemTime(dayAt(8, 27, 12));
  const replacement = { ...result, ts: 2 };
  request
    .mockResolvedValueOnce(result)
    .mockReturnValueOnce(held.promise)
    .mockResolvedValue(replacement);
  const filters = { personId: null, time: "7d" as const, query: "" };
  void controller.load(client, filters);
  await vi.advanceTimersByTimeAsync(0);
  controller.invalidate();
  await vi.advanceTimersByTimeAsync(5_000);
  controller.invalidate();
  if (phase === "cooldown") {
    await vi.advanceTimersByTimeAsync(1_000);
    held.resolve(result);
    await vi.advanceTimersByTimeAsync(0);
  }
  void controller.load(
    client,
    action === "filter" ? { ...filters, query: "replacement" } : filters,
    action === "retry" ? "retry" : "query",
  );
  expect(request).toHaveBeenCalledTimes(3);
  if (phase === "pending") {
    expect(request.mock.calls[1]![2]?.signal?.aborted).toBe(true);
  }
  await vi.advanceTimersByTimeAsync(0);
  held.resolve(result);
  await advance(15_000, 3);
  expect(controller.result).toEqual(replacement);
});

it("holds a trailing Activity refresh through page hiding and retires it on disconnect", async () => {
  vi.setSystemTime(dayAt(8, 27, 12));
  const { setVisibility, pageEvents } = setupPage();
  const filters = { personId: null, time: "7d" as const, query: "" };
  void controller.load(client, filters);
  await vi.advanceTimersByTimeAsync(0);
  request.mockReturnValueOnce(held.promise);
  void controller.load(client, filters, "refresh");
  controller.invalidate();
  await vi.advanceTimersByTimeAsync(5_000);
  setVisibility("hidden");
  held.resolve(result);
  await advance(5_000, 2);
  setVisibility("visible");
  pageEvents.dispatchEvent(new Event("pageshow"));
  await advance(0, 3);
  controller.invalidate();
  controller.dispose();
  await advance(5_000, 3);
});

describe("Activity recap generation", () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const recap = (text: string, state: "stale" | "unavailable" = "stale") => ({
    state,
    canEnsure: true,
    text,
    updatedAt: 1,
  });
  const row = (
    key = "agent:main:notes",
    overrides: Partial<GatewaySessionRow> = {},
  ): GatewaySessionRow => ({
    key,
    agentId: "main",
    sessionId: key,
    kind: "direct",
    updatedAt: 1,
    activitySummary: { state: "stale", canEnsure: true },
    ...overrides,
  });
  const listing = (sessions: GatewaySessionRow[]) =>
    sessionActivityListing(sessions, { totalCount: sessions.length });
  const updating = (...sessions: GatewaySessionRow[]) => ({
    sessions: sessions.map(({ key, agentId, activitySummary }) => ({
      key,
      agentId,
      activitySummary: { ...activitySummary, state: "updating" as const, canEnsure: true },
    })),
  });
  const waitForSummary = (index: number, value: string) =>
    vi.waitFor(() =>
      expect(controller.result?.sessions[index]?.activitySummary?.state).toBe(value),
    );
  const startBackfill = async (sessions: GatewaySessionRow[], ...responses: BackfillResponse[]) => {
    request.mockResolvedValueOnce(listing(sessions)).mockReturnValueOnce(held.promise);
    for (const response of responses) {
      request.mockResolvedValueOnce(response);
    }
    void controller.load(client, filters, "query", true);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  };
  const expectEnsure = (session: GatewaySessionRow) =>
    expect(request).toHaveBeenLastCalledWith(
      ACTIVITY_SUMMARY_ENSURE_METHOD,
      { sessions: [{ key: session.key, agentId: session.agentId }] },
      expect.anything(),
    );
  beforeEach(() => {
    vi.useRealTimers();
    request.mockRestore();
    request = vi.spyOn(client, "request");
    routeRunningReads(client, request);
  });

  const watchKey = (index: number) => {
    const published = controller.result!.sessions[index]!;
    const key = published.key;
    const readKey = vi.fn(() => key);
    Object.defineProperty(published, "key", { get: readKey });
    return readKey;
  };

  it("skips recap keys on an unchanged query with no attempts or retries", async () => {
    const current = row(undefined, {
      activitySummary: { state: "current", canEnsure: true, text: "Done" },
    });
    request.mockResolvedValueOnce(listing([current]));
    await controller.load(client, filters, "query", true);

    const readKey = watchKey(0);
    await controller.load(client, filters, "query", true);
    expect(readKey).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("stops checking visibility after finding every tracked recap", async () => {
    const source = row();
    const current = row("agent:main:other", {
      activitySummary: { state: "current", canEnsure: true, text: "Done" },
    });
    await startBackfill([source, current]);
    const readOther = watchKey(1);
    held.resolve(updating(source));
    await waitForSummary(0, "updating");
    expect(readOther).not.toHaveBeenCalled();

    const readTracked = watchKey(0);
    await controller.load(client, filters, "query", true);
    expect(readTracked).not.toHaveBeenCalled();
    expect(readOther).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("rescans a settled stale row when write access returns", async () => {
    const source = row();
    await startBackfill([source], updating(source));
    const pending = controller.result;
    held.resolve(updating());
    await vi.waitFor(() => expect(controller.result).not.toBe(pending));
    await controller.load(client, filters, "query", true);
    expect(request).toHaveBeenCalledTimes(2);

    await controller.load(client, filters, "query", false);
    await controller.load(client, filters, "query", true);
    await waitForSummary(0, "updating");
    expectEnsure(source);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("reuses qualified recap keys only for the matching agent", async () => {
    const first = row();
    const second = row(first.key, { agentId: "work", sessionId: "other" });
    await startBackfill([first, second]);
    const stringify = vi.spyOn(JSON, "stringify");
    held.resolve(updating(row(first.key, { agentId: undefined })));
    await waitForSummary(0, "updating");
    expect(controller.result!.sessions[1]!.activitySummary?.state).toBe("stale");

    expect(stringify).not.toHaveBeenCalledWith([first.agentId, first.key]);
    stringify.mockRestore();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("forgets only the missing recap attempt when stale rows return unchanged", async () => {
    const kept = row();
    const returning = row("agent:main:returning");
    request
      .mockResolvedValueOnce(listing([kept, returning]))
      .mockResolvedValueOnce(updating(kept, returning))
      .mockResolvedValueOnce(listing([kept]))
      .mockResolvedValueOnce(listing([kept, returning]))
      .mockResolvedValueOnce(updating(returning));
    await controller.load(client, filters, "query", true);
    await waitForSummary(1, "updating");
    await controller.load(client, filters, "refresh", true);
    expect(request).toHaveBeenCalledTimes(3);
    await controller.load(client, filters, "refresh", true);
    await waitForSummary(1, "updating");
    expectEnsure(returning);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it("reuses the requested recap key and preserves omitted rows", async () => {
    const first = row();
    const omitted = row("agent:main:omitted");
    const response = updating(first);
    await startBackfill([first, omitted]);

    const published = controller.result!.sessions[0]!;
    const untouched = controller.result!.sessions[1]!;
    const { agentId } = published;
    const readAgent = vi.fn(() => agentId);
    Object.defineProperty(published, "agentId", { get: readAgent });
    held.resolve(response);
    await waitForSummary(0, "updating");

    expect(readAgent.mock.calls.length).toBe(1);
    expect(controller.result!.sessions[1]).toBe(untouched);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("reads a new recap revision only when recording its queued attempt", async () => {
    const first = Array.from({ length: 20 }, (_, index) => row(`agent:main:notes-${index}`));
    const next = row("agent:main:next");
    await startBackfill([...first, next], updating(next));

    const readRevision = vi.fn(() => 1);
    Object.defineProperty(controller.result!.sessions[20]!.activitySummary!, "updatedAt", {
      get: readRevision,
    });
    held.resolve(updating(...first));
    await waitForSummary(20, "updating");

    expect(readRevision).toHaveBeenCalledTimes(1);
    expectEnsure(next);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("indexes only matching keys and keeps agents distinct in queued recap batches", async () => {
    const first = Array.from({ length: 20 }, (_, index) => row(`agent:main:notes-${index}`));
    const target = row("shared");
    const other = row("shared", {
      agentId: "work",
      sessionId: "other",
      activitySummary: { state: "current", canEnsure: true, text: "Done" },
    });
    const unrelated = row("agent:main:other", { activitySummary: other.activitySummary });
    await startBackfill([...first, target, other, unrelated]);

    const { agentId } = unrelated;
    const readAgent = vi.fn(() => agentId);
    Object.defineProperty(controller.result!.sessions[22]!, "agentId", { get: readAgent });
    const stringify = vi.spyOn(JSON, "stringify");
    let readsAtDispatch = -1;
    let targetKeys = -1;
    request.mockImplementationOnce(async () => {
      readsAtDispatch = readAgent.mock.calls.length;
      targetKeys = stringify.mock.calls.filter(
        ([value]) => Array.isArray(value) && value[0] === target.agentId && value[1] === target.key,
      ).length;
      stringify.mockRestore();
      return updating(target);
    });
    held.resolve({ sessions: [] });
    await waitForSummary(20, "updating");

    expect(readsAtDispatch).toBe(0);
    expect(targetKeys).toBe(2);
    expectEnsure(target);
    expect(controller.result!.sessions[21]).toEqual(other);
  });

  it("rechecks latest row permissions before queued batches and does not consume skipped attempts", async () => {
    const sessions = Array.from({ length: 22 }, (_, index) => row(`agent:main:notes-${index}`));
    let currentRows = sessions;
    const batches: string[][] = [];
    request.mockImplementation(async (method, params) => {
      if (method === "sessions.list") {
        return listing(currentRows);
      }
      const batch = (params as { sessions: Array<{ key: string }> }).sessions;
      batches.push(batch.map(({ key }) => key));
      if (batches.length === 1) {
        return held.promise;
      }
      return updating(...batch.map(({ key }) => row(key)));
    });
    void controller.load(client, filters, "query", true);
    await vi.waitFor(() => expect(batches).toHaveLength(1));
    expect(batches[0]).toHaveLength(20);
    const staleRow = sessions[20]!;
    currentRows = sessions.map((session, index) => ({
      ...session,
      activitySummary: {
        state: index < 20 ? ("updating" as const) : ("stale" as const),
        canEnsure: index !== 20,
      },
    }));
    void controller.load(client, filters, "refresh");
    await vi.waitFor(() => expect(controller.result?.sessions[20]).toEqual(currentRows[20]));
    controller.retrySummary(staleRow);
    controller.retrySummary(controller.result!.sessions[20]!);
    held.resolve({ sessions: [] });
    await vi.waitFor(() => expect(batches).toHaveLength(2));
    expect(batches[1]).toEqual([sessions[21]!.key]);
    currentRows = controller.result!.sessions.map((session) =>
      Object.assign({}, session, {
        activitySummary: Object.assign({}, session.activitySummary, { canEnsure: true }),
      }),
    );
    void controller.load(client, filters, "refresh");
    await vi.waitFor(() => expect(batches).toHaveLength(3));
    expect(batches[2]).toEqual([staleRow.key]);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it("does not let a delayed backfill response overwrite a newer session-list recap", async () => {
    const oldRow = row();
    const newRow = row(oldRow.key, {
      updatedAt: 2,
      activitySummary: { state: "current", text: "The repair is now merged.", updatedAt: 2 },
    });
    await startBackfill([oldRow], listing([newRow]));
    void controller.load(client, filters, "refresh");
    await vi.waitFor(() => expect(controller.result?.sessions[0]).toEqual(newRow));
    held.resolve(updating(oldRow));
    await held.promise;
    await Promise.resolve();
    expect(controller.result?.sessions[0]).toEqual(newRow);
  });

  it("backfills newly visible sessions after the current batch settles", async () => {
    const first = row();
    const added = row("agent:main:newly-visible");
    await startBackfill([first], listing([first, added]), updating(added));
    void controller.load(client, filters, "refresh");
    await vi.waitFor(() => expect(controller.result?.sessions).toEqual([first, added]));
    held.resolve(updating(first));
    await waitForSummary(1, "updating");
    expectEnsure(added);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it.each(["sessions.list", ACTIVITY_SUMMARY_ENSURE_METHOD])(
    "resumes recap generation after %s finishes in a hidden tab",
    async (heldMethod) => {
      const startsHidden = heldMethod === "sessions.list";
      const source = row();
      const response = (method: string) =>
        method === "sessions.list" ? listing([source]) : updating(source);
      let intercepted = false;
      request.mockImplementation(async (method) => {
        if (method === heldMethod && !intercepted) {
          intercepted = true;
          return held.promise;
        }
        return response(method);
      });
      const { setVisibility } = setupPage(startsHidden ? "hidden" : "visible");
      void controller.load(client, filters, "query", true);
      await vi.waitFor(() => expect(intercepted).toBe(true));
      if (!startsHidden) {
        setVisibility("hidden");
      }
      held.resolve(response(heldMethod));
      await vi.waitFor(() => expect(controller.loading).toBe(false));
      const requestsWhileHidden = heldMethod === "sessions.list" ? 1 : 2;
      expect(request).toHaveBeenCalledTimes(requestsWhileHidden);
      expect(controller.result?.sessions[0]?.activitySummary?.state).toBe("stale");
      setVisibility("visible");
      await waitForSummary(0, "updating");
    },
  );

  it("retains a failed recap and retries it without turning the session list into an error", async () => {
    const source = row(undefined, {
      activitySummary: recap("Found the failure; verification remains."),
    });
    request
      .mockResolvedValueOnce(listing([source]))
      .mockRejectedValueOnce(new Error("Network interrupted"))
      .mockResolvedValueOnce(updating(source));
    void controller.load(client, filters, "query", true);
    await waitForSummary(0, "unavailable");
    expect(controller.result?.sessions[0]?.activitySummary?.text).toBe(
      source.activitySummary?.text,
    );
    expect(controller.error).toBeUndefined();
    controller.retrySummary(controller.result!.sessions[0]!);
    await waitForSummary(0, "updating");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("stops queued backfill batches when write access is revoked", async () => {
    const sessions = Array.from({ length: 25 }, (_, index) => row(`agent:main:notes-${index}`));
    await startBackfill(sessions);
    void controller.load(client, filters, "query", false);
    controller.retrySummary(sessions[0]!);
    held.resolve(updating(...sessions.slice(0, 20)));
    await held.promise;
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(2);
    expect(controller.result?.sessions).toEqual(sessions);
  });

  it("keeps an explicit retry queued while another visible batch is pending", async () => {
    const retryRow = row("agent:main:retry", {
      activitySummary: recap("Previous recap", "unavailable"),
    });
    const pendingRow = row();
    await startBackfill([retryRow, pendingRow], updating(retryRow));
    controller.retrySummary(controller.result!.sessions[0]!);
    held.resolve(updating(pendingRow));
    await waitForSummary(0, "updating");
    expectEnsure(retryRow);
  });
});

it("keeps denial across pulse rollovers but admits explicit retry, reconnect and new selections", async () => {
  const filters = { personId: "other", time: "7d" as const, query: "" };
  const denied = new GatewayRequestError({ code: "FORBIDDEN", message: "Not available" });
  request.mockRejectedValue(denied);
  await controller.load(client, filters);
  const read = controller.read;
  controller.invalidate({ reason: "update" });
  await vi.advanceTimersByTimeAsync(3_600_000);
  await controller.load(client, { ...filters });
  await controller.load(client, filters, "refresh");
  expect(request).toHaveBeenCalledTimes(1);
  expect(controller.read).toBe(read);
  expect(controller.error).toContain("Not available");
  await controller.load(client, filters, "retry");
  expect(request).toHaveBeenCalledTimes(2);
  await controller.load(client, filters, "query", false, false);
  await controller.load(client, filters);
  expect(request).toHaveBeenCalledTimes(3);
  await controller.load(client, { ...filters, personId: "different" });
  expect(request).toHaveBeenCalledTimes(4);
});

it("coalesces patches outside the person profile's loaded rows into the slow refresh", async () => {
  const filters = { personId: "other", time: "7d" as const, query: "" };
  request.mockResolvedValue(sessionActivityListing([active], { involvingProfileId: "other" }));
  await controller.load(client, filters);
  const initial = request.mock.calls.length;
  for (let index = 0; index < 12; index++) {
    controller.invalidate({ reason: "patch", sessionKey: `agent:main:other-${index}` });
    await advance(5_000, initial);
  }
  await advance(5_000, initial + 1);

  controller.invalidate({ reason: "patch", sessionKey: active.key });
  const recentReads = () =>
    request.mock.calls.filter(([, params]) => !(params as { activeOnly?: boolean })?.activeOnly)
      .length;
  const before = recentReads();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(recentReads()).toBe(before + 1);
  controller.invalidate({
    reason: "patch",
    sessionKey: "agent:main:new-match",
    session: { participants: [{ identity: { type: "profile", id: "other" } }] },
  });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(recentReads()).toBe(before + 2);
});

it("defers hidden authority changes, absorbs the catch-up and rejects pre-change responses", async () => {
  const { setVisibility } = setupPage();
  const filters = { personId: "other", time: "7d" as const, query: "" };
  request.mockResolvedValueOnce(sessionActivityListing([active]));
  await controller.load(client, filters);
  request.mockReturnValueOnce(held.promise);
  const old = controller.load(client, filters, "refresh");
  setVisibility("hidden");
  controller.invalidate({ reason: "sharing" });
  controller.invalidate({ reason: "profile-identity" });
  await controller.load(client, filters, "query", false, false);
  expect(controller.loading).toBe(false);
  await controller.load(client, filters, "authority");
  await controller.load(client, filters);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(2);
  held.resolve(sessionActivityListing([{ ...active, label: "obsolete" }]));
  await old;
  expect(controller.result?.sessions[0]?.label).not.toBe("obsolete");
  request.mockRejectedValueOnce(new GatewayRequestError({ code: "FORBIDDEN", message: "Revoked" }));
  setVisibility("visible");
  await controller.load(client, filters);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(controller.result).toBeUndefined();
  expect(controller.error).toContain("Revoked");
  request.mockResolvedValueOnce(result);
  controller.invalidate({ reason: "profile-identity" });
  await vi.waitFor(() => expect(controller.error).toBeUndefined());
  await vi.waitFor(() => expect(controller.loading).toBe(false));
  expect(request).toHaveBeenCalledTimes(4);
  expect(controller.result).toEqual(result);
});

it("refreshes membership instead of displaying a chat reclassified as an automation", async () => {
  request.mockResolvedValueOnce(sessionActivityListing([active]));
  await controller.load(client, { personId: null, time: "7d", query: "" });
  controller.invalidate({
    agentId: active.agentId,
    session: { ...active, createdVia: "cron", updatedAt: 200, snapshotAt: 200 },
    ancestorSessions: [],
    reason: "patch",
  });
  expect(controller.result?.sessions).toEqual([active]);
  await advance(5_000, 2);
  expect(controller.result?.sessions).toEqual([]);
});

it("retains certified rows through a busy overlapping read without overflowing", async () => {
  // Keep the busy-read assertion separate from the owner's midnight rollover.
  vi.setSystemTime(new Date(2026, 0, 15, 12));
  const filters = { personId: null, time: "7d" as const, query: "" };
  const sample = (at: number, label: string) => ({
    ...active,
    updatedAt: at,
    snapshotAt: at,
    label,
  });
  request.mockResolvedValueOnce(sessionActivityListing([active]));
  await controller.load(client, filters);
  const pending = createDeferred<SessionsListResult>();
  request.mockReturnValueOnce(pending.promise);
  void controller.load(client, filters, "refresh");
  for (let revision = 1; revision <= 1_500; revision += 1) {
    controller.invalidate({
      agentId: active.agentId,
      session: sample(100 + revision, `Revision ${revision}`),
      ancestorSessions: [],
      reason: "patch",
    });
  }
  pending.resolve(sessionActivityListing([active]));
  await vi.advanceTimersByTimeAsync(59_999);
  expect(controller.result?.sessions).toEqual([sample(1_600, "Revision 1500")]);
  expect(controller.loading).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  await advance(5_001, 3);
});

it.each(["run", "command"] as const)("keeps %s work outside history", async (kind) => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const finished = Array.from({ length: 100 }, (_, index) => ({
    ...active,
    key: `agent:work:done-${index}`,
    sessionId: `done-${index}`,
    hasActiveRun: false,
    activeRunIds: [],
    status: "done" as const,
    updatedAt: 1_000 + index,
  }));
  const ongoing: GatewaySessionRow = {
    ...active,
    key: "agent:work:long-run",
    sessionId: "long-run",
    updatedAt: 1,
    ...(kind === "command"
      ? {
          status: undefined,
          hasActiveRun: false,
          activeRunIds: [],
          waitingForBackgroundProcess: true,
          yieldWaitReasons: ["background-command"],
        }
      : {}),
  };
  routeRunningReads(client, request, [ongoing]);
  request.mockResolvedValueOnce(
    sessionActivityListing(finished, { hasMore: true, totalCount: 400 }),
  );
  await controller.load(client, filters);
  expect(controller.result?.sessions).toHaveLength(101);
  expect(controller.result?.sessions.find((row) => row.key === ongoing.key)).toEqual(ongoing);
  const reads = request.mock.calls.filter(([method]) => method === "sessions.list");
  expect(reads).toHaveLength(1);
  request.mockResolvedValueOnce(
    sessionActivityListing(finished, { hasMore: true, totalCount: 400 }),
  );
  await controller.load(client, filters, "refresh");
  expect(controller.result?.sessions.find((row) => row.key === ongoing.key)).toEqual(ongoing);
  const settled = {
    ...ongoing,
    status: "done" as const,
    hasActiveRun: false,
    activeRunIds: [],
    waitingForBackgroundProcess: undefined,
    yieldWaitReasons: undefined,
    updatedAt: 2,
    snapshotAt: 2,
  };
  controller.invalidate({
    agentId: ongoing.agentId,
    session: settled,
    ancestorSessions: [],
    reason: "run",
  });
  expect(controller.result?.sessions.find((row) => row.key === ongoing.key)).toEqual(settled);
  routeRunningReads(client, request);
  request.mockResolvedValueOnce(
    sessionActivityListing(finished, { hasMore: true, totalCount: 400 }),
  );
  await controller.load(client, filters, "refresh");
  expect(controller.result?.sessions).toEqual(finished);
});

it("keeps Recent when only the running read fails, and closes on denied access", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  routeRunningReads(client, request, () => Promise.reject(new Error("timeout")));
  request.mockResolvedValueOnce(sessionActivityListing([active], { hasMore: true }));
  await controller.load(client, filters);
  expect(controller.result?.sessions).toEqual([active]);
  expect(controller.error).toBeUndefined();
  expect(controller.runningUnavailable).toBe(true);
  routeRunningReads(client, request, () =>
    Promise.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "Activity denied" })),
  );
  request.mockResolvedValueOnce(sessionActivityListing([active], { hasMore: true }));
  await controller.load(client, filters, "retry");
  expect(controller.result).toBeUndefined();
  expect(controller.denied).toBe(true);
  expect(controller.runningUnavailable).toBe(false);
});

it("reports a running list that the Gateway truncated", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  routeRunningReads(client, request, () =>
    Promise.resolve(sessionActivityListing([active], { hasMore: true, totalCount: 101 })),
  );
  request.mockResolvedValueOnce(sessionActivityListing([], { hasMore: true }));
  await controller.load(client, filters);
  expect(controller.runningLimit).toEqual({ total: 101 });
});

it("reads running work on entry and explicit loads, and on event refreshes only when cut off", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const running = vi.fn(() => Promise.resolve(sessionActivityListing([active])));
  routeRunningReads(client, request, running);
  request.mockResolvedValueOnce(sessionActivityListing([active], { hasMore: false }));
  await controller.load(client, filters);
  expect(running).toHaveBeenCalledTimes(1);
  expect(controller.result?.sessions).toEqual([active]);
  request.mockResolvedValueOnce(sessionActivityListing([active], { hasMore: false }));
  await controller.load(client, filters, "refresh");
  expect(running).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce(sessionActivityListing([], { hasMore: true }));
  await controller.load(client, filters, "refresh");
  expect(running).toHaveBeenCalledTimes(2);
});

it("shows Recent while the running read is still pending and closes on a late denial", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const running = createDeferred<SessionsListResult>();
  routeRunningReads(client, request, () => running.promise);
  request.mockResolvedValueOnce(sessionActivityListing([active], { hasMore: true }));
  const loading = controller.load(client, filters);
  await vi.waitFor(() => expect(controller.result?.sessions).toEqual([active]));
  running.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "Activity denied" }));
  await loading;
  expect(controller.result).toBeUndefined();
  expect(controller.denied).toBe(true);
});

it("skips the Recent index until a working row needs a lookup", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const idle = {
    ...active,
    key: "agent:work:idle",
    sessionId: "idle",
    status: "done" as const,
    hasActiveRun: false,
    activeRunIds: [],
  };
  const other = { ...active, key: "agent:work:other", sessionId: "other" };
  const identity = vi.spyOn(sessionActivity, "activityRowIdentity");
  request.mockResolvedValueOnce(sessionActivityListing([idle]));
  await controller.load(client, filters);
  request.mockResolvedValueOnce(sessionActivityListing([active, other]));
  await controller.load(client, filters, "refresh");
  expect(identity).not.toHaveBeenCalled();

  request.mockResolvedValueOnce(sessionActivityListing([active, other]));
  await controller.load(client, filters, "refresh");
  expect(identity).toHaveBeenCalledTimes(4);
  expect(controller.result?.sessions).toEqual([active, other]);
  expect(controller.runningExtras.size).toBe(0);
});

it("skips membership scans when Running has nothing to add or remove", async () => {
  const running = createDeferred<SessionsListResult>();
  routeRunningReads(client, request, () => running.promise);
  request.mockResolvedValue(sessionActivityListing([active]));
  const entry = controller.load(client, { personId: null, time: "7d", query: "" });
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.result?.sessions).toEqual([active]);

  const identity = vi.spyOn(sessionActivity, "activityRowIdentity");
  running.resolve(sessionActivityListing([]));
  await entry;
  expect(identity).not.toHaveBeenCalled();
  expect(controller.result?.sessions).toEqual([active]);
  expect(controller.runningExtras.size).toBe(0);
});

it("marks running rows merged from outside the history window", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:older-run", sessionId: "older-run", updatedAt: 1 };
  const newer = { ...active, key: "agent:work:newer-run", sessionId: "newer-run", updatedAt: 200 };
  const running = createDeferred<SessionsListResult>();
  routeRunningReads(client, request, () => running.promise);
  const recent = { ...active, hasActiveRun: false };
  request.mockResolvedValueOnce(sessionActivityListing([recent], { hasMore: true, totalCount: 2 }));
  const entry = controller.load(client, filters);
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.result?.sessions).toEqual([recent]);

  const identity = vi.spyOn(sessionActivity, "activityRowIdentity");
  running.resolve(sessionActivityListing([older, { ...active }, newer]));
  await entry;
  expect(controller.result?.sessions).toEqual([newer, recent, older]);
  expect([...controller.runningExtras]).toEqual([
    JSON.stringify(["work", newer.key]),
    JSON.stringify(["work", older.key]),
  ]);
  expect(identity.mock.calls.map(([row]) => row.key)).toEqual([newer.key, older.key]);
});

it("reads older running work again after a reconnect", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  const running = vi.fn(() => Promise.resolve(sessionActivityListing([older])));
  routeRunningReads(client, request, running);
  request.mockResolvedValue(sessionActivityListing([], { hasMore: false }));
  await controller.load(client, filters);
  await controller.load(client, filters, "query", false, false);
  await controller.load(client, filters, "query");
  expect(running).toHaveBeenCalledTimes(2);
  expect(controller.result?.sessions).toEqual([older]);
});

it("keeps older running work through passive refreshes until the Gateway stops reporting it", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  const other = { ...active, key: "agent:work:other", sessionId: "other", hasActiveRun: false };
  let stillRunning = [older];
  const running = vi.fn(() => Promise.resolve(sessionActivityListing(stillRunning)));
  routeRunningReads(client, request, running);
  request.mockResolvedValue(sessionActivityListing([], { hasMore: false }));
  await controller.load(client, filters);
  expect(controller.result?.sessions).toEqual([older]);
  request.mockResolvedValue(sessionActivityListing([other], { hasMore: false }));
  await controller.load(client, filters, "refresh");
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
  expect([...controller.runningExtras]).toEqual([JSON.stringify(["work", older.key])]);
  expect(running).toHaveBeenCalledTimes(2);
  stillRunning = [];
  await controller.load(client, filters, "refresh");
  expect(controller.result?.sessions).toEqual([other]);
  expect(controller.runningExtras.size).toBe(0);
  await controller.load(client, filters, "refresh");
  expect(running).toHaveBeenCalledTimes(3);
});

it("does not carry older running work across a scope change or a denial", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  const running = vi.fn(() => Promise.resolve(sessionActivityListing([older])));
  routeRunningReads(client, request, running);
  request.mockResolvedValue(sessionActivityListing([], { hasMore: false }));
  await controller.load(client, filters);
  expect(controller.result?.sessions).toEqual([older]);
  const searched = { ...filters, query: "deploy" };
  running.mockImplementation(() => Promise.resolve(sessionActivityListing([])));
  await controller.load(client, searched);
  await controller.load(client, searched, "refresh");
  expect(controller.result?.sessions).toEqual([]);
  expect(running).toHaveBeenCalledTimes(2);
  running.mockImplementation(() => Promise.resolve(sessionActivityListing([older])));
  await controller.load(client, filters);
  expect(controller.result?.sessions).toEqual([older]);
  request.mockRejectedValueOnce(
    new GatewayRequestError({ code: "FORBIDDEN", message: "Activity denied" }),
  );
  await controller.load(client, filters, "retry");
  await controller.load(client, filters, "refresh");
  expect(controller.result).toBeUndefined();
  expect(controller.denied).toBe(true);
});

it("paces a live search and ignores events from excluded worker rows", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  await controller.load(client, { personId: null, time: "7d", query: "release" });
  request.mockClear();

  for (let second = 0; second < 60; second += 1) {
    controller.invalidate({
      reason: "patch",
      session: { ...active, key: `agent:work:subagent:worker-${second % 15}` },
      ancestorSessions: [],
    });
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(request).not.toHaveBeenCalled();

  for (let second = 0; second < 60; second += 1) {
    controller.invalidate({
      reason: "patch",
      session: { ...active, key: `agent:work:related-${second % 15}` },
      ancestorSessions: [],
    });
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(request).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenLastCalledWith(
    "sessions.list",
    expect.objectContaining({ search: "release" }),
    expect.anything(),
  );
});

it("rechecks running work that ages out of Recent on a passive refresh", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const week = 7 * 24 * 60 * 60_000;
  vi.setSystemTime(dayAt(11, 13, 12));
  const ageing = {
    ...active,
    key: "agent:work:ageing",
    sessionId: "ageing",
    lastActivityAt: Date.now() - week + 60_000,
  };
  const other = { ...active, key: "agent:work:other", sessionId: "other", hasActiveRun: false };
  let stillRunning = [ageing];
  const running = vi.fn(() => Promise.resolve(sessionActivityListing(stillRunning)));
  routeRunningReads(client, request, running);
  request.mockImplementation((_method, params) => {
    const cutoff = Date.now() - (params as { activeMinutes: number }).activeMinutes * 60_000;
    const rows = [ageing, { ...other, lastActivityAt: Date.now() }];
    return Promise.resolve(
      sessionActivityListing(
        rows.filter((row) => row.lastActivityAt >= cutoff),
        { hasMore: false },
      ),
    );
  });
  await controller.load(client, filters);
  expect(controller.result?.sessions.map((row) => row.key)).toContain(ageing.key);
  expect(controller.runningExtras.size).toBe(0);
  vi.setSystemTime(Date.now() + 2 * 60_000);
  await controller.load(client, filters, "refresh");
  expect(controller.result?.sessions.map((row) => row.key)).toContain(ageing.key);
  expect([...controller.runningExtras]).toEqual([JSON.stringify(["work", ageing.key])]);
  expect(running).toHaveBeenCalledTimes(2);
  stillRunning = [];
  await controller.load(client, filters, "refresh");
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key]);
  expect(controller.runningExtras.size).toBe(0);
  await controller.load(client, filters, "refresh");
  expect(running).toHaveBeenCalledTimes(3);
});

it("keeps an unfinished running read distinct from an empty one until a retry finds the run", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  const recent = { ...active, key: "agent:work:notes", sessionId: "notes", hasActiveRun: false };
  let running: () => Promise<unknown> = () => Promise.reject(new Error("timeout"));
  const reads = vi.fn(() => running());
  routeRunningReads(client, request, reads);
  request.mockResolvedValue(sessionActivityListing([], { hasMore: false }));
  await controller.load(client, filters);
  expect(controller.result?.sessions).toEqual([]);
  expect(controller.error).toBeUndefined();
  expect(controller.runningUnavailable).toBe(true);
  request.mockResolvedValue(sessionActivityListing([recent], { hasMore: false }));
  await controller.load(client, filters, "refresh");
  expect(reads).toHaveBeenCalledTimes(2);
  expect(controller.result?.sessions).toEqual([recent]);
  expect(controller.runningUnavailable).toBe(true);
  running = () => Promise.resolve(sessionActivityListing([older]));
  await controller.load(client, filters, "retry");
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([recent.key, older.key]);
  expect(controller.runningUnavailable).toBe(false);
  request.mockResolvedValue(sessionActivityListing([older], { hasMore: false }));
  await controller.load(client, filters, "refresh");
  await controller.load(client, filters, "refresh");
  expect(reads).toHaveBeenCalledTimes(3);
});

it("does not keep an unavailable running read across a scope change", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  routeRunningReads(client, request, [older]);
  request.mockResolvedValue(sessionActivityListing([], { hasMore: false }));
  await controller.load(client, filters);
  routeRunningReads(client, request, () => Promise.reject(new Error("timeout")));
  await controller.load(client, filters, "retry");
  expect(controller.runningUnavailable).toBe(true);
  expect(controller.result?.sessions).toEqual([older]);
  routeRunningReads(client, request, []);
  await controller.load(client, { ...filters, query: "deploy" });
  expect(controller.runningUnavailable).toBe(false);
  expect(controller.result?.sessions).toEqual([]);
});

it("retries only Running and keeps accepted rows while pending and after a second failure", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  const recent = { ...active, key: "agent:work:notes", sessionId: "notes", hasActiveRun: false };
  let running: () => Promise<unknown> = () => Promise.resolve(sessionActivityListing([older]));
  const runningReads = vi.fn(() => running());
  routeRunningReads(client, request, runningReads);
  request.mockResolvedValue(sessionActivityListing([], { hasMore: false }));
  await controller.load(client, filters);
  expect(controller.result?.sessions).toEqual([older]);
  running = () => Promise.reject(new Error("timeout"));
  request.mockResolvedValue(sessionActivityListing([recent], { hasMore: false }));
  await controller.load(client, filters, "refresh");
  const keys = () => controller.result?.sessions.map((row) => row.key);
  expect(keys()).toEqual([recent.key, older.key]);
  expect(controller.runningUnavailable).toBe(true);
  const historyReads = request.mock.calls.length;

  const pending = createDeferred<SessionsListResult>();
  running = () => pending.promise;
  const retrying = controller.retryRunning();
  expect(controller.runningRetrying).toBe(true);
  expect(keys()).toEqual([recent.key, older.key]);
  pending.reject(new Error("timeout again"));
  await retrying;
  expect(controller.runningRetrying).toBe(false);
  expect(controller.runningUnavailable).toBe(true);
  expect(keys()).toEqual([recent.key, older.key]);

  running = () => Promise.resolve(sessionActivityListing([older]));
  await controller.retryRunning();
  expect(controller.runningUnavailable).toBe(false);
  expect(keys()).toEqual([recent.key, older.key]);
  running = () => Promise.resolve(sessionActivityListing([]));
  await controller.retryRunning();
  expect(keys()).toEqual([recent.key]);
  expect(controller.runningExtras.size).toBe(0);
  expect(request.mock.calls.length).toBe(historyReads);
  expect(runningReads).toHaveBeenCalledTimes(5);
});

it("keeps accepted running rows through a full retry whose running read fails", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  routeRunningReads(client, request, [older]);
  request.mockResolvedValue(sessionActivityListing([], { hasMore: false }));
  await controller.load(client, filters);
  routeRunningReads(client, request, () => Promise.reject(new Error("timeout")));
  await controller.load(client, filters, "retry");
  expect(controller.result?.sessions).toEqual([older]);
  expect(controller.runningUnavailable).toBe(true);
});

it("discards a Running retry after a scope change and closes it on denial", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  routeRunningReads(client, request, () => Promise.reject(new Error("timeout")));
  request.mockResolvedValue(sessionActivityListing([], { hasMore: false }));
  await controller.load(client, filters);
  const pending = createDeferred<SessionsListResult>();
  routeRunningReads(client, request, () => pending.promise);
  const retrying = controller.retryRunning();
  routeRunningReads(client, request, []);
  await controller.load(client, { ...filters, query: "deploy" });
  pending.resolve(sessionActivityListing([older]));
  await retrying;
  expect(controller.result?.sessions).toEqual([]);
  expect(controller.runningRetrying).toBe(false);
  routeRunningReads(client, request, () => Promise.reject(new Error("timeout")));
  await controller.load(client, filters);
  routeRunningReads(client, request, () =>
    Promise.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "Activity denied" })),
  );
  await controller.retryRunning();
  expect(controller.result).toBeUndefined();
  expect(controller.denied).toBe(true);
  expect(controller.runningUnavailable).toBe(false);
});

it("shows Running while Recent is pending and after Recent times out or is rejected", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  routeRunningReads(client, request, [older]);
  const recent = createDeferred<SessionsListResult>();
  request.mockReturnValueOnce(recent.promise);
  const loading = controller.load(client, filters);
  await vi.waitFor(() => expect(controller.result?.sessions).toEqual([older]));
  expect(controller.recentPending).toBe(true);
  expect(controller.result?.totalCount).toBe(0);
  recent.reject(new Error("Request timed out"));
  await loading;
  expect(controller.result?.sessions).toEqual([older]);
  expect(controller.error).toBe("Request timed out");
  expect(controller.recentPending).toBe(false);
  expect(controller.loading).toBe(false);
  const other = { ...active, key: "agent:work:other", sessionId: "other", hasActiveRun: false };
  request.mockResolvedValueOnce(sessionActivityListing([other], { hasMore: false }));
  const retry = controller.load(client, filters, "retry");
  expect(controller.initialReadPending).toBe(true);
  await retry;
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
  expect(controller.error).toBeUndefined();
});

it("keeps an accepted older run through a same-scope reconnect until Running settles", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  const other = { ...active, key: "agent:work:other", sessionId: "other", hasActiveRun: false };
  let running = createDeferred<SessionsListResult>();
  routeRunningReads(client, request, () => running.promise);
  request.mockResolvedValue(sessionActivityListing([other], { hasMore: false }));
  const entry = controller.load(client, filters);
  running.resolve(sessionActivityListing([older]));
  await entry;
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
  await controller.load(client, filters, "query", false, false);
  running = createDeferred<SessionsListResult>();
  const checkRunning = vi.spyOn(sessionActivity, "withActiveSessions");
  request.mockResolvedValueOnce(sessionActivityListing([other], { ts: 2, hasMore: false }));
  const reconnect = controller.load(client, filters, "reconnect");
  await vi.waitFor(() => expect(controller.result?.ts).toBe(2));
  expect(controller.loading).toBe(true);
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
  expect(controller.result?.totalCount).toBe(1);
  expect(checkRunning).not.toHaveBeenCalled();
  running.resolve(sessionActivityListing([], { ts: 3 }));
  await reconnect;
  expect(checkRunning).toHaveBeenCalledTimes(1);
  expect(checkRunning.mock.calls[0]?.[1].ts).toBe(3);
  expect(controller.result?.sessions).toEqual([other]);
  expect(controller.runningExtras.size).toBe(0);

  running = createDeferred<SessionsListResult>();
  const accepted = controller.load(client, filters, "reconnect");
  running.resolve(sessionActivityListing([older]));
  await accepted;
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
  running = createDeferred<SessionsListResult>();
  const sharing = controller.load(client, filters, "authority");
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.result?.sessions).toEqual([other]);
  running.resolve(sessionActivityListing([older]));
  await sharing;
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
});

it("does not let a Running read restore rows after Recent is denied, or Recent after Running is", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  const denied = new GatewayRequestError({ code: "FORBIDDEN", message: "Activity denied" });
  let running = createDeferred<SessionsListResult>();
  routeRunningReads(client, request, () => running.promise);
  request.mockRejectedValueOnce(denied);
  const first = controller.load(client, filters);
  await vi.advanceTimersByTimeAsync(0);
  running.resolve(sessionActivityListing([older]));
  await first;
  expect(controller.result).toBeUndefined();
  expect(controller.denied).toBe(true);

  running = createDeferred<SessionsListResult>();
  const recent = createDeferred<SessionsListResult>();
  request.mockReturnValueOnce(recent.promise);
  const second = controller.load(client, filters, "retry");
  running.reject(denied);
  await vi.advanceTimersByTimeAsync(0);
  recent.resolve(sessionActivityListing([active], { hasMore: false }));
  await second;
  expect(controller.result).toBeUndefined();
  expect(controller.denied).toBe(true);
});

it("retries only a failed Running read while Recent is still pending after a reconnect", async () => {
  const filters = { personId: null, time: "7d" as const, query: "" };
  const older = { ...active, key: "agent:work:eight-days", sessionId: "eight-days", updatedAt: 1 };
  const other = { ...active, key: "agent:work:other", sessionId: "other", hasActiveRun: false };
  let running: () => Promise<unknown> = () => Promise.resolve(sessionActivityListing([older]));
  const runningReads = vi.fn(() => running());
  routeRunningReads(client, request, runningReads);
  request.mockResolvedValueOnce(sessionActivityListing([other], { hasMore: false }));
  await controller.load(client, filters);
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
  await controller.load(client, filters, "query", false, false);
  const recent = createDeferred<SessionsListResult>();
  request.mockReturnValueOnce(recent.promise);
  running = () => Promise.reject(new Error("Request timed out"));
  const reconnect = controller.load(client, filters, "reconnect");
  await vi.waitFor(() => expect(controller.runningUnavailable).toBe(true));
  const historyReads = request.mock.calls.length;
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
  running = () => Promise.resolve(sessionActivityListing([older]));
  await controller.retryRunning();
  expect(runningReads).toHaveBeenCalledTimes(3);
  expect(request.mock.calls.length).toBe(historyReads);
  expect(controller.runningUnavailable).toBe(false);
  expect(controller.loading).toBe(true);
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
  recent.resolve(sessionActivityListing([other], { hasMore: false }));
  await reconnect;
  expect(controller.result?.sessions.map((row) => row.key)).toEqual([other.key, older.key]);
  expect(request.mock.calls.length).toBe(historyReads);
});
