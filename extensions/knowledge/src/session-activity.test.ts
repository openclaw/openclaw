import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { contract } from "./contract.js";
import { SqliteIdentityStore } from "./identity-store.js";
import type { LoadedRecord } from "./model.js";
import { createKnowledgeService } from "./service.js";
import {
  appendActivity,
  sessionActivity,
  returnedRecords,
  type ActivityOutput,
} from "./session-activity.js";
import { KnowledgeStorage } from "./storage.js";
import {
  hostApi,
  toolContext,
  operatorContext,
  createVault,
  plainAccess,
  useTestTempDirs,
} from "./test-support.js";

const tempDirs = useTestTempDirs();

const origin = (sessionId = "incarnation-a", toolCallId = randomUUID()) => ({
  sessionKey: "agent:main:activity",
  sessionId,
  toolCallId,
  operation: "save",
  at: new Date().toISOString(),
});
const context = (api: any, o = origin()) => ({
  ...toolContext(api),
  toolCallId: o.toolCallId,
  tool: { ...toolContext(api).tool, sessionKey: o.sessionKey, sessionId: o.sessionId },
});

it("session reads and writes survive service reload; retries, inspector reads, resets and agents stay separate", async () => {
  const dir = tempDirs.make("knowledge-activity-");
  const { api } = hostApi(dir, {
    agents: ["main", "other"],
    policy: { operatorRead: true, writesEnabled: true },
  });
  let service = createKnowledgeService(api);
  const o = origin(),
    ctx = context(api, o),
    op = operatorContext(api);
  const input = {
    requestId: randomUUID(),
    title: "Session panel proof",
    type: "note",
    body: "A useful page.",
  };
  const receipt = await service.save_page(input, ctx);
  await service.save_page(input, context(api));
  await service.record_detail({ id: receipt.id }, context(api));
  await service.grep({ query: "panel" }, context(api));
  await service.record_detail({ id: receipt.id }, op);
  const query = { sessionKey: o.sessionKey, sessionId: o.sessionId };
  const result = await service.session_activity(query, op);
  expect(Check(contract.operations.session_activity.output, result)).toBeTruthy();
  expect(result.items.map((x) => x.action)).toStrictEqual(["read", "read", "write"]);
  expect(result.items.map((x) => x.operation)).toStrictEqual(["search", "record", "save"]);
  expect(result.items.at(-1)!.toolCallId).toBe(o.toolCallId);
  service = createKnowledgeService(api);
  expect((await service.session_activity(query, op)).items.length).toBe(3);
  expect((await service.session_activity({ ...query, sessionId: "reset" }, op)).items.length).toBe(
    0,
  );
  expect(
    (await service.session_activity({ ...query, sessionKey: "other-session" }, op)).items.length,
  ).toBe(0);
  expect(
    (
      (await service.agent_query(
        { agent: "other", operation: "session_activity", input: query },
        op,
      )) as ActivityOutput
    ).items.length,
  ).toBe(0);
  await expect(service.session_activity(query, ctx)).rejects.toThrow(/operator/);
  await expect(service.session_activity(query, operatorContext(api, []))).rejects.toThrow(
    /authority/,
  );
  const page = await service.session_activity({ ...query, limit: 1 }, op);
  const older = await service.session_activity(
    { ...query, limit: 1, upper: page.upper, before: page.nextBefore! },
    op,
  );
  expect(page.items[0]!.sequence > older.items[0]!.sequence).toBeTruthy();
  expect((await service.session_activity({ ...query, filter: "write" }, op)).items.length).toBe(1);
  const record = await service.record_detail({ id: receipt.id }, op);
  await service.withdraw(
    {
      requestId: randomUUID(),
      id: receipt.id,
      expectedRevision: record.record!.revision,
      expectedHash: record.record!.hash,
      reason: "Testing current eligibility",
    },
    ctx,
  );
  expect(
    (await service.session_activity(query, op)).items.length,
    "Withdrawn content is not exposed in session activity",
  ).toBe(0);
});

it("accepted write captures original session before recovery, and commits exactly once", async () => {
  const dir = tempDirs.make("knowledge-activity-recovery-");
  const { config } = await createVault(dir);
  const o = origin();
  const access = { ...plainAccess(), activity: o };
  let fail = true;
  const storage = new KnowledgeStorage(config, undefined, (stage) => {
    if (stage === "after-accept" && fail) {
      fail = false;
      throw new Error("interrupted");
    }
  });
  const input = {
    requestId: randomUUID(),
    title: "Recovered write",
    type: "note",
    body: "Survives interruption.",
  };
  await expect(storage.save(input, access, "agent")).rejects.toThrow(/interrupted/);
  const recovered = new KnowledgeStorage(config);
  recovered.resume({ ...plainAccess(), activity: origin("different-session") }, input.requestId);
  recovered.resume(plainAccess(), input.requestId);
  const rows = await recovered.sessionActivity(
    { sessionKey: o.sessionKey, sessionId: o.sessionId },
    plainAccess(),
  );
  expect(rows.items.length).toBe(1);
  expect(rows.items[0]!.toolCallId).toBe(o.toolCallId);
  expect(
    (
      await recovered.sessionActivity(
        { sessionKey: o.sessionKey, sessionId: "different-session" },
        plainAccess(),
      )
    ).items.length,
  ).toBe(0);
});

it("activity filters current eligibility before pagination and keeps partitions isolated", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE session_activity (sequence INTEGER PRIMARY KEY, scope TEXT, agent_id TEXT,
      session_key TEXT, session_id TEXT, call_id TEXT, operation TEXT, action TEXT, at TEXT, record_id TEXT,
      revision INTEGER, UNIQUE(scope,agent_id,session_id,call_id,operation,action,record_id,revision))`);
    const active = [
      { id: "a", title: "Visible", kind: "page", type: "note", revision: 1 },
    ] as LoadedRecord[];
    const o = origin();
    for (let i = 0; i < 205; i++) {
      appendActivity(db, "private", "main", { ...o, toolCallId: String(i) }, "read", [
        { id: i === 0 || i === 204 ? "a" : "hidden", revision: 1 },
      ]);
    }
    appendActivity(db, "conversations/other", "main", o, "write", active);
    appendActivity(db, "private", "other", o, "write", active);
    const query = { sessionKey: o.sessionKey, sessionId: o.sessionId, limit: 1 };
    const first = sessionActivity(db, "private", "main", active, query);
    expect(first.items.length).toBe(1);
    expect(first.nextBefore).toBeTruthy();
    const second = sessionActivity(db, "private", "main", active, {
      ...query,
      before: first.nextBefore!,
      upper: first.upper,
    });
    expect(second.items.length).toBe(1);
    expect(second.nextBefore).toBe(null);
    expect(sessionActivity(db, "private", "main", [], query).items.length).toBe(0);
  } finally {
    db.close();
  }
});

it("session activity titles truncate without leaving a lone surrogate half", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE session_activity (sequence INTEGER PRIMARY KEY, scope TEXT, agent_id TEXT,
      session_key TEXT, session_id TEXT, call_id TEXT, operation TEXT, action TEXT, at TEXT, record_id TEXT,
      revision INTEGER, UNIQUE(scope,agent_id,session_id,call_id,operation,action,record_id,revision))`);
    const boundaryTitle = `${"A".repeat(199)}😀`;
    const active = [
      { id: "a", title: boundaryTitle, kind: "page", type: "note", revision: 1 },
    ] as LoadedRecord[];
    const o = origin();
    appendActivity(db, "private", "main", o, "write", active);
    const out = sessionActivity(db, "private", "main", active, {
      sessionKey: o.sessionKey,
      sessionId: o.sessionId,
    });
    expect(out.items[0]!.title).toBe("A".repeat(199));
  } finally {
    db.close();
  }
});

it("records all hits from one search in one transaction and keeps retries idempotent", async () => {
  const { config } = await createVault(tempDirs.make("knowledge-search-activity-"));
  const store = new SqliteIdentityStore(config.statePath);
  const storage = new KnowledgeStorage(config, store);
  const access = { ...plainAccess(), activity: origin() };
  const hits = [
    { id: "first", revision: 1 },
    { id: "second", revision: 2 },
  ];
  const search = () => storage.trackRead(access, "search", () => ({ hits }));
  const recorded = () =>
    store.withDatabase((db) =>
      db.prepare("SELECT record_id AS id,revision FROM session_activity ORDER BY sequence").all(),
    );
  store.withDatabase((db) =>
    db.exec(`CREATE TRIGGER interrupt_search BEFORE INSERT ON session_activity
      WHEN NEW.record_id='second' BEGIN SELECT RAISE(ABORT,'interrupted'); END`),
  );
  expect(await search()).toEqual({ hits });
  expect(recorded()).toEqual([]);
  store.withDatabase((db) => db.exec("DROP TRIGGER interrupt_search"));
  await search();
  await search();
  expect(recorded()).toEqual(hits);
});

it("read recording failure does not fail a successful read; revoked authority still fails delivery", async () => {
  const dir = tempDirs.make("knowledge-activity-failure-");
  const { config } = await createVault(dir);
  class FullDiskStore extends SqliteIdentityStore {
    override withDatabase(): never {
      throw new Error("disk full");
    }
  }
  const storage = new KnowledgeStorage(config, new FullDiskStore(config.statePath));
  const value = { record: { id: "a", revision: 1 } };
  expect(
    await storage.trackRead({ ...plainAccess(), activity: origin() }, "record", () => value),
  ).toStrictEqual(value);
  await expect(
    storage.trackRead(
      {
        ...plainAccess(),
        activity: origin(),
        assertCurrent() {
          throw new Error("revoked");
        },
      },
      "record",
      () => value,
    ),
  ).rejects.toThrow(/revoked/);
  expect(returnedRecords({ body: '{"id":"bogus","revision":1}', record: null })).toStrictEqual([]);
});
