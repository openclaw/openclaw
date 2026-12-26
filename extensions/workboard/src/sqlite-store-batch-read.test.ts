import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createDefaultWorkboardSessionsBoardSpec,
  type WorkboardCard,
} from "@openclaw/workboard-contract";
import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { execution } from "./lifecycle-sync-fixtures.test-support.js";
import type {
  PersistedWorkboardAttachment,
  PersistedWorkboardBoard,
  PersistedWorkboardNotificationSubscription,
} from "./persistence-types.js";
import { workboardSqliteBackendEntrypoint } from "./sqlite-backend-entrypoint.test-support.js";
import {
  createWorkboardSqliteKernel,
  createWorkboardSqliteStores,
  workboardTestDatabaseInput,
} from "./test/database-config.js";
import { runPostgresGroupedRollback } from "./test/postgres-fixture.js";
import { createKernelStores } from "./test/sqlite-kernel.js";
import { sqliteOnly as test } from "./test/sqlite-only.js";
import { WORKBOARD_SCHEMA_V4 } from "./workboard-schema.js";

const sqliteStatements = vi.hoisted(() => ({
  count: 0,
  executed: [] as string[],
}));

vi.mock("openclaw/plugin-sdk/sqlite-worker-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/sqlite-worker-runtime")>();
  return {
    ...actual,
    openNodeSqliteDatabase: (...args: Parameters<typeof actual.openNodeSqliteDatabase>) => {
      const db = actual.openNodeSqliteDatabase(...args);
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        for (const method of ["all", "get", "iterate", "run"] as const) {
          Object.defineProperty(statement, method, {
            configurable: true,
            writable: true,
            value: new Proxy(statement[method], {
              apply(target, receiver, methodArgs) {
                sqliteStatements.count++;
                sqliteStatements.executed.push(sql);
                return Reflect.apply(target, receiver, methodArgs);
              },
            }),
          });
        }
        return statement;
      });
      return db;
    },
  };
});

function fixtureCard(index: number): WorkboardCard {
  const id = `card-${index}`;
  const child = <T extends object>(kind: string, fields: T, createdAt = 1000) => ({
    id: `${id}-${kind}`,
    createdAt,
    ...fields,
  });
  return {
    id,
    title: `Card ${index}`,
    status: "todo",
    priority: "normal",
    labels: [`label-${index}`, "shared"],
    position: index,
    createdAt: 1000 + index,
    updatedAt: 2000 + index,
    ...(index % 2
      ? {
          execution: {
            ...execution(`session-${index}`, `run-${index}`, "done"),
            id: `${id}-execution`,
            engine: "codex",
            model: "gpt-5.5",
            startedAt: 0,
            updatedAt: 1,
          },
        }
      : {}),
    events: [{ id: `${id}-event`, kind: "created", at: 1000 + index }],
    metadata: {
      lifecycleStatusSourceUpdatedAt: 1234,
      attempts: [{ id: `${id}-attempt`, status: "succeeded", startedAt: 1000 + index }],
      comments: [child("comment", { body: `note ${index}` }, 1000 + index)],
      links: [child("link", { type: "relates_to" as const, url: "https://example.test" })],
      proof: [child("proof", { status: "passed" as const, label: "unit" })],
      artifacts: [child("artifact", { label: "log" })],
      attachments: [child("attachment", { cardId: id, fileName: "note.txt", byteSize: 4 })],
      workerLogs: [child("log", { level: "info" as const, message: `log ${index}` }, 1000 + index)],
      diagnostics: [
        {
          kind: "stranded_ready",
          severity: "warning",
          title: "Stranded",
          detail: "detail",
          firstSeenAt: 1000,
          lastSeenAt: 1000,
          count: 1,
          actions: [],
        },
      ],
      notifications: [child("notify", { kind: "failed" as const, message: "boom" }, 1000 + index)],
      workerProtocol: { state: "idle", updatedAt: 1000 + index, detail: "waiting" },
    },
  };
}

const persisted = (card: WorkboardCard) => ({ version: 1 as const, card });

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const databasePath = () =>
  path.join(tempDirs.make("openclaw-workboard-batch-"), "workboard.sqlite");
function openKernel() {
  const dbPath = databasePath();
  const stores = createKernelStores(dbPath);
  return { ...stores, dbPath, [Symbol.asyncDispose]: () => stores.close() };
}

describe("workboard sqlite batch card persistence", () => {
  it("admits conditional writes once and preserves every child on rejection", async () => {
    await using stores = openKernel();
    const original = fixtureCard(0);
    const next = fixtureCard(1);
    next.id = original.id;
    next.createdAt = original.createdAt;
    next.metadata!.attachments![0]!.cardId = original.id;
    const insert = (card: WorkboardCard) =>
      stores.cards.registerIfAbsent(original.id, persisted(card));
    const update = (revision: number, id = original.id) =>
      stores.cards.registerIfUpdatedAt(id, persisted(next), revision);
    expect(await insert(original)).toBe(true);
    await expect(stores.cards.lookup(original.id)).resolves.toEqual(persisted(original));
    expect(await insert(next)).toBe(false);
    expect(await update(original.updatedAt - 1)).toBe(false);
    expect(await update(original.updatedAt, "missing")).toBe(false);
    await expect(stores.cards.lookup(original.id)).resolves.toEqual(persisted(original));
    await expect(stores.cards.lookup("missing")).resolves.toBeUndefined();
    expect(await update(original.updatedAt)).toBe(true);
    await expect(stores.cards.lookup(original.id)).resolves.toEqual(persisted(next));

    await stores.boards.register("sessions", {
      version: 1,
      board: {
        id: "sessions",
        kind: "sessions",
        sessions: createDefaultWorkboardSessionsBoardSpec(),
        createdAt: 1,
        updatedAt: 1,
      },
    });
    const onSessionsBoard = {
      ...next,
      metadata: { ...next.metadata, automation: { boardId: "sessions" } },
    };
    await expect(
      stores.cards.registerIfAbsent(original.id, persisted(onSessionsBoard)),
    ).resolves.toBe(false);
    await expect(
      stores.cards.registerIfUpdatedAt(original.id, persisted(onSessionsBoard), next.updatedAt),
    ).rejects.toThrow("Sessions boards do not hold cards");
    await expect(stores.cards.lookup(original.id)).resolves.toEqual(persisted(next));
  });

  it("replaces ordered child collections across batches and clears them on a later write", async () => {
    await using stores = openKernel();
    const original = fixtureCard(0);
    const children = Array.from({ length: 65 }, (_, index) => fixtureCard(100 - index));
    const replacement: WorkboardCard = {
      ...original,
      title: "Replaced children",
      updatedAt: original.updatedAt + 1,
      labels: children.map((card) => card.labels[0]!),
      events: children.flatMap((card) => card.events!),
      metadata: {
        ...original.metadata,
        attempts: children.flatMap((card) => card.metadata!.attempts!),
        comments: children.flatMap((card) => card.metadata!.comments!),
        links: children.flatMap((card) => card.metadata!.links!),
        proof: children.flatMap((card) => card.metadata!.proof!),
        artifacts: children.flatMap((card) => card.metadata!.artifacts!),
        attachments: children.flatMap((card) =>
          card.metadata!.attachments!.map((attachment) =>
            Object.assign(attachment, { cardId: original.id }),
          ),
        ),
        diagnostics: children.flatMap((card) =>
          card.metadata!.diagnostics!.map((diagnostic) =>
            Object.assign(diagnostic, { detail: card.title }),
          ),
        ),
        notifications: children.flatMap((card) => card.metadata!.notifications!),
        workerLogs: children.flatMap((card) => card.metadata!.workerLogs!),
      },
    };
    await stores.cards.register(original.id, persisted(original));
    const before = sqliteStatements.count;
    await expect(
      stores.cards.registerIfUpdatedAt(replacement.id, persisted(replacement), original.updatedAt),
    ).resolves.toBe(true);
    if (!workboardTestDatabaseInput()) {
      expect(sqliteStatements.count - before).toBeLessThan(100);
    }
    await expect(stores.cards.lookup(original.id)).resolves.toEqual(persisted(replacement));
    const cleared = {
      ...replacement,
      updatedAt: replacement.updatedAt + 1,
      labels: [],
      events: [],
      metadata: undefined,
    };
    await expect(
      stores.cards.registerIfUpdatedAt(cleared.id, persisted(cleared), replacement.updatedAt),
    ).resolves.toBe(true);
    await expect(stores.cards.lookup(original.id)).resolves.toEqual(
      persisted({ ...cleared, events: undefined }),
    );
  });

  test("issues the same number of statements no matter how many cards exist", async () => {
    await using stores = openKernel();
    const prepared = async (cardCount: number): Promise<number> => {
      for (let index = 0; index < cardCount; index++) {
        await stores.cards.register(`card-${index}`, persisted(fixtureCard(index)));
      }
      const before = sqliteStatements.count;
      await stores.cards.entries();
      return sqliteStatements.count - before;
    };
    const few = await prepared(3);
    const many = await prepared(30);

    expect(few).toBeGreaterThan(0);
    expect(many).toBe(few);
  });

  test("preserves native, child, and execution error order through entries and remains reusable", async () => {
    await using stores = openKernel();
    const { dbPath } = stores;
    using raw = new DatabaseSync(dbPath);
    const card = fixtureCard(1);
    card.events = [...(card.events ?? []), { id: "late-event", kind: "created", at: 1002 }];
    const read = () => stores.cards.entries();
    await stores.cards.register(card.id, persisted(card));
    raw.prepare("UPDATE workboard_card_events SET kind = '' WHERE ordinal = 0").run();
    raw
      .prepare("UPDATE workboard_card_events SET ordinal = ? WHERE id = ?")
      .run(9007199254740993n, "late-event");
    await expect(read()).rejects.toMatchObject({ code: "ERR_OUT_OF_RANGE" });

    raw.prepare("UPDATE workboard_card_events SET ordinal = 1 WHERE id = ?").run("late-event");
    await expect(read()).rejects.toThrow("workboard sqlite row missing kind");
    raw.prepare("UPDATE workboard_cards SET execution_mode = NULL, automation_json = '{'").run();
    await expect(read()).rejects.toThrow(SyntaxError);
    raw.prepare("UPDATE workboard_cards SET automation_json = NULL").run();
    await expect(read()).rejects.toThrow("workboard sqlite row missing kind");
    raw.prepare("UPDATE workboard_card_events SET kind = 'created'").run();
    await expect(read()).rejects.toThrow("workboard sqlite row missing execution_mode");
    raw.prepare("UPDATE workboard_cards SET execution_mode = 'autonomous'").run();

    const expected = persisted(card);
    await expect(read()).resolves.toEqual([{ key: card.id, value: expected }]);
  });

  test.each(["conflict", "updated"] as const)(
    "claims return %s without hydrating unrelated malformed children",
    async (result) => {
      await using stores = openKernel();
      using raw = new DatabaseSync(stores.dbPath);
      const target = fixtureCard(2);
      const next = { ...target, updatedAt: target.updatedAt + 1 };
      const busy = { ...fixtureCard(0), status: "running" as const, agentId: "slot-owner" };
      for (const card of [result === "conflict" ? busy : fixtureCard(0), fixtureCard(1), target]) {
        await stores.cards.register(card.id, persisted(card));
      }
      raw
        .prepare("UPDATE workboard_card_events SET ordinal = ? WHERE card_id = ?")
        .run(9007199254740993n, "card-1");
      const before = sqliteStatements.count;
      await expect(
        stores.cards.claimIfOwnerAvailable(
          target.id,
          persisted(next),
          target.updatedAt - (result === "conflict" ? 1 : 0),
          { ownerId: "slot-owner", now: 3000, limit: 1 },
        ),
      ).resolves.toBe(result);
      if (result === "conflict") {
        expect(sqliteStatements.count - before).toBe(1);
      } else {
        await expect(stores.cards.lookup("card-1")).rejects.toMatchObject({
          code: "ERR_OUT_OF_RANGE",
        });
      }
      await expect(stores.cards.lookup(target.id)).resolves.toEqual(
        persisted(result === "conflict" ? target : next),
      );
    },
  );

  it.each([
    ["completed execution", { status: "done", execution: execution("occupied") }, "updated"],
    ["nonterminal execution", { status: "review", execution: execution("occupied") }, "owner_busy"],
    [
      "another claim owner",
      {
        status: "running",
        metadata: {
          claim: {
            ownerId: "other",
            token: "synthetic-claim-token",
            claimedAt: 1,
            lastHeartbeatAt: 1,
            expiresAt: 1_000_001,
          },
        },
      },
      "updated",
    ],
  ] satisfies Array<[string, Partial<WorkboardCard>, string]>)(
    "preserves owner capacity for %s",
    async (_name, card, expected) => {
      await using stores = openKernel();
      const occupied = { ...fixtureCard(0), agentId: "slot-owner", ...card };
      const target = fixtureCard(2);
      await stores.cards.register(occupied.id, persisted(occupied));
      await stores.cards.register(target.id, persisted(target));
      const next = { ...target, updatedAt: target.updatedAt + 1 };
      await expect(
        stores.cards.claimIfOwnerAvailable(target.id, persisted(next), target.updatedAt, {
          ownerId: "slot-owner",
          now: 1_000_000,
          limit: 1,
        }),
      ).resolves.toBe(expected);
      await expect(stores.cards.lookup(target.id)).resolves.toEqual(
        persisted(expected === "updated" ? next : target),
      );
    },
  );

  it.each(["constraint", "binding"])(
    "rolls back earlier batches, grouped writes, and claims after a later child %s fails",
    async (fault) => {
      const dbPath = databasePath();
      const sibling = fixtureCard(0);
      const target = fixtureCard(2);
      const postgresInput = workboardTestDatabaseInput();
      if (postgresInput) {
        const result = await runPostgresGroupedRollback(
          { dbPath, postgresInput },
          { kind: "groupedRollback", sibling, target, fault },
        );
        expect(result).toMatchObject({
          failure:
            fault === "constraint"
              ? { error: { message: expect.stringContaining("UNIQUE constraint failed") } }
              : { name: "TypeError" },
          target: persisted(target),
          sibling: persisted(sibling),
        });
        expect(result).toHaveProperty("board", undefined);
        return;
      }
      const stores = createWorkboardSqliteKernel(dbPath);
      try {
        stores.cards.register(sibling.id, persisted(sibling));
        stores.cards.register(target.id, persisted(target));
        const invalidComment = { ...sibling.metadata!.comments![0]! };
        if (fault === "binding") {
          Object.defineProperty(invalidComment, "body", { value: { invalid: "native binding" } });
        }
        const next = {
          ...target,
          title: "Claimed",
          updatedAt: target.updatedAt + 1,
          labels: ["changed"],
          metadata: {
            ...target.metadata,
            comments: [
              ...Array.from({ length: 65 }, (_, index) => ({
                id: `replacement-comment-${index}`,
                body: `Row ${index}`,
                createdAt: 1000,
              })),
              invalidComment,
            ],
          },
        };
        expect(() =>
          stores.withWriteTransaction(() => {
            stores.boards.register("grouped", {
              version: 1,
              board: { id: "grouped", createdAt: 1, updatedAt: 2 },
            });
            stores.cards.claimIfOwnerAvailable(target.id, persisted(next), target.updatedAt, {
              ownerId: "slot-owner",
              now: 3000,
              limit: 1,
            });
          }),
        ).toThrow(fault === "constraint" ? "UNIQUE constraint failed" : TypeError);
        expect(stores.boards.lookup("grouped")).toBeUndefined();
        expect(stores.cards.lookup(target.id)).toEqual(persisted(target));
        expect(stores.cards.lookup(sibling.id)).toEqual(persisted(sibling));
      } finally {
        stores.close();
      }
    },
  );
  test("reads each keyed collection once while preserving rows, binary order, and attachment joins", async () => {
    const dbPath = databasePath();
    let stores = createKernelStores(dbPath);
    const ids = ["Z", "a", "Å", "ä", "é", "中", "\uE000", "😀"];
    const boards: PersistedWorkboardBoard[] = ids.map((id, index) => ({
      version: 1,
      board: {
        id,
        createdAt: index,
        updatedAt: 30,
        ...(index % 2
          ? {
              name: `Board ${id}`,
              description: "Operational work",
              automationJobId: `job-${id}`,
              defaultWorkspace: { kind: "scratch" as const },
              orchestration: { autoDecompose: false },
              archivedAt: 0,
            }
          : {}),
      },
    }));
    const subscriptions: PersistedWorkboardNotificationSubscription[] = ids.map((id, index) => ({
      version: 1,
      subscription: {
        id,
        boardId: id,
        createdAt: index % 2,
        updatedAt: 30,
        ...(index % 2
          ? {
              cardId: "card-0",
              sessionKey: `session-${id}`,
              runId: `run-${id}`,
              target: `target-${id}`,
              eventKinds: [],
              lastEventAt: 0,
              lastEventId: `event-${id}`,
              lastEventSequence: 0,
              deliveredEventIds: [],
            }
          : {}),
      },
    }));
    const attachments: PersistedWorkboardAttachment[] = ids.map((id, index) => ({
      version: 1,
      attachment: {
        id,
        cardId: "card-0",
        fileName: `${id}.bin`,
        byteSize: index === ids.length - 1 ? 70 * 1024 : 3,
        createdAt: index % 2,
        ...(index % 2 ? { mimeType: "application/octet-stream", note: `Note ${id}` } : {}),
      },
      contentBase64: (index === ids.length - 1
        ? Buffer.alloc(70 * 1024)
        : Buffer.from([0, index, 255])
      ).toString("base64"),
    }));
    try {
      for (const board of boards.toReversed()) {
        await stores.boards.register(board.board.id, board);
      }
      for (const subscription of subscriptions.toReversed()) {
        await stores.subscriptions.register(subscription.subscription.id, subscription);
      }
      const card = fixtureCard(0);
      card.metadata = {
        attachments: [
          ...attachments.toReversed().map((entry) => entry.attachment),
          { ...attachments[0]!.attachment, id: "metadata-without-blob" },
        ],
      };
      await stores.cards.register(card.id, persisted(card));
      for (const attachment of attachments.toReversed()) {
        await stores.attachments.register(attachment.attachment.id, attachment);
      }
      await stores.attachments.register("blob-without-metadata", {
        ...attachments[0]!,
        attachment: { ...attachments[0]!.attachment, id: "blob-without-metadata" },
      });
      await stores.close();
      stores = createKernelStores(dbPath);

      const timeOrder = [0, 2, 4, 6, 1, 3, 5, 7];
      for (const [collection, expected] of [
        [stores.boards, boards.map((value) => ({ key: value.board.id, value }))],
        [
          stores.subscriptions,
          timeOrder.map((index) => ({ key: ids[index], value: subscriptions[index] })),
        ],
        [
          stores.attachments,
          timeOrder.map((index) => ({ key: ids[index], value: attachments[index] })),
        ],
      ] as const) {
        const before = sqliteStatements.count;
        const entries = await collection.entries();
        expect(sqliteStatements.count - before).toBe(1);
        expect(entries).toEqual(expected);
        for (const { key, value } of entries) {
          await expect(collection.lookup(key)).resolves.toEqual(value);
        }
        await expect(collection.lookup("missing")).resolves.toBeUndefined();
      }
    } finally {
      await stores.close();
    }
  });
});

const workerModuleUrl = resolveRuntimeWorkerUrl(workboardSqliteBackendEntrypoint);

const WORKBOARD_CARD_CHILD_INDEXES = [
  ["workboard_card_events", "workboard_card_events_card_idx"],
  ["workboard_card_attempts", "workboard_card_attempts_card_idx"],
  ["workboard_card_comments", "workboard_card_comments_card_idx"],
  ["workboard_card_links", "workboard_card_links_card_idx"],
  ["workboard_card_proof", "workboard_card_proof_card_idx"],
  ["workboard_card_artifacts", "workboard_card_artifacts_card_idx"],
  ["workboard_card_notifications", "workboard_card_notifications_card_idx"],
  ["workboard_worker_logs", "workboard_worker_logs_card_idx"],
] as const;

async function reopen(dbPath: string) {
  const stores = createWorkboardSqliteStores({ dbPath, workerModuleUrl });
  await stores.ready;
  await stores.close();
}

async function legacyDatabase(dbPath: string) {
  await reopen(dbPath);
  fs.renameSync(dbPath, `${dbPath}.seed`);
  fs.copyFileSync(`${dbPath}.seed`, dbPath);
}

describe("Workboard SQLite schema admission", () => {
  test("uses a covering ID range and reads at most two keys for a card prefix", async () => {
    await using stores = openKernel();
    const { dbPath } = stores;
    for (const index of [10, 11, 12, 2]) {
      const card = fixtureCard(index);
      await stores.cards.register(card.id, persisted(card));
    }
    const start = sqliteStatements.executed.length;
    await expect(stores.cards.findCardIdsByPrefix("card-1")).resolves.toEqual([
      "card-10",
      "card-11",
    ]);
    const statements = sqliteStatements.executed.slice(start);
    expect(statements).toEqual([
      'select "id" from "workboard_cards" where "id" >= ? and "id" < ? order by "id" limit ?',
    ]);
    using db = new DatabaseSync(dbPath, { readOnly: true });
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all("card-1", "card-2", 2);
    expect(plan.map((row) => row.detail).join("\n")).toContain(
      "SEARCH workboard_cards USING COVERING INDEX",
    );
  });

  test("restores dropped card child indexes without changing the schema version", async () => {
    const dbPath = databasePath();
    await legacyDatabase(dbPath);
    let initialMigrationIds: Array<{ id: string }>;
    {
      using db = new DatabaseSync(dbPath);
      initialMigrationIds = db
        .prepare("SELECT id FROM workboard_schema_migrations ORDER BY id")
        .all() as Array<{ id: string }>;
      for (const [, index] of WORKBOARD_CARD_CHILD_INDEXES) {
        db.exec(`DROP INDEX ${index}`);
      }
    }

    await reopen(dbPath);
    using verified = new DatabaseSync(dbPath, { readOnly: true });
    const indexes = new Set(
      verified
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'index'")
        .all()
        .map((row) => row.name),
    );
    for (const [table, index] of WORKBOARD_CARD_CHILD_INDEXES) {
      expect(indexes).toContain(index);
      const plan = verified
        .prepare(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE card_id = ? ORDER BY ordinal ASC`)
        .all("card-1")
        .map((row) => row.detail)
        .join("\n");
      expect(plan).toContain(index);
      expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    }
    expect(
      verified.prepare("SELECT id FROM workboard_schema_migrations ORDER BY id").all(),
    ).toEqual(initialMigrationIds);
  });

  test("refuses offline database admission before a stopped release trial commits", async () => {
    const state = tempDirs.make("workboard-offline-trial-");
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const releases = path.join(state, "git-install", "releases");
    const dbPath = path.join(state, "plugins", "workboard", "workboard.sqlite");
    fs.mkdirSync(releases, { recursive: true });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    {
      using db = new DatabaseSync(dbPath);
      db.exec(WORKBOARD_SCHEMA_V4);
      db.exec("INSERT INTO workboard_schema_migrations VALUES ('schema-4', 1)");
    }
    const trialFile = path.join(releases, ".trial");
    const before = fs.readFileSync(dbPath);
    const slot = path.join(state, "git-install", "openclaw");
    const previous = path.resolve(import.meta.dirname, "../../..");
    const otherRelease = path.join(releases, "previous", "openclaw");
    const target = path.join(releases, "candidate", "openclaw");
    fs.mkdirSync(otherRelease, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(previous, slot, "junction");
    const receipt = {
      v: 2,
      runId: "test-run",
      target,
      previous,
      config: path.join(state, "owner.json"),
    };
    fs.writeFileSync(trialFile, JSON.stringify({ target, previous, pending: true }));
    await reopen(path.join(state, "legacy-pending.sqlite"));
    fs.writeFileSync(trialFile, JSON.stringify({ ...receipt, phase: "pending" }));
    await reopen(path.join(state, "before-switch.sqlite"));
    const expectBlocked = async () => {
      expect(() => createWorkboardSqliteKernel(dbPath)).toThrow(/trial/i);
      await expect(reopen(dbPath)).rejects.toThrow(/trial/i);
      expect(fs.readFileSync(dbPath)).toEqual(before);
    };
    fs.unlinkSync(slot);
    await expectBlocked();
    fs.symlinkSync(otherRelease, slot, "junction");
    fs.writeFileSync(
      trialFile,
      JSON.stringify({ ...receipt, previous: otherRelease, phase: "pending" }),
    );
    await expectBlocked();
    fs.unlinkSync(slot);
    fs.symlinkSync(target, slot, "junction");
    for (const phase of ["pending", "trial", "restoring"]) {
      fs.writeFileSync(trialFile, JSON.stringify({ ...receipt, phase }));
      await expectBlocked();
    }
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(state, "other"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(state, "other.json"));
    fs.writeFileSync(trialFile, JSON.stringify({ ...receipt, phase: "trial" }));
    await expectBlocked();
    fs.writeFileSync(trialFile, JSON.stringify({ ...receipt, phase: "committed" }));
    await reopen(dbPath);
    using upgraded = new DatabaseSync(dbPath, { readOnly: true });
    expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(5);
  });

  test("finds version 4 session links after a batched upgrade and reopen", async () => {
    const dbPath = databasePath();
    {
      using db = new DatabaseSync(dbPath);
      db.exec(WORKBOARD_SCHEMA_V4);
      db.exec(`INSERT INTO workboard_schema_migrations VALUES ('schema-4', 1);
        INSERT INTO workboard_cards (id,board_id,title,status,priority,position,created_at,updated_at,session_key,execution_session_key)
          VALUES ('c','ops','Card','done','normal',1,1,1,' Agent:Main:Key ','orphan');
        WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM history WHERE n<257)
          INSERT INTO workboard_card_events (id,card_id,ordinal,kind,at,session_key)
          SELECT printf('e%03d',n),'c',n,'created',1,'Agent:Main:catalog:Case'||n FROM history;`);
    }
    await reopen(dbPath);
    {
      using upgraded = new DatabaseSync(dbPath, { readOnly: true });
      expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(5);
    }
    const stores = createWorkboardSqliteStores({ dbPath, workerModuleUrl });
    try {
      const linked = async (sessionKey: string) =>
        (await stores.cards.entries({ kind: "session-links", sessionKey })).map(({ key }) => key);
      expect(await linked("agent:main:key")).toEqual(["c"]);
      expect(await linked("agent:main:catalog:Case257")).toEqual(["c"]);
      expect(await linked("agent:main:catalog:case257")).toEqual([]);
      expect(await linked("orphan")).toEqual([]);
    } finally {
      await stores.close();
    }
  });

  test("keeps a byte-backed board reference outside the matching text board on upgrade", async () => {
    const dbPath = databasePath();
    {
      using db = new DatabaseSync(dbPath);
      db.exec(WORKBOARD_SCHEMA_V4.replaceAll(") STRICT;", ");"));
      db.exec(`
        PRAGMA user_version = 2;
        INSERT INTO workboard_schema_migrations VALUES ('schema-2', 1);
        INSERT INTO workboard_boards (id, name, created_at, updated_at) VALUES ('ops', 'Ops', 1, 1);
        INSERT INTO workboard_cards (id, board_id, title, status, priority, position, created_at, updated_at)
        VALUES ('a', 'ops', 'Assigned', 'done', 'normal', 1, 1, 1),
               ('b', X'6F7073', 'Unassigned', 'done', 'normal', 2, 1, 1);
      `);
    }

    await expect(reopen(dbPath)).rejects.toThrow(/Failed migrating SQLite table workboard_cards/u);
    using original = new DatabaseSync(dbPath, { readOnly: true });
    expect(original.prepare("PRAGMA user_version").get()?.user_version).toBe(2);
    expect(original.prepare("SELECT id FROM workboard_schema_migrations").all()).toEqual([
      { id: "schema-2" },
    ]);
    expect(
      original.prepare("SELECT id FROM workboard_cards WHERE board_id = ?").all("ops"),
    ).toEqual([{ id: "a" }]);
    expect(
      original
        .prepare(
          "SELECT id, typeof(board_id) AS storage, hex(board_id) AS bytes FROM workboard_cards ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: "a", storage: "text", bytes: "6F7073" },
      { id: "b", storage: "blob", bytes: "6F7073" },
    ]);
  });

  test("migrates a version 2 workboard table to STRICT without losing rows", async () => {
    const dbPath = databasePath();
    await legacyDatabase(dbPath);
    {
      using legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        DROP TABLE workboard_boards;
        CREATE TABLE workboard_boards (
          id TEXT PRIMARY KEY, name TEXT, description TEXT, icon TEXT, color TEXT,
          default_workspace_json TEXT, orchestration_json TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER
        );
        INSERT INTO workboard_boards (id, name, created_at, updated_at)
        VALUES ('legacy', 'Legacy board', 1, 2);
        DELETE FROM workboard_schema_migrations;
        INSERT OR IGNORE INTO workboard_schema_migrations (id, applied_at)
        VALUES ('schema-2', 1);
      `);
    }

    const migratedStores = createWorkboardSqliteStores({ dbPath, workerModuleUrl });
    try {
      await expect(migratedStores.boards.lookup("legacy")).resolves.toMatchObject({
        board: { id: "legacy", name: "Legacy board" },
      });
    } finally {
      await migratedStores.close();
    }
    using migrated = new DatabaseSync(dbPath, { readOnly: true });
    expect(
      migrated
        .prepare("SELECT strict FROM pragma_table_list WHERE name = 'workboard_boards'")
        .get(),
    ).toEqual({ strict: 1 });
    expect(
      migrated
        .prepare("SELECT 1 AS found FROM workboard_schema_migrations WHERE id = 'schema-4'")
        .get(),
    ).toEqual({ found: 1 });
  });
});
