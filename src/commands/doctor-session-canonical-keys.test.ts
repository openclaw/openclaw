import { afterEach, describe, expect, it, vi } from "vitest";
import { migrateLegacyMainSessionKeys } from "../config/sessions/legacy-main-session-migration.js";
import {
  databasePath,
  holdRecoveryKey,
  readClaim,
  readRecoveryState,
  seedClaim,
} from "../config/sessions/legacy-main-session-migration.test-support.js";
import {
  replaceSessionEntrySync,
  listCanonicalSessionRepairFacts,
  loadCanonicalSessionRepairEntries,
} from "../config/sessions/session-accessor.js";
import { readStoredCanonicalSessionMainKey } from "../config/sessions/session-canonical-key.js";
import { find as findPlacement } from "../gateway/worker-environments/placement-row-codec.js";
import { resolvePlacementIdentity } from "../gateway/worker-environments/worker-turn-admission.js";
import {
  readSessionProgressCard,
  writeSessionProgressCard,
} from "../session-cards/progress-card-store.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { withEnvAsync } from "../test-utils/env.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { repairCanonicalSessionKeys } from "./doctor-session-canonical-keys.test-support.js";
import { createCanonicalRepairFixture } from "./doctor-session-repair-fixture.test-support.js";

afterEach(() => {
  vi.restoreAllMocks();
  closeOpenClawAgentDatabasesForTest();
});

function withFixture(
  run: (fixture: ReturnType<typeof createCanonicalRepairFixture>) => Promise<void>,
  mainKey?: string,
  agentIds?: string[],
) {
  return withStateDirEnv("openclaw-doctor-canonical-", ({ stateDir }) =>
    run(createCanonicalRepairFixture(stateDir, mainKey, agentIds)),
  );
}

describe("doctor canonical session-key repair", () => {
  it.each(["the process profile", "a caller-selected profile"])(
    "keeps recovery sessions from a former agent directory distinct in %s",
    async (profile) => {
      await withStateDirEnv("openclaw-doctor-former-recovery-", async ({ stateDir }) => {
        const cfg = { agents: { entries: { scribe: {} } } };
        const env = { ...process.env, OPENCLAW_AGENT_DIR: undefined };
        const claim = (directory: string, key: string) => ({
          databaseAgentId: "scribe",
          databasePath: databasePath(stateDir, directory),
          key,
        });
        const current = claim("scribe", "agent:scribe:chat");
        const occupied = claim("scribe", "agent:scribe:legacy-main-conflict-1");
        const divergent = claim("former", "agent:main:chat");
        seedClaim({ ...current, entry: { sessionId: "current", updatedAt: 300 } });
        seedClaim({ ...occupied, entry: { sessionId: "earlier-recovery", updatedAt: 200 } });
        seedClaim({ ...divergent, entry: { sessionId: "historical", updatedAt: 100 } });
        const expected = [readClaim(current), readClaim(occupied), readClaim(divergent)];
        closeOpenClawAgentDatabasesForTest();

        await withEnvAsync(
          profile === "a caller-selected profile"
            ? { OPENCLAW_STATE_DIR: `${stateDir}-process` }
            : {},
          async () => {
            await expect(
              migrateLegacyMainSessionKeys({ cfg, env, mode: "doctor-fix" }),
            ).resolves.toMatchObject({ complete: true });
            await repairCanonicalSessionKeys({ apply: true, cfg, env });
          },
        );

        expect(
          [current, occupied, claim("scribe", "agent:scribe:legacy-main-conflict-2")].map(
            readClaim,
          ),
        ).toEqual(expected);
      });
    },
  );

  const recoveryKey = (index: number) => `agent:scribe:legacy-main-conflict-${index}`;
  const scribeClaim = (stateDir: string, directory: string, key: string) => ({
    databaseAgentId: "scribe",
    databasePath: databasePath(stateDir, directory),
    key,
  });

  async function withFormerStores(
    run: (fixture: {
      claim: (directory: string, index: number) => ReturnType<typeof scribeClaim>;
      repair: () => ReturnType<typeof repairCanonicalSessionKeys>;
    }) => Promise<void>,
  ) {
    await withStateDirEnv("openclaw-doctor-shared-recovery-", async ({ stateDir }) => {
      const cfg = { agents: { entries: { scribe: {} } } };
      const env = { ...process.env, OPENCLAW_AGENT_DIR: undefined };
      await run({
        claim: (directory, index) => scribeClaim(stateDir, directory, recoveryKey(index)),
        repair: () => {
          closeOpenClawAgentDatabasesForTest();
          return repairCanonicalSessionKeys({ apply: true, cfg, env });
        },
      });
    });
  }

  it("keeps recovery sessions that already share a key distinct", async () => {
    await withFormerStores(async ({ claim, repair }) => {
      seedClaim({ ...claim("scribe", 1), entry: { sessionId: "current", updatedAt: 100 } });
      seedClaim({ ...claim("former", 1), entry: { sessionId: "historical", updatedAt: 300 } });
      seedClaim({ ...claim("former", 2), entry: { sessionId: "other", updatedAt: 200 } });
      const expected = [
        readClaim(claim("scribe", 1)),
        readClaim(claim("former", 2)),
        readClaim(claim("former", 1)),
      ];

      await repair();

      expect([1, 2, 3].map((index) => readClaim(claim("scribe", index)))).toEqual(expected);
      expect([1, 2].map((index) => readClaim(claim("former", index)))).toEqual([
        undefined,
        undefined,
      ]);
      await expect(repair()).resolves.toMatchObject({ foundGroups: 0 });
    });
  });

  it("keeps recovery sessions from two former directories distinct", async () => {
    await withFormerStores(async ({ claim, repair }) => {
      seedClaim({ ...claim("earlier", 1), entry: { sessionId: "earlier", updatedAt: 100 } });
      seedClaim({ ...claim("former", 1), entry: { sessionId: "former", updatedAt: 300 } });
      const expected = [readClaim(claim("earlier", 1)), readClaim(claim("former", 1))];

      await repair();

      expect([1, 2].map((index) => readClaim(claim("scribe", index)))).toEqual(expected);
    });
  });

  it.each(["scribe", "former"])(
    "keeps two spellings of one recovery key in the %s database distinct",
    async (directory) => {
      await withFormerStores(async ({ claim, repair }) => {
        const full = claim(directory, 1);
        const bare = { ...full, key: "legacy-main-conflict-1" };
        seedClaim({ ...full, entry: { sessionId: "full", updatedAt: 100 } });
        seedClaim({ ...bare, entry: { sessionId: "bare", updatedAt: 300 } });
        const expected = [readClaim(full), readClaim(bare)];

        await repair();

        expect([1, 2].map((index) => readClaim(claim("scribe", index)))).toEqual(expected);
        await expect(repair()).resolves.toMatchObject({ foundGroups: 0 });
      });
    },
  );

  it("keeps a child linked to its recovery parent after the parent is renamed", async () => {
    await withFormerStores(async ({ claim, repair }) => {
      seedClaim({ ...claim("scribe", 1), entry: { sessionId: "current", updatedAt: 100 } });
      seedClaim({ ...claim("former", 1), entry: { sessionId: "parent", updatedAt: 200 } });
      const child = { ...claim("former", 1), key: "agent:scribe:zz-child" };
      seedClaim({
        ...child,
        entry: {
          sessionId: "child",
          updatedAt: 300,
          parentSessionKey: recoveryKey(1),
          spawnedBy: recoveryKey(1),
          forkSource: { sessionKey: recoveryKey(1), sessionId: "parent", entryId: "event-1" },
        },
      });
      const events = readClaim(child)?.events;

      await repair();

      expect(readClaim({ ...child, databasePath: claim("scribe", 1).databasePath })).toMatchObject({
        entry: {
          parentSessionKey: recoveryKey(2),
          spawnedBy: recoveryKey(2),
          forkSource: { sessionKey: recoveryKey(2) },
        },
        events,
      });
      expect(readClaim(claim("scribe", 2))?.entry.sessionId).toBe("parent");
    });
  });

  it("merges one recovery session copied into both stores", async () => {
    await withFormerStores(async ({ claim, repair }) => {
      const entry = { sessionId: "copied", updatedAt: 100 };
      seedClaim({ ...claim("scribe", 1), entry });
      seedClaim({ ...claim("former", 1), entry });
      const expected = readClaim(claim("scribe", 1));

      await repair();

      expect(readClaim(claim("scribe", 1))).toEqual(expected);
      expect(readClaim(claim("scribe", 2))).toBeUndefined();
      expect(readClaim(claim("former", 1))).toBeUndefined();
    });
  });

  it.each(["a retained transcript window", "a transcript archive"] as const)(
    "moves a historical recovery session past %s holding its key",
    async (holder) => {
      await withFormerStores(async ({ claim, repair }) => {
        seedClaim({ ...claim("scribe", 1), entry: { sessionId: "retained", updatedAt: 100 } });
        const retained = holdRecoveryKey(claim("scribe", 1), holder);
        seedClaim({ ...claim("former", 1), entry: { sessionId: "historical", updatedAt: 300 } });
        const historical = readClaim(claim("former", 1));

        await repair();

        expect(readClaim(claim("scribe", 2))).toEqual(historical);
        expect(readRecoveryState(claim("scribe", 1))).toEqual(retained);
      });
    },
  );

  it("keeps an unchanged main-key contract read-only and persists a changed key", async () => {
    await withFixture(async ({ cfg, env, scope, database, expectRepair }) => {
      const { storePath } = scope();
      replaceSessionEntrySync(
        { agentId: "main", env, storePath, sessionKey: "agent:main:conversation" },
        { sessionId: "conversation", updatedAt: 1 },
      );
      const db = database();
      const options = { agentId: "main", env, path: db.path };
      closeOpenClawAgentDatabasesForTest();

      await expectRepair({ foundGroups: 0, repairedGroups: 0 });

      await repairCanonicalSessionKeys({
        apply: true,
        cfg: { ...cfg, session: { ...cfg.session, mainKey: "work" } },
        env,
      });
      expect(withOpenClawAgentDatabaseReadOnly(readStoredCanonicalSessionMainKey, options)).toEqual(
        { found: true, value: "work" },
      );
    });
  });

  it.each([
    ["agent:main:matrix:channel:!MixedCase:example.org", undefined],
    ["agent:main:main:thread:$MixedEvent", "$MixedEvent"],
    ["agent:main:work:thread:$MixedEvent", "$MixedEvent"],
  ] as const)(
    "restores the delivery-proven folded Matrix key %s",
    async (canonicalKey, threadId) => {
      await withFixture(async ({ insert, load, transcript, expectRepair }) => {
        const legacyKey = canonicalKey.toLowerCase();
        insert(
          legacyKey,
          {
            chatType: threadId ? "direct" : "channel",
            delivery: normalizeSessionDeliveryState({
              context: { channel: "matrix", to: "!MixedCase:example.org", threadId },
            }),
            sessionId: "matrix-legacy-session",
            updatedAt: 10,
          },
          "Matrix room history",
        );
        const childKey = "agent:main:matrix-child";
        insert(childKey, {
          parentSessionKey: legacyKey,
          sessionId: "matrix-child-session",
          updatedAt: 5,
        });

        await expectRepair({ foundGroups: 2, repairBatches: 1, removedRows: 1, repairedGroups: 2 });
        expect(load(canonicalKey)?.entry.sessionId).toBe("matrix-legacy-session");
        expect(load(legacyKey)).toBeUndefined();
        expect(load(childKey)?.entry.parentSessionKey).toBe(canonicalKey);
        await transcript(canonicalKey, "matrix-legacy-session", "Matrix room history");
        await expectRepair({ foundGroups: 0, repairedGroups: 0 });
      });
    },
  );

  it("admits the exact upgraded Matrix thread without taking over another placement", async () => {
    await withFixture(async ({ env, insert, load, repair }) => {
      const db = openOpenClawStateDatabase({ env }).db;
      const seed = db.prepare(
        "INSERT INTO worker_session_placements (agent_id, session_id, session_key, state, created_at_ms, updated_at_ms, state_changed_at_ms) VALUES ('main', ?, ?, ?, 1, 1, 1)",
      );
      const key = (root: string) => `agent:main:main:thread:${root}`;
      for (const [sessionId, root, placementRoot, state] of [
        ["repaired", "$MixedEvent", "$mixedevent", "local"],
        ["already-canonical", "$AnotherRoot", "$anotherroot", "local"],
        ["sibling", "$MiXEDEvent", "$MiXEDEvent", "local"],
        ["other-case", "$AnotherEvent", "$aNOTHERevent", "local"],
        ["remote", "$RemoteEvent", "$remoteevent", "requested"],
        ["claimed", "$ClaimedEvent", "$claimedevent", "local"],
      ] as const) {
        insert(sessionId === "repaired" ? key(root.toLowerCase()) : key(root), {
          sessionId,
          updatedAt: 1,
          delivery: normalizeSessionDeliveryState({
            context: { channel: "matrix", to: "!room:example.org", threadId: root },
          }),
        });
        seed.run(sessionId, key(placementRoot), state);
      }
      db.prepare(
        "UPDATE worker_session_placements SET turn_claim_owner='local', turn_claim_id='claim', turn_claim_run_id='run', turn_claim_generation=0 WHERE session_id='claimed'",
      ).run();
      const preview = await repair(false);
      expect(findPlacement(db, "repaired")?.sessionKey).toBe(key("$mixedevent"));
      await repair();
      const claim = {
        sessionId: "repaired",
        sessionKey: key("$MixedEvent"),
        agentId: "main",
        runId: "followup",
      };
      expect(load(claim.sessionKey)?.entry.sessionId).toBe(claim.sessionId);
      const placements = openOpenClawStateDatabase({ env }).db;
      const placement = findPlacement(placements, claim.sessionId);
      expect(placement).toBeDefined();
      expect(resolvePlacementIdentity(claim, placement).sessionKey).toBe(claim.sessionKey);
      expect(() =>
        resolvePlacementIdentity({ ...claim, sessionKey: key("$MiXEDEvent") }, placement),
      ).toThrow("does not match its placement");
      expect(findPlacement(placements, "already-canonical")?.sessionKey).toBe(key("$AnotherRoot"));
      expect(findPlacement(placements, "sibling")?.sessionKey).toBe(key("$MiXEDEvent"));
      expect(findPlacement(placements, "other-case")?.sessionKey).toBe(key("$aNOTHERevent"));
      expect(findPlacement(placements, "remote")?.sessionKey).toBe(key("$remoteevent"));
      expect(findPlacement(placements, "claimed")?.sessionKey).toBe(key("$claimedevent"));
      expect(preview.localPlacementKeys).toBe(2);
      expect((await repair()).localPlacementKeys).toBe(0);
    });
  });

  it("bounds same-database repair batches while collapsing whole-store projections", async () => {
    await withFixture(async ({ insert, expectRepair }) => {
      for (let index = 0; index < 65; index += 1) {
        const target = `!BatchRoom${index}:example.org`;
        const canonicalKey = `agent:main:matrix:channel:${target}`;
        insert(canonicalKey.toLowerCase(), {
          chatType: "channel",
          delivery: normalizeSessionDeliveryState({
            context: { channel: "matrix", to: target },
          }),
          sessionId: `batch-session-${index}`,
          updatedAt: index,
        });
      }

      await expectRepair({
        foundGroups: 65,
        repairBatches: 2,
        removedRows: 65,
        repairedGroups: 65,
      });
      await expectRepair({ foundGroups: 0, repairBatches: 0, repairedGroups: 0 });
    });
  });

  it("moves an empty stored key to the owning agent main key", async () => {
    await withFixture(async ({ database, insert, load, transcript, expectRepair }) => {
      insert("", { sessionId: "empty-key-session", updatedAt: 10 }, "empty key history");
      const db = database().db;
      db.prepare(
        "INSERT INTO conversations (conversation_id, channel, account_id, kind, peer_id, delivery_target, metadata_json, created_at, updated_at) VALUES ('empty-key-conversation', 'webchat', 'default', 'direct', 'empty', 'empty', '{}', 10, 10)",
      ).run();
      db.prepare(
        "INSERT INTO conversation_deliveries (operation_id, operation_kind, conversation_id, source_session_key, message_hash, status, created_at, updated_at) VALUES ('empty-key-operation', 'turn', 'empty-key-conversation', '', 'hash', 'sent', 10, 10)",
      ).run();

      await expectRepair({ foundGroups: 1, removedRows: 1, repairedGroups: 1 });
      expect(load("agent:main:main")?.entry.sessionId).toBe("empty-key-session");
      expect(load("")).toBeUndefined();
      await transcript("agent:main:main", "empty-key-session", "empty key history");
      expect(
        db
          .prepare(
            "SELECT source_session_key FROM conversation_deliveries WHERE operation_id = 'empty-key-operation'",
          )
          .get(),
      ).toEqual({ source_session_key: "agent:main:main" });
    });
  });

  it("keeps sentinel rows scoped to their owning agent stores", async () => {
    await withFixture(
      async ({ scope, insert, load, expectRepair }) => {
        const { env, storePath: mainStore } = scope();

        replaceSessionEntrySync(
          { agentId: "main", env, sessionKey: "global", storePath: mainStore },
          { sessionId: "main-global", updatedAt: 10 },
        );
        insert(
          "global",
          {
            parentSessionKey: "parent",
            sessionId: "ops-global",
            spawnedBy: "controller",
            updatedAt: 20,
          },
          undefined,
          "ops",
        );

        await expectRepair({ foundGroups: 1, repairedGroups: 1 });
        expect(load("global")?.entry.sessionId).toBe("main-global");
        const opsGlobal = load("global", "ops")?.entry;
        expect(opsGlobal).toMatchObject({
          parentSessionKey: "agent:ops:parent",
          sessionId: "ops-global",
          spawnedBy: "agent:ops:controller",
        });
      },
      undefined,
      ["main", "ops"],
    );
  });

  it("normalizes persisted lineage keys before runtime SQL filtering", async () => {
    await withFixture(async ({ database, insert, load, expectRepair }) => {
      insert("agent:main:child", {
        forkSource: {
          entryId: "fork-entry",
          sessionId: "fork-session",
          sessionKey: "Agent:Main:Fork ",
        },
        parentSessionKey: "Agent:Main:Parent ",
        sessionId: "child",
        spawnedBy: " ",
        updatedAt: 10,
      });

      await expectRepair({ foundGroups: 1, repairedGroups: 1 });
      expect(load("agent:main:child")?.entry).toMatchObject({
        forkSource: {
          entryId: "fork-entry",
          sessionId: "fork-session",
          sessionKey: "agent:main:fork",
        },
        parentSessionKey: "agent:main:parent",
      });
      expect(load("agent:main:child")?.entry.spawnedBy).toBeUndefined();
      await expectRepair({ foundGroups: 0, repairedGroups: 0 });
      const db = database().db;
      db.prepare("UPDATE session_nodes SET parent_session_key = ? WHERE session_key = ?").run(
        "Agent:Main:Parent ",
        "agent:main:child",
      );
      await expectRepair({ foundGroups: 1, repairedGroups: 1 });
      expect(
        db
          .prepare("SELECT parent_session_key FROM session_nodes WHERE session_key = ?")
          .get("agent:main:child"),
      ).toEqual({ parent_session_key: "agent:main:parent" });
      const canonicalJson = (
        db
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
          .get("agent:main:child") as { entry_json: string }
      ).entry_json;
      db.prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?").run(
        JSON.stringify({
          ...(JSON.parse(canonicalJson) as object),
          icon: "archive",
          spawnedBy: null,
        }),
        "agent:main:child",
      );
      await expectRepair({ foundGroups: 1, repairedGroups: 1 });
      expect(load("agent:main:child")?.entry).not.toHaveProperty("icon");
    });
  });

  it("moves a lone canonical row out of the wrong agent database", async () => {
    await withFixture(
      async ({ insert, load, transcript, database, expectRepair }) => {
        insert(
          "agent:main:misplaced",
          {
            parentSessionKey: "main",
            sessionId: "misplaced",
            spawnedBy: "controller",
            updatedAt: 10,
          },
          "misplaced history",
          "ops",
        );
        const sourceDatabase = database("ops");
        const destinationDatabase = database();
        writeSessionProgressCard(sourceDatabase.db, "agent:main:misplaced", {
          markdown: "Preserve this cross-store task",
          steps: [{ step: "Finish the migration", status: "in_progress" }],
        });
        destinationDatabase.db.exec("DROP TABLE session_progress_cards");
        expect(
          destinationDatabase.db
            .prepare("SELECT name FROM sqlite_schema WHERE name = 'session_progress_cards'")
            .get(),
        ).toBeUndefined();

        await expectRepair({ foundGroups: 1, removedRows: 1, repairedGroups: 1 });
        expect(load("agent:main:misplaced")?.entry).toMatchObject({
          parentSessionKey: "agent:main:work",
          sessionId: "misplaced",
          spawnedBy: "agent:main:controller",
        });
        expect(
          readSessionProgressCard(destinationDatabase.db, "agent:main:misplaced"),
        ).toMatchObject({
          markdown: "Preserve this cross-store task",
          revision: 1,
          sessionKey: "agent:main:misplaced",
          steps: [{ step: "Finish the migration", status: "in_progress" }],
        });
        expect(load("agent:main:misplaced", "ops")).toBeUndefined();
        await transcript("agent:main:misplaced", "misplaced", "misplaced history");
      },
      "work",
      ["main", "ops"],
    );
  });

  it("keeps canonical destination history when cross-store timestamps tie", async () => {
    await withFixture(
      async ({ insert, load, transcript, database, expectRepair }) => {
        insert("agent:main:shared", { sessionId: "canonical", updatedAt: 10 }, "canonical history");
        insert(
          "agent:main:shared ",
          { sessionId: "wrong-store", updatedAt: 10 },
          "wrong-store history",
          "ops",
        );
        const destinationDatabase = database();
        const progressCardTable = () =>
          destinationDatabase.db
            .prepare("SELECT name FROM sqlite_schema WHERE name = 'session_progress_cards'")
            .get();
        destinationDatabase.db.exec("DROP TABLE session_progress_cards");
        expect(progressCardTable()).toBeUndefined();

        await expectRepair({ foundGroups: 1, removedRows: 1, repairedGroups: 1 });
        expect(progressCardTable()).toBeUndefined();
        expect(load("agent:main:shared")?.entry).toMatchObject({
          sessionId: "canonical",
          updatedAt: 10,
        });
        await transcript("agent:main:shared", "canonical", "canonical history");
      },
      "shared",
      ["main", "ops"],
    );
  });
});

it.each([false, true])(
  "hydrates only selected repair rows, preserving raw guards for malformed=%s",
  async (malformed) => {
    await withFixture(async ({ scope, insert, database }) => {
      const sessionKey = "agent:main:selected";
      replaceSessionEntrySync(
        { ...scope(), sessionKey },
        {
          sessionId: "selected-session",
          updatedAt: 10,
          skillsSnapshot: { prompt: "selected cold payload", skills: [] },
        },
      );
      insert("agent:main:healthy", {
        sessionId: "healthy-session",
        updatedAt: 10,
        skillsSnapshot: { prompt: "unrelated cold payload", skills: [] },
      });
      if (malformed) {
        database()
          .db.prepare(
            "UPDATE session_nodes SET entry_json = ?, entry_valid = 0 WHERE session_key = ?",
          )
          .run("malformed legacy entry", sessionKey);
      }
      const facts = listCanonicalSessionRepairFacts(scope()).filter(
        (fact) => fact.sessionKey === sessionKey,
      );
      expect(facts).toHaveLength(1);
      const parse = JSON.parse;
      let unrelatedPayloadReads = 0;
      vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
        if (text.includes("unrelated cold payload")) {
          unrelatedPayloadReads++;
        }
        return parse(text, reviver);
      });
      const [loaded] = loadCanonicalSessionRepairEntries(scope(), facts);
      expect(loaded).toMatchObject({
        sessionKey,
        entry: {
          sessionId: "selected-session",
          skillsSnapshot: { prompt: "selected cold payload", skills: [] },
        },
      });
      expect(unrelatedPayloadReads).toBe(0);
      if (malformed) {
        expect(loaded).toMatchObject({
          rawEntryJson: "malformed legacy entry",
          rawSnapshotRevision: expect.any(Number),
        });
      } else {
        expect(loaded).not.toHaveProperty("rawEntryJson");
      }
    });
  },
);
