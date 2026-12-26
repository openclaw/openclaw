/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { holdReconnectReply } from "../../test-helpers/reconnect-reply.ts";
import { filterSessionRows } from "../sessions/navigation.ts";
import { setSessionInvolvement } from "../sessions/session-involvement-write.runtime.ts";
import {
  createRosterFixture,
  rosterRow,
  rosterResult as result,
} from "./roster-activity-store.test-support.ts";
import { rosterActivityStore } from "./roster-activity-store.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
  vi.useRealTimers();
});

function observe(store: ReturnType<typeof rosterActivityStore>, listener = () => {}) {
  const stop = store.subscribe(listener);
  cleanups.push(stop);
  return stop;
}

function createStore(
  load: (params: unknown) => Promise<SessionsListResult>,
  subscribe = async () => ({ subscribed: true }),
  write?: () => Promise<unknown>,
) {
  const request = createGatewayRequestMock(async (method, params) => {
    if (write && (method === "sessions.setInvolvement" || method === "sessions.delete")) {
      return write();
    }
    if (method === "sessions.subscribe") {
      return subscribe();
    }
    if (method === "sessions.groups.list") {
      return { groups: [], sectionOrder: [] };
    }
    if (method === "sessions.list") {
      return (params as { archived?: string })?.archived === "all"
        ? load(params)
        : { ...result(""), sessions: [], count: 0 };
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });
  return createStoreForRequest(request);
}

function createStoreForRequest(request: ReturnType<typeof createGatewayRequestMock>) {
  const fixture = createRosterFixture(createTestGatewayClient(request), ["main", "ember"]);
  cleanups.push(() => fixture.sessions.dispose());
  return {
    ...fixture,
    request,
    emit: (...args: Parameters<typeof fixture.emit>) => fixture.emit(...args),
  };
}

describe("roster activity lifecycle", () => {
  it("retains ordered agent IDs only while the roster order is unchanged", async () => {
    const { store, context } = createStore(async () => result());
    observe(store);
    await store.refresh();
    const { agentIds, cards } = store.snapshot;
    expect(agentIds).toEqual(["main", "ember"]);
    await store.refresh();
    expect(store.snapshot.cards).not.toBe(cards);
    expect(store.snapshot.agentIds).toBe(agentIds);

    const list = context.agents.state.agentsList!;
    context.agents.state.agentsList = { ...list, agents: list.agents.toReversed() };
    await store.refresh();
    expect(store.snapshot.agentIds).toEqual(["ember", "main"]);
    expect(agentIds).toEqual(["main", "ember"]);
  });

  it("admits an explicit filter during a held reconnect and discards the replaced window", async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => result("Filtered"));
    const { store, context } = createStore(load);
    const release = holdReconnectReply(context.gateway.snapshot.client!);
    observe(store);
    await vi.advanceTimersByTimeAsync(0);
    expect(load).not.toHaveBeenCalled();
    store.setInvolvingMe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledOnce();
    expect(store.snapshot.involvingMe).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledOnce();
  });

  it("completes the current membership window while agent metadata is pending", async () => {
    vi.useFakeTimers();
    const page = createDeferred<SessionsListResult>();
    const load = vi.fn(async () => page.promise);
    const { store, context } = createStore(load);
    const agents = createDeferred<typeof context.agents.state.agentsList>();
    const identity = createDeferred();
    context.agents.ensureList = () => agents.promise;
    context.agentIdentity.ensure = () => identity.promise;
    observe(store);
    cleanups.push(() => {
      agents.resolve(context.agents.state.agentsList);
      identity.resolve();
      page.resolve(result(""));
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    expect(store.snapshot.membershipReady).toBe(false);
    page.resolve(result("Membership before identity"));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.snapshot.membershipReady).toBe(true);
    expect(store.snapshot.loading).toBe(true);

    agents.resolve(context.agents.state.agentsList);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.snapshot.membershipReady).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    const filtered = createDeferred<SessionsListResult>();
    load.mockImplementationOnce(() => filtered.promise);
    store.setInvolvingMe(true);
    expect(store.snapshot.membershipReady).toBe(false);
    expect(store.snapshot.involvingMe).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    filtered.resolve(result("Current filter"));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.snapshot.membershipReady).toBe(true);
    expect(store.snapshot.result?.sessions[0]?.lastMessagePreview).toBe("Current filter");
    identity.resolve();
    await store.refresh();
    expect(load).toHaveBeenCalledTimes(2);
    expect(store.snapshot.loading).toBe(false);
  });

  it("publishes committed archive and restore receipts without events", async () => {
    vi.useFakeTimers();
    const key = "agent:ember:receipt-only";
    let row = rosterRow({
      key,
      sessionId: "receipt-only-session",
      archived: false,
      updatedAt: 1,
    });
    const request = createGatewayRequestMock(async (method, params) => {
      if (method === "sessions.subscribe") {
        return { subscribed: true };
      }
      if (method === "sessions.groups.list") {
        return { groups: [], sectionOrder: [] };
      }
      if (method === "sessions.list") {
        return { ...result(""), sessions: [row] };
      }
      if (method === "sessions.patch") {
        const archived = (params as { archived: boolean }).archived;
        row = { ...row, archived, updatedAt: row.updatedAt! + 1 };
        return {
          ok: true,
          key,
          path: "",
          entry: {
            sessionId: row.sessionId,
            updatedAt: row.updatedAt,
            ...(archived ? { archivedAt: row.updatedAt } : {}),
          },
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });
    const { store, sessions } = createStoreForRequest(request);
    observe(store);
    await store.refresh();
    expect(store.snapshot.result?.sessions[0]?.archived).toBe(false);
    const listReads = request.mock.calls.filter(([method]) => method === "sessions.list").length;
    for (const archived of [true, false]) {
      await sessions.patch(
        key,
        { archived },
        { agentId: "ember", expectedSessionId: row.sessionId, deferListRefresh: true },
      );
      expect(store.snapshot.result?.sessions[0]?.archived).toBe(archived);
      expect(
        filterSessionRows(store.snapshot.result!, { archivedFilter: "all" }).sessions,
      ).toHaveLength(1);
      expect(
        filterSessionRows(store.snapshot.result!, { archivedFilter: "archived" }).sessions,
      ).toHaveLength(archived ? 1 : 0);
      expect(request.mock.calls.filter(([method]) => method === "sessions.list")).toHaveLength(
        listReads,
      );
    }
  });
  it("publishes a complete bounded window only after all three pages arrive", async () => {
    vi.useFakeTimers();
    const rows: GatewaySessionRow[] = Array.from({ length: 300 }, (_, index) => ({
      key: `agent:main:row-${index}`,
      kind: "direct",
      updatedAt: 300 - index,
    }));
    const current = rosterRow({ key: rows[0]!.key, sessionId: "held", updatedAt: 300 });
    const winner = { key: current.key, text: "Latest", timestamp: 20 };
    const fallback = { key: "agent:main:older", text: "Earlier", timestamp: 10 };
    rows[0] = { ...current, lastAssistantMessage: winner };
    const key = "agent:ember:old";
    const runnerUp = rosterRow({ key: rows[1]!.key, sessionId: "second", updatedAt: 299 });
    rows[1] = { ...runnerUp, lastAssistantMessage: { text: "Other", timestamp: 11 } };
    const reply = { key, timestamp: 4, text: "Ready" };
    let running = true;
    let hidden = false;
    const page = (offset: number) => {
      const activeKeys = running ? [key] : undefined;
      const main = {
        agentId: "main",
        reply: rows[0]?.lastAssistantMessage ? winner : fallback,
      };
      const ember = { agentId: "ember", reply, activeKeys };
      return {
        ...result("", true, rows.slice(offset, offset + 100)),
        totalCount: 400,
        nextOffset: offset + 100,
        agentActivity: offset === 200 ? (hidden ? [main] : [main, ember]) : undefined,
      };
    };
    const second = createDeferred<SessionsListResult>();
    cleanups.push(() => second.resolve(page(100)));
    const load = vi.fn(async (params: unknown) => {
      const offset = Number(Reflect.get(params as object, "offset") ?? 0);
      expect(Reflect.get(params as object, "limit")).toBe(100);
      expect(Reflect.get(params as object, "includeAgentActivity")).toBe(
        offset === 200 ? true : undefined,
      );
      return offset === 100 ? second.promise : page(offset);
    });
    const { store, emit } = createStore(load);
    store.setInvolvingMe(true);
    observe(store);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.snapshot.membershipReady).toBe(false);
    second.resolve(page(100));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.snapshot.membershipReady).toBe(true);
    expect(store.snapshot.result?.sessions).toEqual(rows);
    expect(load).toHaveBeenCalledTimes(3);
    expect(store.snapshot.cards[1]).toMatchObject({
      activeNow: true,
      lastActiveAt: 0,
      preview: undefined,
      assistantPreview: "Ready",
    });
    const update = (id: string, hide: boolean) => {
      const session = rosterRow({
        key: `agent:ember:${id}`,
        sessionId: id,
        updatedAt: 1,
        hasActiveRun: running,
        hiddenFromInvolvingMe: hide,
      });
      emit({ reason: "patch", sessionKey: session.key, session, ancestorSessions: [] });
    };
    update("other", true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(3);
    running = false;
    update("old", false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.snapshot.cards[1]?.activeNow).toBe(false);
    hidden = true;
    update("old", true);
    await vi.advanceTimersByTimeAsync(15000);
    expect(store.snapshot.cards[1]?.assistantPreview).toBeUndefined();
    store.setInvolvingMe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.snapshot.cards[0]?.assistantPreview).toBe("Latest");
    const clearReply = async (row: GatewaySessionRow) => {
      const session = { ...row, lastAssistantMessage: null };
      emit({ reason: "transcript", sessionKey: row.key, session, ancestorSessions: [] });
      await vi.advanceTimersByTimeAsync(5000);
    };
    const reads = load.mock.calls.length;
    rows[1] = { ...runnerUp, updatedAt: 300 };
    await clearReply(rows[1]);
    expect(load).toHaveBeenCalledTimes(reads);
    rows[0] = { ...current, updatedAt: 301 };
    await clearReply(rows[0]);
    expect(store.snapshot.cards[0]?.assistantPreview).toBe("Earlier");
  });

  it.each(["hide", "hide outside the window", "delete", "confirm hide"])(
    "follows local visibility changes for %s",
    async (action) => {
      const key = "agent:ember:notes";
      const reply = { key, text: "Ready", timestamp: 2 };
      const recent = { key, updatedAt: 3 };
      const row = rosterRow({
        ...recent,
        sessionId: "notes",
        hiddenFromInvolvingMe: false,
        hasActiveRun: true,
        lastAssistantMessage: reply,
      });
      const other = rosterRow({ key: "agent:ember:other", sessionId: "other" });
      const write = createDeferred();
      const dispatched = createDeferred();
      const outside = action === "hide outside the window" || action === "confirm hide";
      const agentActivity = [{ agentId: "ember", reply, activeKeys: [key] }];
      const { store, sessions } = createStore(
        async (params) =>
          Reflect.get(params as object, "agentId") === "ember"
            ? result("", false, [row, other])
            : { ...result("", false, outside ? [] : [row]), agentActivity },
        undefined,
        () => {
          dispatched.resolve();
          return write.promise;
        },
      );
      store.setInvolvingMe(true);
      observe(store);
      const card = () => store.snapshot.cards[1];
      await vi.waitFor(() => expect(card()?.activeNow).toBe(true));
      if (outside) {
        const list = sessions.observeList({ agentId: "ember", archivedFilter: "all" }, () => {});
        cleanups.push(() => list.dispose());
        await list.refresh();
        expect(store.snapshot.result?.sessions).toEqual([]);
      }
      const hide = (item: GatewaySessionRow) =>
        sessions.setInvolvement(
          { key: item.key, agentId: "ember", expectedSessionId: item.sessionId!, hidden: true },
          setSessionInvolvement,
        );
      const pending =
        action === "delete"
          ? sessions.delete(key, { agentId: "ember", expectedSessionId: "notes" })
          : hide(row);
      const during = card();
      await dispatched.promise;
      if (action === "confirm hide") {
        write.resolve();
        await pending;
        await hide(other);
        expect(card()?.assistantPreview).toBeUndefined();
        return;
      }
      write.reject(new Error("Write failed"));
      await expect(pending).rejects.toThrow("Write failed");
      expect(during).toMatchObject({
        activeNow: false,
        assistantPreview: undefined,
        lastActiveAt: 0,
      });
      expect(card()).toMatchObject({ activeNow: true, assistantPreview: "Ready" });
    },
  );

  it.each(["groups", "stores", "catalogChanged"])(
    "coalesces broad %s invalidation into one authoritative refresh",
    async (change) => {
      vi.useFakeTimers();
      const load = vi
        .fn()
        .mockResolvedValueOnce(result("Old"))
        .mockResolvedValue(result("Current"));
      const { store, emit } = createStore(load);
      observe(store);
      await vi.advanceTimersByTimeAsync(0);
      const payload =
        change === "catalogChanged"
          ? {
              reason: "patch",
              sessionKey: "agent:main:main",
              session: result("Old").sessions[0],
              catalogChanged: true,
            }
          : { reason: change };
      for (let index = 0; index < 10; index += 1) {
        emit(payload);
      }
      await vi.advanceTimersByTimeAsync(20_000);
      expect(load).toHaveBeenCalledTimes(2);
      expect(store.snapshot.result?.sessions[0]?.lastMessagePreview).toBe("Current");
    },
  );

  it("merges newer broadcast rows into an in-flight window without a trailing read", async () => {
    vi.useFakeTimers();
    const row = rosterRow({ sessionId: "held", updatedAt: 1 });
    const updated = { ...row, updatedAt: 2, lastMessagePreview: "Current" };
    const stale = createDeferred<SessionsListResult>();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ ...result(""), sessions: [row] })
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue({ ...result(""), sessions: [updated] });
    const { store, emit } = createStore(load);
    observe(store);
    cleanups.push(() => {
      stale.resolve(result(""));
    });
    await vi.advanceTimersByTimeAsync(0);
    const refresh = store.refresh();
    await vi.advanceTimersByTimeAsync(0);
    emit({
      reason: "patch",
      sessionKey: row.key,
      session: updated,
    });
    expect(store.snapshot.result?.sessions[0]).toEqual(updated);
    await vi.advanceTimersByTimeAsync(200);
    stale.resolve({ ...result("Stale"), sessions: [row] });
    await refresh;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(store.snapshot.result?.sessions[0]).toEqual(updated);
    expect(store.snapshot.loading).toBe(false);
  });

  it.each([false, true])(
    "does not admit unknown active events into the shared window (involvingMe=%s)",
    async (involvingMe) => {
      const load = vi.fn(async () => result("Listed session"));
      const { store, emit } = createStore(load);
      store.setInvolvingMe(involvingMe);
      observe(store);
      await vi.waitFor(() => expect(store.snapshot.result?.sessions).toHaveLength(1));
      expect(load).toHaveBeenCalledWith(expect.objectContaining({ excludeDock: true }));
      if (involvingMe) {
        expect(load).toHaveBeenCalledWith(expect.objectContaining({ involvingMe: true }));
      } else {
        expect(load).not.toHaveBeenCalledWith(expect.objectContaining({ involvingMe: true }));
      }
      const window = store.snapshot.result;
      emit(
        {
          agentId: "ember",
          session: {
            key: "agent:ember:unlisted",
            kind: "direct",
            updatedAt: 10,
            hasActiveRun: true,
            status: "running",
          },
        },
        "session.message",
      );
      expect(store.snapshot.result).toBe(window);
      expect(store.snapshot.cards.find((card) => card.id === "ember")?.activeNow).toBe(false);
      expect(load).toHaveBeenCalledTimes(1);
    },
  );

  it("retains usable agent identities and the last activity window when an activity refresh fails", async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error("Activity temporarily unavailable"))
      .mockResolvedValueOnce(result("Recovered activity"))
      .mockRejectedValueOnce(new Error("Refresh failed"));
    const { store } = createStore(load);
    observe(store);
    await vi.waitFor(() => expect(store.snapshot.error).toBe("Activity temporarily unavailable"));
    expect(store.snapshot.cards.map((card) => card.id)).toEqual(["main", "ember"]);
    expect(store.snapshot.result).toBeNull();
    await store.refresh();
    expect(store.snapshot.error).toBeNull();
    expect(store.snapshot.cards[0]?.preview).toBe("Recovered activity");
    const previous = store.snapshot.result;
    await store.refresh();
    expect(store.snapshot.error).toBe("Refresh failed");
    expect(store.snapshot.result).toBe(previous);
    expect(store.snapshot.cards[0]?.preview).toBe("Recovered activity");
  });

  it("shows canonical observer failure and recovery independently of primary errors", async () => {
    vi.useFakeTimers();
    const firstSubscription = createDeferred<{ subscribed: boolean }>();
    const recoveryList = createDeferred<SessionsListResult>();
    const subscribe = vi
      .fn()
      .mockReturnValueOnce(firstSubscription.promise)
      .mockResolvedValue({ subscribed: true });
    const { store, sessions, source, request } = createStore(
      async () => result("Usable roster"),
      subscribe,
    );
    const notify = vi.fn();
    observe(store, notify);
    const operationError = "Another agent's primary list failed";
    cleanups.push(() => {
      firstSubscription.resolve({ subscribed: true });
      recoveryList.resolve(result(""));
    });
    source.publish(source.gateway.snapshot);
    await vi.advanceTimersByTimeAsync(0);
    const previous = store.snapshot.result;
    expect(previous?.sessions[0]?.lastMessagePreview).toBe("Usable roster");
    request.mockRejectedValueOnce(new Error(operationError));
    await sessions.refresh({ agentId: "ember", force: true });
    expect(sessions.state.error).toBe(operationError);
    notify.mockClear();
    firstSubscription.reject(
      gatewayRequestError("UNAVAILABLE", "Session updates unavailable", {
        retryable: true,
        retryAfterMs: 100,
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(store.snapshot.error ?? store.snapshot.subscriptionError).toBe(
      "Session updates unavailable",
    );
    expect(notify).toHaveBeenCalled();
    expect(store.snapshot.result).toBe(previous);
    expect(subscribe).toHaveBeenCalledTimes(1);

    request.mockRejectedValueOnce(new Error(operationError));
    await sessions.refresh({ agentId: "ember", force: true });
    expect(sessions.state.error).toBe(operationError);
    expect(store.snapshot.error).toBeNull();
    expect(store.snapshot.subscriptionError).toBe("Session updates unavailable");
    request.mockImplementationOnce(async (method) => {
      expect(method).toBe("sessions.subscribe");
      request.mockReturnValueOnce(recoveryList.promise);
      return subscribe();
    });
    notify.mockClear();
    await vi.advanceTimersByTimeAsync(100);
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(sessions.state.error).toBe(operationError);
    expect(store.snapshot.subscriptionError).toBeNull();
    expect(notify).toHaveBeenCalled();
    expect(store.snapshot.result).toBe(previous);
    recoveryList.resolve({ ...result(""), sessions: [], count: 0 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.snapshot.error ?? store.snapshot.subscriptionError).toBeNull();
    expect(store.snapshot.cards[0]?.preview).toBe("Usable roster");
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it("follows agent and identity changes without a session event or a second activity load", async () => {
    const load = vi.fn(async () => result("Existing activity"));
    const { store, context } = createStore(load);
    const agentListeners = new Set<() => void>();
    const identityListeners = new Set<() => void>();
    context.agents.subscribe = (listener) => {
      const notify = () => listener(context.agents.state);
      agentListeners.add(notify);
      return () => agentListeners.delete(notify);
    };
    context.agentIdentity.subscribe = (listener) => {
      identityListeners.add(listener);
      return () => identityListeners.delete(listener);
    };
    const detach = observe(store);
    await vi.waitFor(() => expect(store.snapshot.loading).toBe(false));
    await vi.waitFor(() => expect(store.snapshot.cards).toHaveLength(2));
    context.agents.state.agentsList = {
      ...context.agents.state.agentsList!,
      agents: [{ id: "main", name: "Renamed" }, { id: "new-agent" }],
    };
    agentListeners.forEach((notify) => notify());
    expect(store.snapshot.cards.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: "main", name: "Renamed" },
      { id: "new-agent", name: "new-agent" },
    ]);
    context.agentIdentity.get = (id) =>
      id === "new-agent" ? { agentId: id, name: "New identity", emoji: "🌻", avatar: "" } : null;
    identityListeners.forEach((notify) => notify());
    expect(store.snapshot.cards.find(({ id }) => id === "new-agent")).toMatchObject({
      name: "New identity",
      textAvatar: "🌻",
    });
    expect(load).toHaveBeenCalledTimes(1);
    detach();
    expect(agentListeners.size).toBe(0);
    expect(identityListeners.size).toBe(0);
  });

  it("shares cross-agent rows and reconciles activity, unread, and new membership", async () => {
    vi.useFakeTimers();
    let rows: GatewaySessionRow[] = [
      { key: "agent:main:pinned", kind: "direct", pinned: true, updatedAt: 1 },
      { key: "agent:ember:task", kind: "direct", updatedAt: 2 },
      { key: "agent:ember:old", kind: "direct", updatedAt: 3, archived: true },
    ];
    const load = vi.fn(async () => ({ ...result(""), sessions: rows, count: rows.length }));
    const { store, emit } = createStore(load);
    observe(store);
    observe(store);
    await vi.waitFor(() => expect(store.snapshot.result?.sessions).toEqual(rows));
    expect(load).toHaveBeenCalledTimes(1);
    expect(store.snapshot.cards[1]?.id).toBe("ember");
    expect(store.snapshot.cards[1]?.lastActiveAt).toBe(2);
    emit(
      {
        agentId: "ember",
        session: { key: "agent:ember:task", updatedAt: 4, hasActiveRun: true },
      },
      "session.message",
    );
    expect(store.snapshot.cards[1]?.activeNow).toBe(true);
    emit(
      {
        agentId: "ember",
        session: { key: "agent:ember:task", updatedAt: 5, hasActiveRun: false, unread: true },
      },
      "session.message",
    );
    expect(store.snapshot.result?.sessions.find((row) => row.key === rows[1]?.key)).toMatchObject({
      unread: true,
      hasActiveRun: false,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(1);
    rows = [...rows, { key: "agent:main:new", kind: "direct", updatedAt: 6 }];
    emit({ session: rows[3] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.snapshot.result?.sessions).toHaveLength(4);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
