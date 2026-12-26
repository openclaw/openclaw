// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { sessionActivityTimestamp } from "../../../../src/shared/session-activity-timestamp.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { activityPersonFromPath } from "../../app-route-paths.ts";
import { createSessionRowProvenance } from "../../lib/sessions/session-row-provenance.ts";
import { useSessionActivityControllerFixture } from "./session-activity-controller.test-support.ts";
import {
  parseSessionActivityFilters,
  canonicalSessionActivityLocation,
  projectSessionActivity,
  reconcileSessionActivityRead,
  sessionActivityLocation,
  sessionActivityCreator,
  withActiveSessions,
} from "./session-activity.ts";

const { active, listing, setup } = useSessionActivityControllerFixture();

it("discards retained activity after access is revoked and preserves the explicit denial", async () => {
  const { client, request, controller } = setup();
  const query = { personId: "person", time: "7d" as const, query: "" };
  await controller.load(client, query);
  expect(controller.result?.sessions).toHaveLength(1);
  const message =
    "Other people's activity is private. You can still open sessions shared with you.";
  request.mockRejectedValueOnce(new GatewayRequestError({ code: "FORBIDDEN", message }));
  await controller.load(client, query, "refresh");
  expect(controller.result).toBeUndefined();
  expect(controller.error).toBe(message);
});

it("keeps history without reading its keys when Running is empty", () => {
  let reads = 0;
  const history = listing([
    {
      ...active,
      get key() {
        reads += 1;
        return active.key;
      },
    },
  ]);
  expect(withActiveSessions(history, listing([]))).toBe(history);
  expect(reads).toBe(0);
});

it("records the first Activity page without comparing rows", () => {
  const provenance = createSessionRowProvenance();
  const identity = vi.spyOn(provenance, "identity");
  let clockReads = 0;
  const row = {
    ...active,
    get lastActivityAt() {
      clockReads += 1;
      return 100;
    },
  };
  const read = reconcileSessionActivityRead(listing([row]), undefined, provenance, 1);
  expect(read.sessions[0]).toBe(row);
  expect(provenance.rowRevision(row)).toBe(1);
  expect([identity.mock.calls.length, clockReads]).toEqual([0, 0]);
});

it("builds each Activity identity once when matching fresh and retained rows", () => {
  const provenance = createSessionRowProvenance();
  const held = { ...active, derivedTitle: "Retained" };
  const carried = { ...active, key: "agent:work:other" };
  const previous = reconcileSessionActivityRead(listing([held, carried]), undefined, provenance, 1);
  const fresh = { ...active, updatedAt: 200 };
  const stringify = vi.spyOn(JSON, "stringify");
  const read = reconcileSessionActivityRead(listing([fresh, carried]), previous, provenance, 2);
  const identities = stringify.mock.calls.filter(
    ([value]) => Array.isArray(value) && value[2] === active.sessionId,
  );
  stringify.mockRestore();

  expect(read.sessions[0]).toEqual({ ...fresh, derivedTitle: "Retained" });
  expect(read.sessions[1]).toBe(carried);
  expect(provenance.rowRevision(read.sessions[0]!)).toBe(2);
  expect(identities).toHaveLength(3);
});

it("does not merge rows across a second normalization of an overlong owner", () => {
  const provenance = createSessionRowProvenance();
  const row = { ...active, key: "main", agentId: `_${"a".repeat(62)}-extra` };
  const held = { ...row, derivedTitle: "Private" };
  const previous = reconcileSessionActivityRead(listing([held]), undefined, provenance, 1);
  const read = reconcileSessionActivityRead(listing([row]), previous, provenance, 2);
  expect(read.sessions[0]).toBe(row);
});

it("keeps a newer alias when a delayed read also carries the retained row", () => {
  const provenance = createSessionRowProvenance();
  const held = { ...active, agentId: "main", key: "agent:main:main", label: "Newer" };
  const previous = reconcileSessionActivityRead(listing([held]), undefined, provenance, 2);
  const alias = { ...held, key: "main", label: "Older" };
  const read = reconcileSessionActivityRead(listing([alias, held]), previous, provenance, 1);
  expect(read.sessions[0]).toBe(held);
});

it("keeps the last retained title when Activity aliases share a session", () => {
  const row = { ...active, agentId: "main", key: "main" };
  const canonical = { ...row, key: "agent:main:main", derivedTitle: "Latest" };
  const previous = listing([{ ...row, derivedTitle: "Earlier" }, canonical]);
  const provenance = createSessionRowProvenance();
  const read = reconcileSessionActivityRead(listing([row]), previous, provenance, 2);
  expect(read.sessions).toEqual([canonical]);
});

it("orders refreshed membership by the activity timestamps actually displayed", () => {
  const provenance = createSessionRowProvenance();
  const older = {
    ...active,
    key: "agent:work:a",
    sessionId: "a",
    lastActivityAt: 10,
    snapshotAt: 10,
  };
  const current = { ...older, lastActivityAt: 30, snapshotAt: 30 };
  const other = {
    ...active,
    key: "agent:work:b",
    sessionId: "b",
    lastActivityAt: 20,
    snapshotAt: 20,
  };
  provenance.observeReadRow(current, 1);
  const read = reconcileSessionActivityRead(
    listing([other, older]),
    listing([current, other]),
    provenance,
    2,
  );
  expect(read.sessions.map((row) => [row.key, row.lastActivityAt])).toEqual([
    [current.key, 30],
    [other.key, 20],
  ]);
});

const people: NonNullable<SessionsListResult["people"]> = [
  { identity: { type: "profile", id: "alice" }, label: "Alice", sessionCount: 12 },
  { identity: { type: "profile", id: "bob" }, label: "Bob", sessionCount: 3 },
];
function result(sessions: GatewaySessionRow[]): SessionsListResult {
  return {
    ts: 1,
    path: "",
    count: sessions.length,
    totalCount: 12,
    peopleSessionCount: 15,
    people,
    defaults: { model: null, modelProvider: null, contextTokens: null },
    sessions,
  };
}

describe("session activity projection", () => {
  it("does not substitute the assigned owner for a non-human or unidentified creator", () => {
    const owner = { actor: { type: "human" as const, id: "owner", label: "Alex" } };
    const row = { key: "agent:main:work", kind: "direct" as const, owner };
    expect(
      sessionActivityCreator({ ...row, createdActor: { type: "agent", id: "main" } }),
    ).toBeNull();
    expect(sessionActivityCreator({ ...row, createdActor: { type: "human", id: " " } })).toBeNull();
    expect(sessionActivityCreator(row)).toEqual(owner.actor);
  });

  it("refreshes decorative names while retaining exact references, longer prefixes, filters and anchors", () => {
    const personId = "12345678-abcd-4123-8123-123456789abc";
    const legacy = {
      pathname: "/ui/activity",
      search: `?person=${personId}&time=30d&q=release`,
      hash: "#sessions",
    };
    expect(canonicalSessionActivityLocation(legacy, personId, "Ada Lovelace", "/ui")).toEqual({
      pathname: "/ui/activity/ada-lovelace-12345678abcd41238123123456789abc",
      search: "?time=30d&q=release",
      hash: "#sessions",
    });
    for (const reference of [
      "12345678",
      "12345678abcd4123",
      personId,
      personId.replaceAll("-", ""),
    ]) {
      const location = { ...legacy, pathname: `/ui/activity/${reference}`, search: "?q=none" };
      expect(canonicalSessionActivityLocation(location, personId, "Ada", "/ui")?.pathname).toBe(
        `/ui/activity/ada-${reference.replaceAll("-", "")}`,
      );
    }
    const empty = { pathname: "/ui/activity/ada-12345678abcd", search: "?q=none", hash: "" };
    expect(canonicalSessionActivityLocation(empty, "12345678abcd", undefined, "/ui")).toBeNull();
    expect(
      canonicalSessionActivityLocation(legacy, "abcdef12-1234-4123-8123-123456789abc", "Ada", "/ui")
        ?.pathname,
    ).toBe("/ui/activity/ada-abcdef12123441238123123456789abc");
  });

  it("keeps an unknown Everyone count distinct from accepted zero and page fallbacks", () => {
    expect(projectSessionActivity(undefined).timeCount).toBeUndefined();
    expect(projectSessionActivity({ ...result([]), peopleSessionCount: 0 }).timeCount).toBe(0);
    expect(projectSessionActivity({ ...result([]), peopleSessionCount: undefined }).timeCount).toBe(
      0,
    );
    expect(
      projectSessionActivity({ ...result([active]), peopleSessionCount: undefined }).timeCount,
    ).toBe(1);
    expect(projectSessionActivity(result([])).timeCount).toBe(15);
  });

  it("groups the server page without treating its preview or session clock as personal history", () => {
    const now = new Date(2026, 7, 17, 12).getTime();
    const rows: GatewaySessionRow[] = [
      {
        key: "agent:main:first",
        kind: "direct",
        updatedAt: now + 60_000,
        lastActivityAt: now - 26 * 60 * 60_000,
        lastInteractionAt: now,
        participants: [{ identity: { type: "agent", id: "bob" } }],
      },
      {
        key: "agent:main:second",
        kind: "direct",
        updatedAt: now - 26 * 60 * 60_000,
        lastActivityAt: now - 60_000,
      },
      {
        key: "agent:main:older",
        kind: "direct",
        updatedAt: now,
        lastActivityAt: now - 26 * 60 * 60_000,
      },
    ];
    Object.freeze(rows);
    const activity = projectSessionActivity(result(rows));
    expect(activity.people.map(({ id, count }) => ({ id, count }))).toEqual([
      { id: "alice", count: 12 },
      { id: "bob", count: 3 },
    ]);
    expect(activity.people.every((person) => !("lastActiveAt" in person))).toBe(true);
    expect(activity.matchedCount).toBe(12);
    expect(activity.timeCount).toBe(15);
    expect(activity.sessions).toBe(rows);
    expect(activity.sessions.map(sessionActivityTimestamp)).toEqual([
      now,
      now - 60_000,
      now - 26 * 60 * 60_000,
    ]);
  });

  it.each([
    { lastActivityAt: 0, lastInteractionAt: Number.NaN, updatedAt: 120, createdAt: 100 },
    { lastActivityAt: Number.POSITIVE_INFINITY, updatedAt: null, createdAt: 120 },
  ])("uses known clocks for Activity ages when a stored timestamp is invalid: %j", (clocks) => {
    expect(sessionActivityTimestamp(clocks)).toBe(120);
  });

  it("does not infer people from unqualified owner or participant IDs", () => {
    const page = result([
      {
        key: "agent:main:channel",
        kind: "direct",
        createdActor: { type: "human", id: "alice" },
        participants: [
          { identity: { type: "legacy", actorType: "human", source: "channel", id: "bob" } },
        ],
      },
    ]);
    page.people = [];
    expect(projectSessionActivity(page).people).toEqual([]);
    expect(projectSessionActivity(undefined).sessions).toEqual([]);
  });

  it("round-trips person paths and query filters under a mounted base path", () => {
    const filters = { personId: "profile/a", query: "release notes", time: "90d" as const };
    const { pathname, search } = sessionActivityLocation(filters, "/ui");
    expect(pathname).toBe("/ui/activity/profile%2Fa");
    expect(search).toBe("?time=90d&q=release+notes");
    // A profile shows the last 30 days unless another period is chosen.
    expect(sessionActivityLocation({ ...filters, time: "30d" }, "/ui").search).toBe(
      "?q=release+notes",
    );
    expect(parseSessionActivityFilters("?time=24h", "profile/a").time).toBe("30d");
    expect(parseSessionActivityFilters("?time=24h").time).toBe("7d");
    expect(parseSessionActivityFilters(search, activityPersonFromPath(pathname, "/ui"))).toEqual(
      filters,
    );
    expect(sessionActivityLocation({ ...filters, personId: null }, "/ui").pathname).toBe(
      "/ui/activity",
    );
  });
});

it.each(["ancestor-omitted", "ancestor-cleared"])(
  "retains Activity recap receipts and ordering until a backwards activity clock requires admission (%s)",
  async (summary) => {
    vi.useFakeTimers();
    const { client, request, controller } = setup();
    const first = {
      ...active,
      lastActivityAt: 200,
      parentSessionKey: "agent:work:second",
    };
    const second = {
      ...active,
      key: "agent:work:second",
      sessionId: "second-session",
      lastActivityAt: 100,
      childSessions: [first.key],
      activitySummary: { state: "current" as const, text: "The cached recap." },
    };
    request.mockResolvedValue(listing([first, second]));
    await controller.load(client, { personId: null, time: "7d", query: "" });
    const { activitySummary, ...snapshot } = second;
    const event = (lastActivityAt: number, updatedAt: number) => {
      const changed = {
        ...snapshot,
        lastActivityAt,
        updatedAt,
        ...(summary === "ancestor-cleared" ? { activitySummary: null } : {}),
      };
      return {
        agentId: active.agentId,
        reason: "patch",
        session: {
          ...first,
          updatedAt,
          activitySummary: { state: "current", text: "The child's new recap." },
        },
        ancestorSessions: [changed],
      };
    };
    controller.invalidate(event(300, 300));
    expect(controller.result?.sessions.map((row) => row.key)).toEqual([second.key, first.key]);
    expect(controller.result?.sessions[0]?.activitySummary).toEqual(
      summary === "ancestor-cleared" ? undefined : activitySummary,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledTimes(1);
    controller.invalidate(event(50, 400));
    expect(controller.result?.sessions[0]?.lastActivityAt).toBe(300);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it("applies excluded child events to held History ancestors without refetching", async () => {
  vi.useFakeTimers();
  const { client, request, controller } = setup();
  const parent = {
    ...active,
    key: "agent:work:parent",
    sessionId: "parent-session",
    label: "Old parent",
    childSessions: ["agent:work:subagent:child"],
    snapshotAt: 100,
  };
  const child = {
    ...active,
    key: "agent:work:subagent:child",
    parentSessionKey: parent.key,
    snapshotAt: 100,
  };
  const initial = listing([parent]);
  request.mockResolvedValue(initial);
  const query = { personId: null, time: "7d" as const, query: "" };
  await controller.load(client, query);
  controller.invalidate({
    agentId: active.agentId,
    session: { ...child, updatedAt: 300, snapshotAt: 300 },
    ancestorSessions: [
      {
        ...parent,
        label: "Updated parent",
        updatedAt: 300,
        snapshotAt: 300,
        ancestorRevision: "parent-revision",
      },
    ],
  });
  expect(controller.result?.sessions.map((row) => [row.key, row.label])).toEqual([
    [parent.key, "Updated parent"],
  ]);
  const reference = (snapshotAt: number) => ({
    agentId: active.agentId,
    session: { ...child, updatedAt: snapshotAt, snapshotAt },
    ancestorSessions: [],
    ancestorSessionRefs: [
      {
        key: parent.key,
        sessionId: parent.sessionId,
        revision: "parent-revision",
        snapshotAt,
      },
    ],
  });
  controller.invalidate(reference(400));
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.result?.sessions.find((row) => row.key === parent.key)?.label).toBe(
    "Updated parent",
  );
  controller.invalidate(reference(500));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(controller.result?.sessions.find((row) => row.key === parent.key)?.label).toBe(
    "Updated parent",
  );
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(["excluded-chain", "unheld", "missing", "incomplete", "uncertified-reference"])(
  "requires History authority only for relevant incomplete child coverage (%s)",
  async (coverage) => {
    vi.useFakeTimers();
    const { client, request, controller } = setup();
    const childKey = "agent:work:subagent:child";
    const excluded = coverage === "excluded-chain";
    const parent = {
      ...active,
      key: coverage === "excluded-chain" ? "agent:work:subagent:parent" : "agent:work:parent",
      sessionId: "parent-session",
      childSessions: [childKey],
      snapshotAt: 100,
    };
    const rows = excluded || coverage === "unheld" ? [] : [parent];
    request.mockResolvedValue(listing(rows));
    await controller.load(client, { personId: null, time: "7d", query: "" });
    controller.invalidate({
      agentId: active.agentId,
      session: {
        ...active,
        key: childKey,
        sessionId: "child-session",
        updatedAt: 200,
        snapshotAt: 200,
        spawnedBy: parent.key,
      },
      ...(coverage === "incomplete"
        ? {}
        : {
            ancestorSessions:
              coverage === "unheld" || coverage === "excluded-chain"
                ? [{ ...parent, updatedAt: 200, snapshotAt: 200 }]
                : [],
            ...(coverage === "uncertified-reference"
              ? {
                  ancestorSessionRefs: [
                    {
                      key: parent.key,
                      sessionId: parent.sessionId,
                      revision: "unseen-parent-revision",
                      snapshotAt: 200,
                    },
                  ],
                }
              : {}),
          }),
    });
    expect(controller.result?.sessions).toEqual(rows);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledTimes(excluded ? 1 : 2);
  },
);
