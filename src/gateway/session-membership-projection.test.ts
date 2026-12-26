import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import type {
  SessionMembershipFact,
  SessionMembershipFacts,
} from "../config/sessions/session-membership-facts.types.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createDeferredCore } from "../shared/deferred.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createSessionMembershipProjection } from "./session-membership-projection.js";

const { readFacts, preparedReplacements } = vi.hoisted(() => ({
  readFacts: vi.fn(),
  preparedReplacements: new WeakMap<object, object>(),
}));
vi.mock(
  "../config/sessions/session-accessor.sqlite-entry-cache-publication.js",
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import("../config/sessions/session-accessor.sqlite-entry-cache-publication.js")
      >();
    return {
      ...original,
      readPreparedSessionEntryChange: (change: object, sessionKey: string) =>
        preparedReplacements.get(change) ??
        original.readPreparedSessionEntryChange(change, sessionKey),
    };
  },
);
vi.mock("../config/sessions/session-transcript-worker-runtime.js", () => ({
  withSessionHistoryWorkerDatabases: async (
    targets: readonly { path: string }[],
    consume: (owners: { readMembershipFacts: typeof readFacts }[]) => Promise<unknown>,
  ) => consume(targets.map(() => ({ readMembershipFacts: readFacts }))),
}));

afterEach(() => {
  readFacts.mockReset();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});
const directories = useAutoCleanupTempDirTracker(afterEach);

const target = {
  agentId: "main",
  storePath: "/sessions/store.json",
  filename: "/sessions/agent.sqlite",
  identity: "1:2",
};
const sessionKey = "agent:main:shared";
const snapshot = (
  identity: string,
  members: string[],
  category = "work",
): SessionMembershipFacts => ({
  kind: "session-membership-facts",
  identity,
  facts: [
    [
      sessionKey,
      category,
      members,
      { participants: [{ identity: { type: "profile", id: "alice" } }], participantCount: 1 },
      "shared-session",
    ],
  ],
});

const noParticipants = { participants: [], participantCount: 0 };

type Projection = ReturnType<typeof createSessionMembershipProjection>;

function membershipProjection(targets: Parameters<Projection["updateTargets"]>[0]) {
  const projection = createSessionMembershipProjection();
  projection.updateTargets(targets);
  return Object.assign(projection, { [Symbol.dispose]: () => projection.dispose() });
}

function memberChange(identityId: string, present: boolean, storePath = target.filename) {
  return {
    storePath,
    sessionKey,
    facts: { kind: "member" as const, sessionId: "shared-session", identityId, present },
  };
}

it.each([false, true])(
  "publishes after a delayed reader on Linux without statx only for the admitted file (replaced=%s)",
  async (replaced) => {
    vi.resetModules();
    {
      using _ = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      await import("../infra/sqlite-worker-identity.js");
    }
    const { registerOpenClawAgentDatabaseIdentity, readOpenClawAgentDatabaseIdentity } =
      await import("../state/openclaw-agent-db-identity.js");
    const { readSessionMembershipFactsInDatabase } =
      await import("../config/sessions/session-membership-facts.js");
    const directory = directories.make("membership-no-statx-");
    const filename = path.join(directory, "agent.sqlite");
    using admitted = new DatabaseSync(filename);
    admitted.exec("CREATE TABLE payload(value TEXT)");
    const stat = fs.statSync;
    let metadataRevision = 0n;
    vi.spyOn(fs, "statSync").mockImplementation((...args) => {
      const file = stat(...args);
      if (file && "ctimeNs" in file && String(args[0]) === filename) {
        file.ctimeNs += metadataRevision;
        file.birthtimeNs = file.ctimeNs;
      }
      return file;
    });
    syncBuiltinESMExports();
    registerOpenClawAgentDatabaseIdentity(admitted);
    const original = readOpenClawAgentDatabaseIdentity({ db: admitted });
    const before = fs.statSync(filename, { bigint: true });
    const pendingRead = createDeferredCore();
    readFacts.mockImplementationOnce(async () => {
      await pendingRead.promise;
      using reader = new DatabaseSync(filename, { readOnly: true });
      registerOpenClawAgentDatabaseIdentity(reader);
      return readSessionMembershipFactsInDatabase({ agentId: "main", db: reader }, []);
    });
    const projection = createSessionMembershipProjection({
      env: { OPENCLAW_STATE_DIR: directory },
    });
    projection.updateTargets([{ ...target, ...original, storePath: filename, filename }]);
    const prepared = projection.prepare();
    try {
      admitted.exec("INSERT INTO payload VALUES ('retained')");
      admitted.close();
      const link = path.join(directory, "retained.sqlite");
      fs.linkSync(filename, link);
      if (replaced) {
        fs.unlinkSync(filename);
        using replacement = new DatabaseSync(filename);
        replacement.exec("CREATE TABLE payload(value TEXT)");
      }
      fs.unlinkSync(link);
      metadataRevision = 1_000_000_000n;
      const after = fs.statSync(filename, { bigint: true });
      expect(after.birthtimeNs).not.toBe(before.birthtimeNs);
      expect(after.dev).toBe(before.dev);
      expect(after.ino === before.ino).toBe(!replaced);
      pendingRead.resolve();
      if (replaced) {
        await expect(prepared).rejects.toThrow(
          "Session membership store changed before publication",
        );
      } else {
        await prepared;
        expect(projection.ready(filename, sessionKey)).toBe(true);
        expect(projection.membership(filename, sessionKey)).toEqual([]);
      }
    } finally {
      pendingRead.resolve();
      projection.dispose();
      await Promise.allSettled([prepared]);
      vi.resetModules();
    }
  },
);

it.each([1, 64])("checks membership readiness without enumerating %i stores", async (count) => {
  const targets = Array.from({ length: count }, (_, index) => ({
    agentId: `profile-${index}`,
    identity: `1:${100 + index}`,
    storePath: `/sessions/${index}/store.json`,
  }));
  const last = targets.at(-1)!;
  readFacts.mockResolvedValue({ kind: "session-membership-facts", facts: [] });
  using projection = membershipProjection(targets);
  const read = () => {
    const values = vi.spyOn(Map.prototype, "values");
    try {
      return { pending: projection.needsPreparation, enumerations: values.mock.calls.length };
    } finally {
      values.mockRestore();
    }
  };
  const check = (pending: boolean) => expect(read()).toEqual({ pending, enumerations: 0 });
  check(true);
  await projection.prepare();
  expect(readFacts).toHaveBeenCalledTimes(count);
  check(false);
  projection.invalidate({ storePath: last.storePath, sessionKey, factsInvalidated: true });
  check(true);
  expect(projection.needsPreparationIn([last.storePath])).toBe(true);
  projection.invalidate({ storePath: last.storePath, sessionKey, facts: { kind: "removed" } });
  check(false);
  projection.invalidate({ all: true, scope: { storePath: last.storePath } });
  check(true);
  projection.updateTargets(targets.slice(0, -1));
  check(false);
  projection.updateTargets(targets);
  check(true);
  await projection.prepare();
  expect(readFacts).toHaveBeenCalledTimes(count + 1);
  check(false);
});

it("keeps pending work balanced across aliases, full rereads and detached stores", async () => {
  const alias = { ...target, storePath: "/alias/sessions.json" };
  const sibling = { agentId: "other", identity: "1:3", storePath: "/other/store.json" };
  readFacts.mockResolvedValue({ kind: "session-membership-facts", facts: [] });
  using projection = membershipProjection([target, alias, sibling]);
  await projection.prepare();
  expect(readFacts).toHaveBeenCalledTimes(2);
  expect(projection.needsPreparation).toBe(false);

  for (const key of [sessionKey, "agent:main:sibling"]) {
    projection.invalidate({ sessionKey: key, storePath: alias.storePath, factsInvalidated: true });
  }
  projection.invalidate({ sessionKey, storePath: target.filename, facts: { kind: "removed" } });
  expect(projection.needsPreparation).toBe(true);
  const reread = { all: true, scope: { storePath: target.filename } } as const;
  projection.invalidate(reread);
  const preparing = projection.prepare();
  projection.invalidate(reread);
  await preparing;
  expect(projection.needsPreparation).toBe(true);
  expect(projection.needsPreparationIn([alias.storePath])).toBe(true);

  projection.invalidate({ sessionKey, storePath: sibling.storePath, factsInvalidated: true });
  projection.updateTargets([sibling]);
  expect(projection.needsPreparation).toBe(true);
  projection.invalidate({ sessionKey, storePath: sibling.storePath, facts: { kind: "removed" } });
  expect(projection.needsPreparation).toBe(false);
  projection.updateTargets([alias, target, sibling]);
  await projection.prepare();
  expect(readFacts).toHaveBeenCalledTimes(4);
  expect(projection.needsPreparation).toBe(false);
});

it.each(["member revocation", "owner reassignment"] as const)(
  "coalesces viewer preparation without replaying stale membership after %s",
  async (change) => {
    const deferred = createDeferredCore<SessionMembershipFacts>();
    readFacts.mockReturnValueOnce(deferred.promise);
    using projection = membershipProjection([target]);
    const viewers = Array.from({ length: 50 }, () => projection.prepare());
    projection.invalidate({
      storePath: change === "member revocation" ? target.storePath : target.filename,
      sessionKey,
      facts:
        change === "member revocation"
          ? { kind: "member", sessionId: "shared-session", identityId: "alice", present: false }
          : {
              kind: "owner",
              sessionId: "shared-session",
              lifecycleRevision: null,
              owner: { actor: { type: "human", id: "bob" } },
            },
    });
    if (change === "member revocation") {
      expect(projection.membership(target.storePath, sessionKey)).toEqual([]);
    }
    deferred.resolve(snapshot(target.identity, ["alice"]));
    await Promise.all(viewers);
    expect(projection.membership(target.storePath, sessionKey)).toEqual(
      change === "member revocation" ? [] : ["alice"],
    );
    expect(readFacts).toHaveBeenCalledOnce();
    if (change === "member revocation") {
      expect(projection.ready(target.filename, sessionKey)).toBe(true);
    }
    expect(projection.needsPreparation).toBe(false);
  },
);

it.each(["replace", "remove", "dispose"] as const)(
  "rejects an in-flight snapshot after store %s",
  async (operation) => {
    const deferred = createDeferredCore<SessionMembershipFacts>();
    readFacts
      .mockReturnValueOnce(deferred.promise)
      .mockResolvedValueOnce(snapshot("3:4", ["bob"], "new"));
    using projection = membershipProjection([target]);
    const prepared = projection.prepare();
    if (operation === "replace") {
      projection.updateTargets([{ ...target, identity: "3:4" }]);
    } else if (operation === "remove") {
      projection.updateTargets([]);
    } else {
      projection.dispose();
    }
    deferred.resolve(snapshot(target.identity, ["alice"]));
    await prepared;
    await projection.prepare();
    expect(projection.membership(target.storePath, sessionKey)).toEqual(
      operation === "replace" ? ["bob"] : undefined,
    );
    expect([...projection.groupTargets().keys()]).toEqual(operation === "replace" ? ["new"] : []);
  },
);

it("retires membership when a new file reuses a previous database inode", async () => {
  readFacts
    .mockResolvedValueOnce({ ...snapshot(target.identity, ["alice"]), birthtime: "old" })
    .mockResolvedValueOnce({ ...snapshot(target.identity, ["bob"], "new"), birthtime: "new" });
  using projection = membershipProjection([{ ...target, birthtime: "old" }]);
  await projection.prepare();
  projection.updateTargets([{ ...target, birthtime: "new" }]);
  expect(projection.membership(target.storePath, sessionKey)).toEqual([]);
  expect(projection.ready(target.storePath, sessionKey)).toBe(false);
  await projection.prepare();
  expect(projection.membership(target.storePath, sessionKey)).toEqual(["bob"]);
  expect([...projection.groupTargets().keys()]).toEqual(["new"]);
});

it("shares physical membership across logical aliases and publishes each group member once", async () => {
  const alias = { ...target, storePath: "/alias/sessions.json" };
  readFacts.mockResolvedValue(snapshot(target.identity, ["alice"]));
  using projection = membershipProjection([target, alias]);
  await projection.prepare();
  expect(readFacts).toHaveBeenCalledTimes(1);
  expect(projection.groupTargets().get("work")).toEqual([{ sessionKey, agentId: "main" }]);
  projection.invalidate(memberChange("alice", false));
  for (const storePath of [target.storePath, alias.storePath, target.filename]) {
    expect(projection.membership(storePath, sessionKey)).toEqual([]);
  }
  projection.invalidate(memberChange("bob", true, alias.storePath));
  expect(projection.membership(target.storePath, sessionKey)).toEqual(["bob"]);
  projection.updateTargets([alias]);
  await projection.prepare();
  expect(readFacts).toHaveBeenCalledTimes(1);
  expect(projection.membership(target.storePath, sessionKey)).toBeUndefined();
  expect(projection.membership(alias.storePath, sessionKey)).toEqual(["bob"]);
});

it("accepts committed alias membership only for the admitted physical store", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { readOpenClawAgentDatabaseIdentity } =
      await import("../state/openclaw-agent-db-identity.js");
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const other = openOpenClawAgentDatabase({
      agentId: "main",
      path: state.statePath("other.sqlite"),
      env: state.env,
    });
    const identity = readOpenClawAgentDatabaseIdentity(database);
    const otherIdentity = readOpenClawAgentDatabaseIdentity(other);
    const aliasDirectory = state.path("membership-alias");
    fs.symlinkSync(
      path.dirname(database.path),
      aliasDirectory,
      process.platform === "win32" ? "junction" : "dir",
    );
    const alias = path.join(aliasDirectory, path.basename(database.path));
    const scope = { agentId: "main", sessionKey, storePath: alias };
    const entry = { sessionId: "shared-session", category: "work", updatedAt: 1 };
    replaceSessionEntrySync(scope, entry);
    readFacts
      .mockResolvedValueOnce({ ...snapshot(identity.identity, []), birthtime: identity.birthtime })
      .mockResolvedValueOnce({
        ...snapshot(otherIdentity.identity, []),
        birthtime: otherIdentity.birthtime,
      });
    using projection = membershipProjection([
      { agentId: "main", storePath: database.path, ...identity },
    ]);
    using otherProjection = membershipProjection([
      { agentId: "main", storePath: database.path, ...otherIdentity },
    ]);
    await projection.prepare();
    await otherProjection.prepare();
    const stop = sessionChanges.subscribeFacts((change) => {
      projection.invalidate(change);
      otherProjection.invalidate(change);
    });
    try {
      replaceSessionEntrySync(scope, { ...entry, category: "personal", updatedAt: 2 });
      expect([...projection.groupTargets().keys()]).toEqual(["personal"]);
      expect([...otherProjection.groupTargets().keys()]).toEqual(["work"]);
      expect(projection.needsPreparation).toBe(false);
      expect(otherProjection.needsPreparation).toBe(false);
      expect(readFacts).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });
});

it.each(["key", "store"] as const)(
  "withholds uncertain %s membership until a fresh worker read succeeds",
  async (scope) => {
    const alias = { ...target, storePath: "/alias/sessions.json" };
    const initial = snapshot(target.identity, ["alice"]);
    const siblingKey = "agent:main:sibling";
    initial.facts.push([siblingKey, "other", ["carol"], {}, "sibling-session"]);
    readFacts.mockResolvedValueOnce(initial);
    using projection = membershipProjection([target, alias]);
    await projection.prepare();
    const stale = createDeferredCore<SessionMembershipFacts>();
    readFacts
      .mockReturnValueOnce(stale.promise)
      .mockRejectedValueOnce(new Error("reader unavailable"));
    projection.invalidate({ storePath: target.filename, sessionKey, factsInvalidated: true });
    const preparing = projection.prepare();
    projection.invalidate(
      scope === "key"
        ? { storePath: target.filename, sessionKey, factsInvalidated: true }
        : { all: true, scope: { storePath: target.filename }, factsInvalidated: true },
    );
    stale.resolve(initial);
    await preparing;
    await expect(projection.prepare()).rejects.toThrow("reader unavailable");
    for (const storePath of [target.storePath, alias.storePath, target.filename]) {
      expect(projection.membership(storePath, sessionKey)).toEqual([]);
      expect(projection.ready(storePath, sessionKey)).toBe(false);
      expect(projection.membership(storePath, siblingKey)).toEqual(
        scope === "key" ? ["carol"] : [],
      );
    }
    const fresh = snapshot(target.identity, ["bob"]);
    if (scope === "key") {
      fresh.facts = [];
    }
    readFacts.mockResolvedValueOnce(fresh);
    await projection.prepare();
    expect(readFacts).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionKeys: scope === "key" ? [sessionKey] : undefined }),
    );
    expect(projection.membership(alias.storePath, sessionKey)).toEqual(
      scope === "key" ? [] : ["bob"],
    );
    expect(projection.ready(alias.storePath, sessionKey)).toBe(true);
    expect([...projection.groupTargets().keys()]).toEqual(scope === "key" ? ["other"] : ["work"]);
  },
);

it("keeps every replacement accepted during an in-flight read over its older snapshot", async () => {
  const keys = ["agent:main:a", "agent:main:b"];
  const stale = createDeferredCore<SessionMembershipFacts>();
  readFacts.mockReturnValueOnce(stale.promise);
  using projection = membershipProjection([target]);
  const prepared = projection.prepare();
  for (const [index, key] of keys.entries()) {
    const change = {
      storePath: target.filename,
      sessionKey: key,
      facts: {
        kind: "replacement" as const,
        membership: [key, "personal", [], noParticipants, key] as SessionMembershipFact,
      },
    };
    preparedReplacements.set(change, {
      source: { identity: target.identity, incarnation: "one", revision: 101 + index },
      projection: { membership: change.facts.membership },
    });
    projection.invalidate(change);
  }
  stale.resolve({
    kind: "session-membership-facts",
    identity: target.identity,
    facts: keys.map((key) => [key, "work", [], noParticipants, key]),
  });
  await prepared;
  expect(
    projection
      .groupTargets()
      .get("personal")
      ?.map((row) => row.sessionKey),
  ).toEqual(keys);
  expect(projection.groupTargets().has("work")).toBe(false);
});
