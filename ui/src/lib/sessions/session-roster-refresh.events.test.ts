// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { session } from "../../test-helpers/app-sidebar-cases/roster.test-support.ts";
import { createGatewayHarness } from "../../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import {
  createGatewayHarness as createSessionGatewayHarness,
  sessionsResult,
} from "./session-capability.test-support.ts";
import {
  advance,
  delay,
  listParams,
  ownRoster,
  ownerCountsFixture,
  rosterPage,
} from "./session-roster-refresh.test-support.ts";

function changed(payload: Record<string, unknown>) {
  return { type: "event" as const, event: "sessions.changed", payload };
}

function makeRow(id: string, updatedAt: number, fields: Partial<GatewaySessionRow> = {}) {
  return session("main", updatedAt, { key: `agent:main:${id}`, sessionId: id, ...fields });
}

function snapshot(row: GatewaySessionRow, fields: Record<string, unknown> = {}) {
  return { reason: "patch", sessionKey: row.key, session: row, ancestorSessions: [], ...fields };
}

function fixture(request: Parameters<typeof createTestGatewayClient>[0]) {
  const client = createTestGatewayClient(request);
  const harness = createGatewayHarness(client);
  return {
    ...harness,
    ...ownRoster(harness.gateway),
    emit: (payload: Record<string, unknown>) => harness.publishEvent("sessions.changed", payload),
  };
}

describe("session roster event traffic", () => {
  beforeEach(() => vi.useFakeTimers());
  it("refreshes the unread summary for a changed dot but not a rename", async () => {
    const query = { source: "agent-roster", unreadAgentsOnly: true, backgroundOnly: true } as const;
    const reads = vi.fn(() => ({ ...sessionsResult([]), unreadAgentIds: [] as string[] }));
    const { sessions, watch, emit } = fixture(async (_method, params) =>
      Reflect.get(params ?? {}, "unreadAgentsOnly") ? reads() : sessionsResult([]),
    );
    watch(query);
    await sessions.refreshList(query);
    const row = makeRow("other", 10, { archived: false, unread: false, label: "Renamed" });
    emit(snapshot(row));
    await advance(6000);
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockReturnValue({ ...sessionsResult([]), unreadAgentIds: ["main"] });
    emit(snapshot({ ...row, unread: true, updatedAt: 20 }));
    await advance(6000);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(sessions.listSnapshot(query).result?.unreadAgentIds).toEqual(["main"]);
    const read = makeRow("read", 30, { archived: false, unread: false, lastReadAt: 25 });
    for (let n = 0; n < 5; n++) {
      emit(snapshot({ ...read, updatedAt: 30 + n, label: `Rename ${n}` }));
      await advance(100);
    }
    expect(reads).toHaveBeenCalledTimes(2);
    await advance(6000);
    expect(reads).toHaveBeenCalledTimes(3);
  });
  it.each([false, true])(
    "keeps scoped sidebar move membership until a changed sample is refreshed (held: %s)",
    async (held) => {
      const moves = { added: ["agent:main:moved"], removed: [] };
      const parent = makeRow("parent", 10, held ? { sidebarMoves: moves } : {});
      const read = vi.fn(async () => sessionsResult([parent]));
      const { sessions, emit } = fixture(read);
      await sessions.refresh({ agentId: "main", force: true });
      emit(
        snapshot({
          ...parent,
          updatedAt: 20,
          label: "Renamed",
          ...(held ? { sidebarMoves: structuredClone(moves) } : {}),
        }),
      );
      await advance(6000);
      expect(read).toHaveBeenCalledTimes(1);
      expect(sessions.state.result?.sessions[0]?.label).toBe("Renamed");
      emit(snapshot(makeRow("parent", 30, held ? {} : { sidebarMoves: moves })));
      expect(sessions.state.result?.sessions[0]?.sidebarMoves).toEqual(parent.sidebarMoves);
      await advance(6000);
      expect(read).toHaveBeenCalledTimes(2);
    },
  );
  it("batches uncertain parent links into one filtered read without flashing archived children", async () => {
    const parent = makeRow("parent", 10, { childSessions: ["agent:main:active"] });
    const confirmed = [...parent.childSessions!, "agent:main:new"];
    let reads = 0;
    const { sessions, emit } = fixture(async () => {
      reads++;
      return sessionsResult([
        reads === 1 ? parent : { ...parent, updatedAt: 40, childSessions: confirmed },
      ]);
    });
    await sessions.refresh({ agentId: "main", force: true });
    for (const updatedAt of [20, 30]) {
      emit(
        snapshot({ ...parent, updatedAt, childSessions: [...confirmed, "agent:main:archived"] }),
      );
      expect(sessions.state.result?.sessions[0]?.childSessions).toEqual(parent.childSessions);
    }
    await advance(6000);
    expect(reads).toBe(2);
    expect(sessions.state.result?.sessions[0]?.childSessions).toEqual(confirmed);
  });
  it("refreshes shared and personal membership only when a row crosses its window", async () => {
    vi.setSystemTime(100_000);
    const viewer = { type: "profile", id: "profile-ada" } as const;
    const actor = (id: string) => ({
      type: "human" as const,
      id,
      identity: { type: "profile" as const, id },
    });
    const rows: GatewaySessionRow[] = Array.from({ length: 270 }, (_, index) =>
      makeRow(`conversation-${index}`, index < 250 ? 99_000 - index : 90_000 - index, {
        isMain: false,
        snapshotAt: 100_000,
        owner: { actor: actor(index === 0 || index >= 250 ? viewer.id : "profile-sam") },
        participants: index === 0 || index >= 250 ? [] : [{ identity: viewer }],
        hiddenFromInvolvingMe: false,
        hasActiveRun: false,
        status: "done",
        unread: true,
        lastReadAt: 98_000,
      }),
    );
    const shared = { agentId: "main", limit: 200 };
    const personal = { ...shared, involvingMe: true };
    const reads = { shared: 0, personal: 0 };
    const request = async (method: string, params?: unknown) => {
      const queryParams = listParams(method, params);
      const scope = queryParams.involvingMe ? "personal" : "shared";
      const eligible = rows
        .filter(
          (row) =>
            !queryParams.involvingMe ||
            (row.hiddenFromInvolvingMe === false &&
              (row.owner?.actor.identity?.id === viewer.id ||
                row.participants?.some(({ identity }) => identity.id === viewer.id))),
        )
        .toSorted((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
      const page = eligible.slice(0, queryParams.limit);
      const ownerRows = queryParams.ownerFirst
        ? eligible.filter((row) => row.owner?.actor.id === viewer.id && !page.includes(row))
        : [];
      reads[scope]++;
      return rosterPage([...page, ...ownerRows], eligible.length, 200, Date.now());
    };
    const harness = createGatewayHarness(createTestGatewayClient(request));
    harness.publish({ selfUser: { id: viewer.id, identity: viewer } });
    const { sessions, watch, listRows } = ownRoster(harness.gateway);
    watch(personal);
    const emit = (row: GatewaySessionRow) =>
      harness.publishEvent("sessions.changed", snapshot(row, { agentId: "main" }));
    const update = (index: number, fields: Partial<GatewaySessionRow>) => {
      rows[index] = { ...rows[index]!, snapshotAt: Date.now() + 1, ...fields };
      emit(rows[index]!);
    };
    await Promise.all([
      sessions.refresh({ ...shared, force: true }),
      sessions.refreshList(personal),
    ]);
    expect(sessions.state.result?.sessions).toHaveLength(220);
    expect(listRows(personal)).toHaveLength(200);
    const settledReads = { ...reads };
    update(8, { updatedAt: 100_001, unread: false, lastReadAt: Date.now() });
    for (const query of [shared, personal]) {
      expect(listRows(query)?.[0]).toMatchObject({
        key: rows[8]!.key,
        unread: false,
        lastReadAt: Date.now(),
      });
    }
    expect(reads).toEqual(settledReads);
    update(250, { updatedAt: 90_100 });
    await advance(5_200);
    expect(reads.shared).toBe(settledReads.shared);
    update(250, { updatedAt: Date.now() });
    await advance(5_200);
    expect(reads.shared).toBe(settledReads.shared + 1);
    expect(sessions.state.result?.sessions).toHaveLength(219);
    expect(
      sessions.state.result?.sessions.some((row) => row.key === "agent:main:conversation-199"),
    ).toBe(false);
    expect(listRows(personal)?.[0]?.key).toBe(rows[250]!.key);
    for (const [index, patch] of [
      [0, { owner: { actor: actor("profile-sam") } }],
      [1, { hiddenFromInvolvingMe: true }],
      [2, { participants: [] }],
    ] satisfies Array<[number, Partial<GatewaySessionRow>]>) {
      const before = reads.personal;
      update(index, { ...patch, updatedAt: Date.now() });
      await advance(5_200);
      const held = listRows(personal) ?? [];
      expect(reads.personal).toBe(before + 1);
      expect(held).toHaveLength(200);
      expect(held.some((row) => row.key === rows[index]!.key)).toBe(false);
    }
  });

  it.each([false, true])(
    "refills a promoted held row omitted by an overlapping 200-row response (personal: %s)",
    async (personal) => {
      const viewer = { type: "profile", id: "profile-ada" } as const;
      const held = Array.from({ length: 200 }, (_, index) =>
        makeRow(`held-${index}`, 10_000 - index, {
          isMain: false,
          participants: [{ identity: viewer }],
          hiddenFromInvolvingMe: false,
        }),
      );
      const incoming = {
        ...held[0]!,
        key: "agent:main:incoming",
        sessionId: "incoming",
        updatedAt: 15_000,
      };
      const promoted = { ...held[199]!, updatedAt: 20_000, unread: true, snapshotAt: 30_000 };
      const page = (rows: GatewaySessionRow[]) => rosterPage(rows, 201, 200);
      const pending = createDeferred<SessionsListResult>();
      const request = vi.fn().mockResolvedValue(page([promoted, incoming, ...held.slice(0, 198)]));
      request.mockResolvedValueOnce(page(held));
      if (personal) {
        request.mockResolvedValueOnce(page(held));
      }
      request.mockReturnValueOnce(pending.promise);
      const harness = createGatewayHarness(createTestGatewayClient(request));
      harness.publish({ selfUser: { id: viewer.id, identity: viewer } });
      const { sessions, watch, listResult, resolveOnCleanup } = ownRoster(harness.gateway);
      const query = { agentId: "main", limit: 200, ...(personal ? { involvingMe: true } : {}) };
      if (personal) {
        watch(query);
      }
      resolveOnCleanup([pending, page([])]);
      if (personal) {
        await sessions.refresh({ agentId: "main", limit: 200 });
      }
      await sessions.refreshList(query);
      const bootReads = request.mock.calls.length;
      const refresh = sessions.refreshList({ ...query, force: true });
      await advance();
      expect(request).toHaveBeenCalledTimes(bootReads + 1);
      harness.publishEvent("sessions.changed", snapshot(promoted));
      pending.resolve(page([incoming, ...held.slice(0, 199)]));
      await refresh;
      expect(request).toHaveBeenCalledTimes(bootReads + 1);
      await advance(5_000);
      expect(request).toHaveBeenCalledTimes(bootReads + 2);
      const result = listResult(query);
      expect(result?.sessions).toHaveLength(200);
      expect(result?.sessions[0]).toMatchObject({
        key: promoted.key,
        updatedAt: 20_000,
        unread: true,
      });
      expect(result?.sessions[1]?.key).toBe(incoming.key);
      expect(result?.sessions.some((row) => row.key === held[198]!.key)).toBe(false);
    },
  );

  it("catches up a retained managed window after an event overlaps its reconnect read", async () => {
    const held = makeRow("archived", 1, {
      isMain: false,
      archived: true,
      label: "Previous connection",
      snapshotAt: 1,
    });
    const updated = {
      ...held,
      updatedAt: 2,
      snapshotAt: 2,
      label: "Current connection",
      unread: true,
    };
    const stale = createDeferred<SessionsListResult>();
    const managedReads = vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue(sessionsResult([updated], 2));
    const oldClient = createTestGatewayClient(async () => sessionsResult([held], 1));
    const nextClient = createTestGatewayClient(async (method, params) => {
      expect(method).toBe("sessions.list");
      return Reflect.get(params ?? {}, "archived") === "all"
        ? managedReads()
        : sessionsResult([], 1);
    });
    const harness = createSessionGatewayHarness(oldClient);
    const { sessions, watch, listRows, resolveOnCleanup } = ownRoster(harness.gateway);
    const query = { agentId: "main", archivedFilter: "all" as const };
    watch(query);
    resolveOnCleanup([stale, sessionsResult([], 1)]);
    await sessions.refreshList(query);
    harness.publish(false);
    harness.publish(true, nextClient);
    await advance();
    expect(managedReads).toHaveBeenCalledOnce();
    harness.emitEvent(changed(snapshot(updated)));
    stale.resolve(sessionsResult([held], 1));
    await advance(5_000);
    expect(listRows(query)).toEqual([updated]);
    expect(managedReads).toHaveBeenCalledTimes(2);
  });

  it("keeps dock snapshots out of ordinary roster membership without repeated list reads", async () => {
    const held = session("main", 1, { sessionId: "held" });
    const dock = makeRow("board-agent", 2, { isDock: true });
    const request = vi.fn(async () => sessionsResult([held], 1));
    const { sessions, ...harness } = fixture(request);
    await sessions.refresh({ agentId: "main", excludeDock: true, force: true });
    harness.emit(snapshot(dock));
    harness.emit(snapshot({ ...held, updatedAt: 3, label: "Updated title" }));
    await advance(5_000);
    expect(request).toHaveBeenCalledOnce();
    expect(sessions.state.result?.sessions).toEqual([
      { ...held, updatedAt: 3, label: "Updated title" },
    ]);
  });

  it.each([false, true, "FORBIDDEN"] as const)(
    "retries transient membership failures automatically and denied queries explicitly (%s)",
    async (mode) => {
      const managed = mode !== false;
      const held = session("main", 1, { sessionId: "held" });
      const updated = { ...held, updatedAt: 2 };
      let rows = [held];
      let fail = false;
      let reads = 0;
      const harness = fixture(async (_method, params) => {
        const selected = (Reflect.get(params ?? {}, "archived") === "all") === managed;
        reads += Number(selected);
        if (selected && fail) {
          throw new GatewayRequestError({
            code: typeof mode === "string" ? mode : "UNAVAILABLE",
            message: "List unavailable",
          });
        }
        return sessionsResult(rows, 1);
      });
      const { sessions, watch, listRows } = harness;
      const query = { agentId: "main", ...(managed ? { archivedFilter: "all" as const } : {}) };
      if (managed) {
        watch(query);
      }
      await sessions.refreshList({ ...query, force: true });
      fail = true;
      harness.emit({ reason: "stores" });
      await advance(5_000);
      expect(sessions.listSnapshot(query).error).toBe("List unavailable");
      fail = false;
      rows = [makeRow("new", 3), updated];
      harness.emit({ reason: "patch", session: updated });
      await advance(20_000);
      expect(reads).toBe(mode === "FORBIDDEN" ? 2 : 3);
      if (mode === "FORBIDDEN") {
        await sessions.refreshList(query);
      }
      expect(sessions.listSnapshot(query).error).toBeNull();
      expect(listRows(query)).toEqual(rows);
    },
  );

  it.each(["child", "parent"])(
    "refreshes related parent facts when lineage is recorded on the %s row",
    async (lineage) => {
      const parent = makeRow("parent", 10, {
        hasActiveSubagentRun: true,
        ...(lineage === "parent" ? { childSessions: ["agent:main:child"] } : {}),
      });
      const child = makeRow("child", 20, {
        hasActiveRun: true,
        ...(lineage === "child" ? { spawnedBy: parent.key } : {}),
      });
      const stopped = { ...child, hasActiveRun: false, updatedAt: 30 };
      const finalRows = [stopped, { ...parent, hasActiveSubagentRun: false }];
      const request = vi
        .fn()
        .mockResolvedValueOnce(sessionsResult([child, parent], 1))
        .mockResolvedValue(sessionsResult(finalRows, 2));
      const { sessions, ...harness } = fixture(request);
      await sessions.refresh({ agentId: "main", force: true });
      harness.emit({ reason: "patch", session: stopped });
      await advance(5_000);
      expect(request).toHaveBeenCalledTimes(2);
      expect(sessions.state.result?.sessions).toEqual(finalRows);
    },
  );

  it.each(["enter", "unpin", "archive", "owner-prefix", "create", "unknown-mutation"])(
    "refreshes membership after %s changes its boundary",
    async (change) => {
      const limited = change !== "create" && change !== "unknown-mutation";
      const entering = change === "enter" || !limited;
      const held = makeRow(
        "held",
        change === "unpin" || change === "owner-prefix" ? 10 : 40,
        change === "unpin" ? { pinned: true, pinnedAt: 5 } : {},
      );
      const recent = makeRow("recent", 30);
      const boundary = makeRow("boundary", 20);
      const incoming = makeRow("incoming", 50);
      const next = entering
        ? incoming
        : {
            ...held,
            updatedAt: change === "owner-prefix" ? 50 : held.updatedAt,
            ...(change === "unpin" ? { pinned: false, pinnedAt: undefined } : {}),
            ...(change === "archive" ? { archived: true } : {}),
          };
      const initialRows = !limited
        ? [held]
        : change === "owner-prefix"
          ? [held, recent, boundary]
          : [held, recent];
      const finalRows = entering
        ? [next, held]
        : change === "owner-prefix"
          ? [next, recent]
          : [recent, boundary];
      const page = (rows: typeof initialRows) => ({
        ...sessionsResult(rows, 1),
        ...(limited ? { totalCount: 4, limitApplied: 2, nextOffset: 2, hasMore: true } : {}),
      });
      const request = vi
        .fn()
        .mockResolvedValueOnce(page(initialRows))
        .mockResolvedValue(page(finalRows));
      const { sessions, listRows, ...gatewayHarness } = fixture(request);
      await sessions.refresh({
        agentId: "main",
        ...(limited ? { limit: 2 } : {}),
        ownerFirst: change === "owner-prefix",
        force: true,
      });
      for (let index = 0; index < (limited ? 10 : 1); index += 1) {
        gatewayHarness.emit({
          reason: limited ? "patch" : change,
          sessionKey: next.key,
          ...(limited ? { pinnedAt: null } : { ancestorSessions: [] }),
          session: next,
        });
      }
      if (!limited) {
        expect(listRows({ agentId: "main" })).toEqual(initialRows);
      }
      await advance(limited ? 20_000 : 5_000);
      expect(request).toHaveBeenCalledTimes(2);
      expect(sessions.state.result?.sessions).toEqual(finalRows);
      if (limited) {
        expect(sessions.state.result).toMatchObject({ hasMore: true, nextOffset: 2, count: 2 });
      }
    },
  );

  it.each([
    "snapshot",
    "active-message",
    "terminal-message",
    "invalidation",
    "filtered",
    "all",
    "sessions-page",
    "dashboard",
    "other-owner",
    "other-owner-partial",
  ])("bounds requests during a continuous %s stream", async (stream) => {
    const otherOwner = stream.startsWith("other-owner");
    const managed =
      ["filtered", "all", "sessions-page", "dashboard"].includes(stream) || otherOwner;
    const row = session("main", 1, {
      sessionId: "tracked",
      hasActiveRun: true,
      hasBoard: true,
      owner: { actor: { type: "human", id: "other" } },
    });
    let reads = 0;
    const gatewayHarness = fixture(async (method, params) => {
      expect(method).toBe("sessions.list");
      if (stream === "filtered" && !Reflect.get(params ?? {}, "search")) {
        return sessionsResult([], 0);
      }
      reads += 1;
      if (reads > 1) {
        await delay(1_000);
      }
      const ownerId = Reflect.get(params ?? {}, "ownerId");
      return sessionsResult(ownerId && ownerId !== row.owner?.actor.id ? [] : [row], reads);
    });
    const { sessions, watch, listRows, settle } = gatewayHarness;
    const query = {
      agentId: "main",
      ...(otherOwner ? { ownerId: " selected " } : {}),
      ...(stream === "filtered" ? { search: "tracked" } : {}),
      ...(stream === "all" ? { archivedFilter: "all" as const } : {}),
      ...(stream === "sessions-page"
        ? { includeDerivedTitles: false, includeLastMessage: false, includeUnknown: false }
        : {}),
      ...(stream === "dashboard" ? { hasBoard: true, archivedFilter: "all" as const } : {}),
    };
    if (managed) {
      watch(query);
    }
    settle(() => advance(1_000));
    if (managed && stream !== "filtered") {
      await sessions.refresh({ agentId: "main", force: true });
    }
    const initial = sessions.refreshList({ ...query, force: true });
    if (managed && stream !== "filtered") {
      await advance(1_000);
    }
    await initial;
    const initialReads = reads;
    for (let index = 0; index < 600; index += 1) {
      gatewayHarness.publishEvent(
        stream.endsWith("-message") ? "session.message" : "sessions.changed",
        {
          sessionKey: row.key,
          agentId: "main",
          phase: "message",
          ...(stream === "snapshot" ? {} : { reason: stream }),
          ...(stream === "invalidation"
            ? {}
            : {
                ...(stream === "other-owner-partial" ? {} : { ancestorSessions: [] }),
                session: {
                  ...row,
                  updatedAt: index + 2,
                  totalTokens: index + 1,
                  hasActiveRun: stream !== "terminal-message",
                  unread: index % 2 === 0,
                  lastReadAt: index + 1,
                },
              }),
        },
      );
      await advance(100);
    }
    if (!["invalidation", "filtered", "other-owner-partial"].includes(stream)) {
      expect(reads - initialReads).toBe(0);
      expect(
        stream === "other-owner" ? sessions.state.result?.sessions[0] : listRows(query)?.[0],
      ).toMatchObject({
        totalTokens: 600,
        unread: false,
        lastReadAt: 600,
      });
      if (stream === "other-owner") {
        expect(listRows(query)).toEqual([]);
        row.owner = { actor: { type: "human", id: "selected" } };
        row.updatedAt = 602;
        gatewayHarness.publishEvent("sessions.changed", snapshot(row));
        await advance(6_000);
        expect(listRows(query)?.[0]?.owner?.actor.id).toBe("selected");
        expect(reads - initialReads).toBeGreaterThan(0);
      }
    } else {
      expect(reads - initialReads).toBeGreaterThan(1);
      expect(reads - initialReads).toBeLessThanOrEqual(15);
    }
  });

  it.each([false, true])(
    "refreshes only the background list of a hidden page (managed: %s)",
    async (managed) => {
      const visibility = vi.spyOn(document, "visibilityState", "get");
      visibility.mockReturnValue("visible");
      const row = session("main", 1);
      const query = { agentId: "main", ...(managed ? { search: "tracked" } : {}) };
      const request = vi.fn(async () => sessionsResult([row], 1));
      const gatewayHarness = createGatewayHarness(createTestGatewayClient(request));
      const { sessions, watch, settle } = ownRoster(gatewayHarness.gateway);
      if (managed) {
        watch(query);
      }
      settle(() => visibility.mockRestore());
      await sessions.refreshList({ ...query, force: true });
      const change = async () => {
        request.mockClear();
        gatewayHarness.publishEvent("sessions.changed", { sessionKey: row.key, reason: "patch" });
        await advance(20_000);
        return request.mock.calls.length;
      };
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(await change()).toBe(0);
      sessions.setBackgroundLists([{ ...query, search: "other" }]);
      expect(await change()).toBe(0);
      sessions.setBackgroundLists([query]);
      await advance(20_000);
      expect(request).toHaveBeenCalled();
      expect(await change()).toBeGreaterThan(0);
      sessions.setBackgroundLists([]);
      expect(await change()).toBe(0);
    },
  );

  it.each([false, true])(
    "rechecks page visibility after background admission (managed: %s)",
    async (managed) => {
      const visibility = vi.spyOn(document, "visibilityState", "get");
      visibility.mockReturnValue("visible");
      const row = session("main", 1);
      const query = { agentId: "main", ...(managed ? { search: "tracked" } : {}) };
      const request = vi.fn(async () => sessionsResult([row], 1));
      const client = createTestGatewayClient(request);
      const gatewayHarness = createGatewayHarness(client);
      const { gateway } = gatewayHarness;
      const bootstrap = createConnectionBootstrapCoordinator();
      bootstrap.synchronize({ client, connected: true });
      const { sessions, watch, settle } = ownRoster(gateway, bootstrap);
      if (managed) {
        watch(query);
      }
      settle(() => visibility.mockRestore());
      await sessions.refreshList({ ...query, force: true });
      bootstrap.setForegroundRoute("agent:main:chat");
      gatewayHarness.publishEvent("sessions.changed", { sessionKey: row.key, reason: "patch" });
      await advance(5_000);
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      bootstrap.setForegroundPane({}, { sessionKey: "agent:main:chat", client, ready: true });
      await advance(20_000);
      expect(request).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await advance();
      expect(request).toHaveBeenCalledTimes(managed ? 3 : 2);
    },
  );

  it.each(["explicit", "replacement", "reconnect"])(
    "lets %s refreshes bypass and absorb automatic backoff",
    async (intent) => {
      let reads = 0;
      const row = session("main", 1);
      const gatewayHarness = fixture(async (method) => {
        if (method !== "sessions.list") {
          return {};
        }
        reads += 1;
        if (reads === 2) {
          await delay(1_000);
        }
        return sessionsResult([row], reads);
      });
      const { sessions } = gatewayHarness;
      await sessions.refresh({ agentId: "main", force: true });
      gatewayHarness.emit({ sessionKey: row.key, reason: "patch" });
      await advance(6_000);
      expect(reads).toBe(2);
      gatewayHarness.publishEvent("sessions.changed", { sessionKey: row.key, reason: "patch" });
      if (intent === "reconnect") {
        gatewayHarness.publish({ phase: "reconnecting" });
        gatewayHarness.publish({ phase: "connected" });
        await advance();
      } else if (intent === "replacement") {
        await sessions.refreshReplacement();
      } else {
        await sessions.refresh({ agentId: "main", force: true });
      }
      expect(reads).toBe(3);
      await advance(15_000);
      expect(reads).toBe(3);
    },
  );

  it.each([false, true])(
    "uses displayed membership for expanded sidebar renames without changing worker reads (original parent: %s)",
    async (nested) => {
      const original = "agent:main:original";
      const child = makeRow("moved", 1, {
        sidebarParentKey: "agent:main:target",
        isMain: false,
        childOwnerSessionKeys: nested ? [original] : [],
        ...(nested ? { parentSessionKey: original } : {}),
      });
      const parent = makeRow("target", 1, {
        isMain: false,
        childOwnerSessionKeys: [],
        sidebarMoves: { added: [child.key], removed: [] },
      });
      const origin = makeRow("original", 1, {
        isMain: false,
        childOwnerSessionKeys: [],
        childSessions: [child.key],
        sidebarMoves: { added: [], removed: [child.key] },
      });
      const worker = {
        spawnedBy: nested ? original : parent.key,
        includeGlobal: false,
        includeUnknown: false,
      };
      const branch = {
        ...worker,
        spawnedBy: parent.key,
        source: "sidebar" as const,
        sidebarChildren: true as const,
      };
      let removed = false;
      const reads = { branch: 0, worker: 0 };
      const { sessions, watch, emit, listRows } = fixture(async (_, params) => {
        if (!Reflect.get(params ?? {}, "spawnedBy")) {
          return sessionsResult(nested ? [parent, child, origin] : [parent, child]);
        }
        const displayed = Reflect.get(params ?? {}, "sidebarChildren");
        reads[displayed ? "branch" : "worker"]++;
        const rows = (displayed ? !removed : nested) ? [child] : [];
        return { ...sessionsResult(rows), hasMore: false, totalCount: rows.length };
      });
      for (const query of [branch, worker]) {
        watch(query);
        await sessions.refreshList(query);
      }
      emit(snapshot({ ...parent, updatedAt: 2, label: "New parent name" }));
      await advance(6000);
      expect(reads).toEqual({ branch: 1, worker: 1 });
      emit(
        snapshot(
          { ...child, updatedAt: 3, label: "New child name" },
          { ancestorSessions: [{ ...parent, updatedAt: 3 }, ...(nested ? [origin] : [])] },
        ),
      );
      await advance(6000);
      expect(reads).toEqual({ branch: 1, worker: 1 });
      expect(listRows(branch)?.[0]?.label).toBe("New child name");
      expect(listRows(worker)?.map((row) => row.key)).toEqual(nested ? [child.key] : []);
      removed = true;
      emit(snapshot({ ...child, sidebarParentKey: undefined, sidebarRoot: true, updatedAt: 4 }));
      await advance(6000);
      expect(reads.branch).toBe(2);
      expect(listRows(branch)).toEqual([]);
    },
  );
  it("keeps child windows on row events but refills when the Gateway retires an owner", async () => {
    const parent = makeRow("parent", 1, {
      isMain: false,
      childOwnerSessionKeys: [],
      childSessions: ["agent:main:child"],
    });
    const child = makeRow("child", 1, {
      isMain: false,
      parentSessionKey: parent.key,
      childOwnerSessionKeys: [parent.key],
    });
    const listed = makeRow("subagent:listed", 5, {
      parentSessionKey: parent.key,
      childOwnerSessionKeys: [parent.key],
      status: "queued",
    });
    const pending = createDeferred<SessionsListResult>();
    let workingReads = 0;
    let retired = false;
    const reads: Record<string, number> = {};
    const harness = fixture(async (method, params) => {
      expect(method).toBe("sessions.list");
      const value = Reflect.get(params ?? {}, "spawnedBy");
      const owner = typeof value === "string" ? value : undefined;
      reads[owner ?? "primary"] = (reads[owner ?? "primary"] ?? 0) + 1;
      const rows = !owner ? [parent, child] : owner === parent.key && !retired ? [child] : [];
      if (Reflect.get(params ?? {}, "subagentView")) {
        workingReads++;
        return workingReads === 2 ? pending.promise : sessionsResult(retired ? [] : [listed], 5);
      }
      return { ...sessionsResult(rows, 1), hasMore: false, totalCount: rows.length };
    });
    const { sessions, watch, listRows } = harness;
    const children = { spawnedBy: parent.key, includeGlobal: false, includeUnknown: false };
    const empty = { ...children, spawnedBy: child.key };
    [children, empty].forEach(watch);
    await sessions.refresh({ agentId: "main", force: true });
    await sessions.refreshList(children);
    await sessions.refreshList(empty);
    const emit = (updatedAt: number) =>
      harness.publishEvent("sessions.changed", {
        reason: "patch",
        sessionKey: child.key,
        session: { ...child, updatedAt, childOwnerSessionKeys: retired ? [] : [parent.key] },
        ancestorSessions: [{ ...parent, updatedAt, childSessions: retired ? [] : [child.key] }],
      });
    emit(2);
    await advance(5_000);
    expect(reads[parent.key]).toBe(1);
    expect(reads[child.key]).toBe(1);
    expect(listRows(children)?.[0]?.updatedAt).toBe(2);
    retired = true;
    emit(3);
    await advance(5_000);
    expect(reads[parent.key]).toBe(2);
    expect(reads[child.key]).toBe(1);
    expect(listRows(children)).toEqual([]);

    const working = { ...children, subagentView: "working" } as const;
    watch(working);
    await sessions.refreshList(working);
    harness.emit(snapshot(parent));
    await advance(5_000);
    expect(listRows(working)).toEqual([]);
    expect(workingReads).toBe(2);
    harness.emit(snapshot(listed, { ancestorSessions: [parent] }));
    expect(workingReads).toBe(2);
    pending.resolve(sessionsResult([], 4));
    await advance(50);
    expect(workingReads).toBe(3);
    expect(listRows(working)).toEqual([]);
    retired = false;
    for (let n = 0; n < 10; n++) {
      const worker = { ...listed, key: `agent:main:subagent:${n}`, sessionId: `worker-${n}` };
      harness.emit(snapshot(worker, { ancestorSessions: [parent] }));
      await advance(50);
    }
    expect(workingReads).toBe(3);
    await advance(5_000);
    expect(workingReads).toBe(4);
    expect(listRows(working)).toMatchObject([{ key: listed.key, status: "queued" }]);
  });
  it("refreshes whole-roster owner counts when an unseen session changes below the sampled page", async () => {
    const sampled = makeRow("sampled", 100, { label: "Latest conversation" });
    const unseen = makeRow("unseen", 10, {
      label: "Older conversation",
      hasActiveRun: false,
      status: "done",
    });
    const query = { includeOwnerSessionCounts: true, limit: 1, excludeSubagents: true };
    const { sessions, watch, listResult, emitEvent, counts, summaryRequest } =
      ownerCountsFixture(sampled);
    const observation = sessions.observeList(query, () => {});
    watch(() => observation.dispose());
    await observation.refresh();
    for (const [index, fields] of [
      { hasActiveRun: true, status: "running" as const },
      { hasActiveRun: false, status: "done" as const },
      { archived: true },
    ].entries()) {
      counts.running = index === 0 ? 1 : 0;
      counts.open = index === 2 ? 7 : 8;
      emitEvent(
        changed(snapshot({ ...unseen, ...fields, updatedAt: 11 + index }, { agentId: "main" })),
      );
      await advance(5_000);
      expect(summaryRequest).toHaveBeenCalledTimes(2 + index);
      expect(listResult(query)?.ownerSessionCounts).toEqual([{ profileId: "ada", ...counts }]);
    }
  });

  it("retains owner counts for title updates but refreshes changed run contributions", async () => {
    const row: GatewaySessionRow = {
      key: "agent:main:owned",
      sessionId: "owned-session",
      kind: "direct",
      label: "Owned session",
      updatedAt: 1,
      hasActiveRun: false,
      status: "done",
    };
    const other = { ...row, key: "agent:main:off-facet", sessionId: "off-facet" };
    const query = {
      includeOwnerSessionCounts: true,
      limit: 1,
      excludeCron: true,
      excludeSystem: true,
      excludeDock: true,
    };
    const { sessions, watch, listResult, emitEvent, counts, summaryRequest } = ownerCountsFixture(
      row,
      [row, other],
    );
    const listener = vi.fn();
    const observation = sessions.observeList(query, listener);
    watch(() => observation.dispose());
    await observation.refresh();
    expect(sessions.state.result).toBeNull();
    expect(listResult(query)?.ownerSessionCounts).toEqual([
      { profileId: "ada", open: 8, running: 0 },
    ]);
    await sessions.refresh({ agentId: "main", force: true });
    for (let index = 0; index < 5; index += 1) {
      for (const held of [row, other]) {
        emitEvent(
          changed(
            snapshot(
              { ...held, label: `Renamed ${index}`, updatedAt: index + 2 },
              { agentId: "main" },
            ),
          ),
        );
      }
      await advance(1_000);
    }
    await advance(125_000);
    expect(summaryRequest).toHaveBeenCalledOnce();
    counts.running = 1;
    emitEvent(
      changed({
        sessionKey: row.key,
        agentId: "main",
        reason: "agent.run.started",
        phase: "start",
        runId: "new-run",
        ts: 50,
        session: {
          ...row,
          updatedAt: 50,
          hasActiveRun: true,
          status: "running",
          activeRunIds: ["new-run"],
        },
      }),
    );
    expect(summaryRequest).toHaveBeenCalledOnce();
    await advance(5_000);
    expect(summaryRequest).toHaveBeenCalledTimes(2);
    expect(summaryRequest).toHaveBeenLastCalledWith(expect.objectContaining(query));
    expect(listResult(query)?.ownerSessionCounts).toEqual([
      { profileId: "ada", open: 8, running: 1 },
    ]);
    expect(sessions.state.result?.ownerSessionCounts).toBeUndefined();
    for (const [index, hasActiveSubagentRun] of [true, false].entries()) {
      counts.running = hasActiveSubagentRun ? 2 : 1;
      emitEvent(
        changed(
          snapshot(
            { ...other, updatedAt: 100 + index, hasActiveSubagentRun },
            { agentId: "main", reason: "subagent" },
          ),
        ),
      );
      await advance(5_000);
      expect(summaryRequest).toHaveBeenCalledTimes(3 + index);
      expect(listResult(query)?.ownerSessionCounts).toEqual([
        { profileId: "ada", open: 8, running: counts.running },
      ]);
    }
    for (const [index, waitingForBackgroundProcess] of [true, false].entries()) {
      counts.running = waitingForBackgroundProcess ? 2 : 1;
      emitEvent(
        changed(
          snapshot(
            {
              ...other,
              updatedAt: 200 + index,
              hasActiveSubagentRun: false,
              waitingForBackgroundProcess,
            },
            { agentId: "main" },
          ),
        ),
      );
      await advance(5_000);
      expect(listResult(query)?.ownerSessionCounts).toEqual([
        { profileId: "ada", open: 8, running: counts.running },
      ]);
    }
  });
});
