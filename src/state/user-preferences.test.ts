import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { ensureAgentProvenanceSchema } from "./agent-provenance.schema.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import * as stateWorker from "./openclaw-state-worker-store.js";
import {
  getCanonicalUserPreferences,
  getUserPreferenceValues,
  setCanonicalUserPreferences,
} from "./user-preferences.js";
import {
  ensureUserPreferencesSchema,
  mergeUserPreferences,
  resetNewSessionDevicePreferences,
} from "./user-preferences.store.js";
import { getUserPreferences, setUserPreferences } from "./user-preferences.test-support.js";
import { ensureProfileForEmail } from "./user-profiles.js";
import { fillUserPreferences, useUserStateFixture } from "./user-state.test-support.js";

const stateOptions = useUserStateFixture("openclaw-user-prefs-");

const success = { ok: true, value: undefined };
const conflict = { ok: false, error: { code: "conflict" } };
function preferences(options = stateOptions(), profileId = "profile-a") {
  return {
    options,
    get: (keys?: string[]) => getUserPreferences(profileId, keys, options),
    set: (entries: Record<string, unknown>, expectedEntries?: Record<string, unknown>) =>
      setUserPreferences(profileId, entries, { ...options, expectedEntries }),
    fill: (count: number, prefix?: string) =>
      fillUserPreferences(options, profileId, count, prefix),
  };
}

function openWithoutFeatureSchemas() {
  const options = stateOptions();
  const { db } = openOpenClawStateDatabase(options);
  db.exec("DROP TABLE IF EXISTS user_preferences; DROP TABLE IF EXISTS agent_provenance;");
  return { db, options };
}

describe("user preferences", () => {
  it.each(["git.coauthor.organization"])(
    "requires a new disclosure choice when %s replaces previously inert consent",
    (key) => {
      const options = stateOptions();
      const profileId = ensureProfileForEmail("credit@example.test", options).id;
      setUserPreferences(profileId, { "git.coauthor.enabled": true }, options);
      expect(
        setUserPreferences(
          profileId,
          { [key]: { name: "Alice Example", email: "alice@example.test", policy: "test-policy" } },
          { ...options, trustedProxyGitCoauthor: true },
        ),
      ).toMatchObject({ ok: true });
      expect(getUserPreferences(profileId, undefined, options)).toEqual({
        [key]: { name: "Alice Example", email: "alice@example.test", policy: "test-policy" },
        "git.coauthor.enabled": false,
      });
      setUserPreferences(profileId, { "git.coauthor.enabled": true }, options);
      setUserPreferences(
        profileId,
        {
          [key]: {
            name: "Alice Updated",
            email: "alice.updated@example.test",
            policy: "test-policy",
          },
        },
        { ...options, trustedProxyGitCoauthor: true },
      );
      expect(getUserPreferences(profileId, ["git.coauthor.enabled"], options)).toEqual({
        "git.coauthor.enabled": true,
      });
      setUserPreferences(
        profileId,
        {
          [key]: {
            name: "Alice Updated",
            email: "alice.updated@example.test",
            policy: "replacement-policy",
          },
        },
        { ...options, trustedProxyGitCoauthor: true },
      );
      expect(getUserPreferences(profileId, ["git.coauthor.enabled"], options)).toEqual({
        "git.coauthor.enabled": false,
      });
    },
  );

  it("reads absent canonical preferences without creating their optional table", async () => {
    expect(await getCanonicalUserPreferences("missing", undefined, stateOptions())).toBeUndefined();
    const { db, options } = openWithoutFeatureSchemas();
    const profileId = ensureProfileForEmail("empty@example.test", options).id;
    expect(await getCanonicalUserPreferences(profileId, undefined, options)).toEqual({
      profileId,
      entries: {},
    });
    expect(tableExists(db, "user_preferences")).toBe(false);
  });

  it("reads selected profile preferences in the worker and observes subsequent writes", async () => {
    const options = stateOptions();
    const first = ensureProfileForEmail("first@example.test", options).id;
    setUserPreferences(first, { push: { enabled: true }, other: "excluded" }, options);
    setUserPreferences("second", { push: false }, options);
    setUserPreferences("excluded", { push: true }, options);
    const native = vi.spyOn(openOpenClawStateDatabase(options).db, "prepare");
    const initial = await getUserPreferenceValues([first, "second", "missing"], "push", options);
    expect(initial.values).toEqual(
      new Map<string, unknown>([
        [first, { enabled: true }],
        ["second", false],
      ]),
    );
    expect(initial.isCurrent()).toBe(true);
    expect(native).not.toHaveBeenCalled();
    native.mockRestore();
    setUserPreferences(first, { push: { enabled: false } }, options);
    expect(initial.isCurrent()).toBe(false);
    const updated = await getUserPreferenceValues([first], "push", options);
    expect(updated.values).toEqual(new Map([[first, { enabled: false }]]));
    const reply = createDeferred<undefined>();
    const broker = vi
      .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
      .mockReturnValueOnce(reply.promise);
    const pending = setCanonicalUserPreferences(first, { push: "worker" }, options);
    try {
      expect(updated.isCurrent()).toBe(false);
    } finally {
      reply.resolve(undefined);
      await pending;
      broker.mockRestore();
    }
    const settled = await getUserPreferenceValues([first], "push", options);
    expect(settled.values).toEqual(new Map([[first, { enabled: false }]]));
    expect(settled.isCurrent()).toBe(true);
    expect((await getUserPreferenceValues([first], "push", stateOptions())).values).toEqual(
      new Map(),
    );
    const missingTable = openWithoutFeatureSchemas();
    expect((await getUserPreferenceValues([first], "push", missingTable.options)).values).toEqual(
      new Map(),
    );
  });

  it("initializes each feature independently on each database handle", () => {
    const first = openWithoutFeatureSchemas();
    const second = openWithoutFeatureSchemas();
    ensureUserPreferencesSchema(first.options);
    const tables = () =>
      [first, second].map(({ db }) =>
        ["user_preferences", "agent_provenance"].map((table) => tableExists(db, table)),
      );
    expect(tables()).toEqual([
      [true, false],
      [false, false],
    ]);

    ensureAgentProvenanceSchema(first.options);
    ensureUserPreferencesSchema(second.options);
    expect(tables()).toEqual([
      [true, true],
      [true, false],
    ]);
  });

  it("rolls back removals and earlier preferences on ABORT", () => {
    const { options, set } = preferences();
    expect(set({ existing: "original", removed: true })).toMatchObject({ ok: true });
    const { db } = openOpenClawStateDatabase(options);
    const rows = () =>
      db.prepare("SELECT * FROM user_preferences ORDER BY profile_id, pref_key").all();
    const before = rows();
    db.exec(`CREATE TRIGGER refuse_preference BEFORE INSERT ON user_preferences
      WHEN NEW.pref_key = 'refused' BEGIN SELECT RAISE(ABORT, 'preference refused'); END`);
    expect(() =>
      set({ removed: null, existing: "changed", inserted: true, refused: true }),
    ).toThrow("preference refused");
    expect(db.isTransaction).toBe(false);
    expect(rows()).toEqual(before);
  });

  it("rejects oversized batches and values before writing any row", () => {
    const { set, get } = preferences();
    const tooMany = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`key-${index}`, index]),
    );
    expect(set(tooMany)).toMatchObject({ ok: false, error: { code: "invalid-entry-count" } });
    expect(set({ valid: true, oversized: "🦞".repeat(1_025) })).toMatchObject({
      ok: false,
      error: { code: "value-too-large", key: "oversized" },
    });
    expect(get()).toEqual({});
  });

  it("caps each profile at 128 keys while allowing deletions to free capacity", () => {
    const { fill, set, get } = preferences();
    fill(127);
    expect(set({ "key-127": true })).toEqual(success);
    expect(set({ "key-128": true })).toEqual({
      ok: false,
      error: { code: "profile-key-limit", limit: 128, currentCount: 128 },
    });
    expect(set({ "key-0": null })).toEqual(success);
    expect(set({}, { "key-0": null })).toEqual(success);
    expect(set({ "key-128": true })).toEqual(success);
    expect(get(["key-0", "key-128"])).toEqual({ "key-128": true });
  });

  it("checks semantic expectations before any writes in a multi-entry batch", () => {
    const { options, set, get } = preferences();
    const original = { retained: { nested: { a: 1, b: 2 }, list: [1, 2] }, removed: true };
    expect(set(original).ok).toBe(true);
    const { db } = openOpenClawStateDatabase(options);
    const rows = () => db.prepare("SELECT * FROM user_preferences ORDER BY pref_key").all();
    const before = rows();
    db.exec(`CREATE TRIGGER reject_any_insert BEFORE INSERT ON user_preferences
      BEGIN SELECT RAISE(FAIL, 'unexpected preference insert'); END;
      CREATE TRIGGER reject_any_delete BEFORE DELETE ON user_preferences
      BEGIN SELECT RAISE(FAIL, 'unexpected preference delete'); END;`);
    try {
      expect(
        set(
          { removed: null, inserted: true },
          { retained: { nested: { b: 2, a: 1 }, list: [2, 1] } },
        ),
      ).toEqual(conflict);
      expect(rows()).toEqual(before);
    } finally {
      db.exec("DROP TRIGGER reject_any_insert; DROP TRIGGER reject_any_delete;");
    }
    expect(
      set(
        { removed: null, inserted: true },
        { retained: { list: [1, 2], nested: { b: 2, a: 1 } }, inserted: null },
      ),
    ).toEqual(success);
    expect(get()).toEqual({ retained: original.retained, inserted: true });
    expect(set({}, { inserted: null })).toEqual(conflict);
    expect(set({}, { removed: null })).toEqual(success);
  });

  it("validates bounded expectations before changing values", () => {
    const { set, get } = preferences();
    const expectations = [
      {
        entries: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`key-${i}`, null])),
        code: "invalid-entry-count",
      },
      { entries: { "": true }, code: "invalid-key" },
      { entries: { invalid: undefined }, code: "invalid-value" },
      { entries: { oversized: "🦞".repeat(1_025) }, code: "value-too-large" },
    ];
    for (const { entries, code } of expectations) {
      expect(set({ changed: true }, entries)).toMatchObject({ ok: false, error: { code } });
    }
    expect(get()).toEqual({});
  });

  it.each([127, 128])(
    "keeps merged profiles at the user preference cap (target keys=%s)",
    (count) => {
      const options = stateOptions();
      const target = preferences(options, "target");
      const source = preferences(options, "source");
      target.fill(count, "target");
      expect(source.set({ "source-a": true, "source-b": true })).toMatchObject({ ok: true });
      expect(
        setUserPreferences(
          "source",
          {
            "git.coauthor.organization": {
              name: "Alice",
              email: "alice@example.test",
              policy: "test-policy",
            },
          },
          { ...options, trustedProxyGitCoauthor: true },
        ),
      ).toMatchObject({ ok: true });
      mergeUserPreferences(openOpenClawStateDatabase(options).db, "source", "target");
      expect(Object.keys(target.get())).toHaveLength(129);
      expect(target.get(["source-a", "source-b"])).toEqual(
        count === 127 ? { "source-a": true } : {},
      );
      expect(target.get(["git.coauthor.organization"])).toEqual({
        "git.coauthor.organization": {
          name: "Alice",
          email: "alice@example.test",
          policy: "test-policy",
        },
      });
      expect(source.get()).toEqual({});
    },
  );

  it("resets saved new-session and palette preferences for removed devices while keeping sibling devices and settings", () => {
    const options = stateOptions();
    const profileA = preferences(options, "profile-a");
    const profileB = preferences(options, "profile-b");
    expect(
      profileA.set({
        "new-session.v1:main": {
          workspace: "/ws",
          folder: "/ws",
          where: { kind: "device", id: "deleted-mac" },
          worktree: true,
          freshWorkspace: true,
          thinkingLevel: "high",
          model: "anthropic/claude-opus-4-6",
        },
        "new-session.v1:other": {
          workspace: "/other",
          where: { kind: "device", id: "active-mac" },
          worktree: true,
        },
        "new-session.palette.v1": {
          agentId: "main",
          selection: {
            where: { kind: "device", id: "deleted-mac" },
            folder: "/ws",
            worktree: true,
          },
        },
        "ui.unrelated": {
          where: { kind: "device", id: "deleted-mac" },
        },
      }),
    ).toEqual(success);
    expect(
      profileB.set({
        "new-session.v1:ops": {
          folder: "/ops",
          where: { kind: "device", id: "deleted-mac" },
        },
      }),
    ).toEqual(success);

    const { db } = openOpenClawStateDatabase(options);
    db.prepare(
      "INSERT INTO user_preferences (profile_id, pref_key, value_json, updated_at_ms) VALUES (?, ?, ?, ?)",
    ).run("profile-b", "new-session.v1:corrupt", "{not-json", Date.now());

    expect(resetNewSessionDevicePreferences(db, [" deleted-mac "])).toEqual([
      {
        profileId: "profile-a",
        keys: ["new-session.palette.v1", "new-session.v1:main"],
      },
      {
        profileId: "profile-b",
        keys: ["new-session.v1:ops"],
      },
    ]);

    expect(profileA.get()).toEqual({
      "new-session.v1:main": {
        workspace: "/ws",
        folder: "/ws",
        where: { kind: "local", keepLocal: true },
        worktree: true,
        freshWorkspace: true,
        thinkingLevel: "high",
        model: "anthropic/claude-opus-4-6",
      },
      "new-session.v1:other": {
        workspace: "/other",
        where: { kind: "device", id: "active-mac" },
        worktree: true,
      },
      "new-session.palette.v1": {
        agentId: "main",
        selection: {
          where: { kind: "local", keepLocal: true },
          folder: "/ws",
          worktree: true,
        },
      },
      "ui.unrelated": {
        where: { kind: "device", id: "deleted-mac" },
      },
    });
    expect(profileB.get(["new-session.v1:ops"])).toEqual({
      "new-session.v1:ops": {
        folder: "/ops",
        where: { kind: "local", keepLocal: true },
      },
    });
  });

  it("ignores missing user_preferences table when resetting removed device preferences", () => {
    const { db } = openWithoutFeatureSchemas();
    expect(resetNewSessionDevicePreferences(db, ["deleted-mac"])).toEqual([]);
    expect(tableExists(db, "user_preferences")).toBe(false);
  });
});
