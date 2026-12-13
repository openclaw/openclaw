import { expect, it, vi } from "vitest";
import {
  PRESENCE_ACTIVE_WINDOW_MS,
  hasSessionPresenceViewers,
  presenceUserLabel,
  profilePresenceViewer,
  presenceViewerActivity,
  projectOnlinePresenceViewers,
  projectPresencePayload,
  projectPresenceViewers,
} from "./presence-users.ts";

it.each([
  [{ id: "gateway-owner" }, "Shared owner", true],
  [{ id: "gateway-owner", name: "Saved owner name" }, "Saved owner name · Shared owner", true],
  [{ id: "gateway-owner", name: "  " }, "Shared owner", true],
  [{ id: "gateway-owner", email: "shared@example.test" }, "Shared owner", true],
  [{ id: "person", name: "Example person", email: "person@example.test" }, "Example person", false],
  [{ id: "person", email: "person@example.test" }, "Person", false],
  [{ id: "person@example.test", email: "person@example.test" }, "Person", false],
  [{ id: "person" }, "Person", false],
] as const)(
  "labels presence without presenting the shared identity as a person: %j",
  (user, name, isSharedOwner) => {
    expect(presenceUserLabel(user)).toEqual({ name, isSharedOwner });
  },
);

it("groups each interleaved snapshot once and regroups a fresh wrapper", () => {
  let passes = 0;
  const snapshot = (id: string) => {
    const presence = [{ user: { id } }];
    presence[Symbol.iterator] = () => {
      passes++;
      return presence.values();
    };
    return { presence };
  };
  const a = snapshot("a");
  const b = snapshot("b");
  const first = projectPresencePayload(a);
  projectPresencePayload(b);
  expect(projectPresencePayload(a)).toBe(first);
  expect(passes).toBe(2);
  expect(projectPresencePayload({ ...a })).not.toBe(first);
  expect(passes).toBe(3);
});

it("reflects new names, watches and disconnects in fresh snapshots", () => {
  const user = { id: "person", name: "Alex" };
  const a = { presence: [{ user, watchedSessions: ["first"] }] };
  const renamed = { user: { ...user, name: "Sam" }, watchedSessions: ["second"] };
  const b = { presence: [renamed] };
  const first = projectPresencePayload(a);
  expect(first.users).toMatchObject([{ name: "Alex", watchedSessions: ["first"] }]);
  expect(projectPresencePayload(b).users).toMatchObject([
    { name: "Sam", watchedSessions: ["second"] },
  ]);
  const closed = { presence: [{ ...renamed, reason: "disconnect" }] };
  expect(projectPresencePayload(closed).users).toEqual([]);
});

it("returns an empty roster for missing, invalid or empty payloads", () => {
  for (const value of [undefined, null, "invalid", {}, { presence: false }, { presence: [] }]) {
    expect(projectPresencePayload(value).users).toEqual([]);
  }
});

it("reorders a cached roster as activity crosses the idle threshold", () => {
  const lastActivityAt = 1_000_000;
  const payload = {
    presence: [
      { user: { id: "a", name: "Alex" }, lastActivityAt: lastActivityAt - 1 },
      { user: { id: "z", name: "Zoe" }, lastActivityAt },
    ],
  };
  const ids = () => projectOnlinePresenceViewers(payload).map((user) => user.id);
  const threshold = lastActivityAt + PRESENCE_ACTIVE_WINDOW_MS;
  const clock = vi.spyOn(Date, "now");
  try {
    clock.mockReturnValue(threshold - 1);
    expect(ids()).toEqual(["z", "a"]);
    clock.mockReturnValue(threshold);
    expect(ids()).toEqual(["a", "z"]);
  } finally {
    clock.mockRestore();
  }
});

it("isolates namespaces while merging renamed tabs and excluding disconnected facts", () => {
  const id = "synthetic-shared-id";
  const profile = { id, identity: { type: "profile" as const, id }, name: "Profile person" };
  const raw = { id, name: "Unqualified sender" };
  const presence = [
    { instanceId: "profile-tab", user: profile, watchedSessions: ["profile-session"] },
    { instanceId: "raw-tab", user: raw, watchedSessions: ["raw-session"] },
    {
      instanceId: "profile-tab-2",
      user: { ...profile, name: "Renamed profile", isGuest: true },
      watchedSessions: ["profile-extra"],
    },
    {
      instanceId: "raw-tab-2",
      user: { ...raw, name: "Updated raw" },
      watchedSessions: ["raw-extra"],
    },
    { instanceId: "closed", user: raw, reason: "disconnect", watchedSessions: ["closed-session"] },
  ];
  const forward = projectPresencePayload({ presence });
  const entries = [expect.any(Object), expect.any(Object)];
  expect(forward.users).toEqual([
    expect.objectContaining({
      ...profile,
      isGuest: true,
      watchedSessions: ["profile-extra", "profile-session"],
      entries,
    }),
    expect.objectContaining({ ...raw, watchedSessions: ["raw-extra", "raw-session"], entries }),
  ]);
  expect(forward.users[1]?.identity).toBeUndefined();
  expect(projectPresencePayload({ presence: presence.toReversed() })).toEqual(forward);
});

it.each([true, false])(
  "excludes self only from session viewers, not the online roster (profile: %s)",
  (qualified) => {
    const id = "synthetic-shared-id";
    const profile = { id, identity: { type: "profile" as const, id }, name: "Same label" };
    const raw = { id, identity: undefined, name: "Same label" };
    const payload = {
      presence: [
        { instanceId: "profile-tab", user: profile, watchedSessions: ["profile-session"] },
        { instanceId: "raw-tab", user: raw, watchedSessions: ["raw-session"] },
      ],
    };
    const self = qualified ? profile : raw;
    const other = qualified ? raw : profile;
    const instance = qualified ? "profile-tab" : "raw-tab";
    const otherSession = qualified ? "raw-session" : "profile-session";
    const selfSession = qualified ? "profile-session" : "raw-session";
    // An unchanged payload must still exclude the current self qualification.
    projectPresenceViewers(payload, other);
    for (const [explicitSelf, fallbackInstance] of [
      [self, undefined],
      [undefined, instance],
      [self, qualified ? "raw-tab" : "profile-tab"],
    ] as const) {
      const viewers = projectPresenceViewers(payload, explicitSelf, fallbackInstance);
      expect(viewers.map((user) => user.identity)).toEqual([other.identity]);
      const hasViewers = (key: string) =>
        hasSessionPresenceViewers(payload, explicitSelf, fallbackInstance, key);
      expect([hasViewers(otherSession), hasViewers(selfSession)]).toEqual([true, false]);
    }
    expect(projectOnlinePresenceViewers(payload).map((user) => user.identity)).toEqual([
      profile.identity,
      undefined,
    ]);
    expect(projectPresenceViewers(payload, null, instance).map((user) => user.identity)).toEqual([
      profile.identity,
      undefined,
    ]);
  },
);

it.each([
  { type: "profile" as const, id: "same" },
  { type: "agent" as const, id: "same" },
  { type: "legacy" as const, actorType: "human", source: "channel", id: "same" },
  undefined,
])("deduplicates only a rendered profile owner: %j", (identity) => {
  const payload = {
    presence: [
      {
        user: { id: "same", identity: { type: "profile" as const, id: "same" } },
        watchedSessions: ["session"],
      },
      { user: { id: "same" }, watchedSessions: ["session"] },
    ],
  };
  const viewers = projectPresenceViewers(
    payload,
    undefined,
    undefined,
    "session",
    identity ? [identity] : [],
  );
  expect(viewers.map((user) => user.identity)).toEqual(
    identity?.type === "profile" ? [undefined] : [payload.presence[0]!.user.identity, undefined],
  );
});

it("ages person interaction independently of connection beacons and native input recency", () => {
  const now = 1_000_000;
  type Entry = NonNullable<Parameters<typeof presenceViewerActivity>[0]["entries"]>[number];
  const activity = (...entries: Entry[]) =>
    presenceViewerActivity({ id: "person", watchedSessions: [], entries }, now);
  const at = (age: number) => ({ ts: now, lastActivityAt: now - age });
  expect(activity({ ts: now, lastInputSeconds: 0 })).toBe("unknown");
  expect(activity(at(120_000))).toBe("idle");
  expect(activity(at(119_999))).toBe("active");
  expect(activity(at(600_000), at(5_000), { ts: now })).toBe("active");
  expect(activity(at(600_000), { ...at(0), reason: "disconnect" })).toBe("idle");
});

it.each([
  { id: "person", login: "octocat", name: "octocat" },
  { id: "person", login: null, name: "Person person" },
  { id: "gateway-owner", login: null, name: undefined },
])("uses one person identity for offline People ($id, $login)", ({ id, login, name }) => {
  const person = profilePresenceViewer({
    id,
    displayName: null,
    avatarMime: null,
    hasAvatar: false,
    githubIdentity: login
      ? {
          login,
          profileUrl: "https://github.com/octocat",
          avatarUrl: "https://avatars.githubusercontent.com/u/42?v=4",
        }
      : null,
    emails: [],
    mergedInto: null,
    createdAt: 1,
    updatedAt: 1,
  });
  expect(person).toMatchObject({ name, avatarUrl: "/api/users/" + id + "/avatar?v=1" });
});
