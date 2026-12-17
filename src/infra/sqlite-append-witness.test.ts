import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import {
  SR01_HEADER,
  SR01_SLOTS,
  SR01_STRIDE,
  sr01AfterGrant,
  sr01BindAppend,
  sr01Enter,
  sr01ReturnContinuation,
  sr01ToolReturn,
  sr01Read,
  sr01Row,
  sr01SubscribeHost,
  type SR01Bus,
} from "./sqlite-append-witness.js";
import { sqliteMaintenanceFixture, thrownBy } from "./sqlite-maintenance-fixture.test-support.js";
import { runSqliteImmediateTransactionSync as transaction } from "./sqlite-transaction.js";

const resources = sqliteMaintenanceFixture();
const label = { operationLabel: "session.actor.appendToolResult" };
function fixture() {
  const plan = {
    attempt: "F",
    session: "S",
    call: "call_fixture|fc_item_1",
    account: "default",
    room: "fixture",
    nonce: "syntheticNonce",
    mainFile: "1:2",
  };
  const bus: SR01Bus = {
    plan,
    data: new SharedArrayBuffer(4 * SR01_HEADER + SR01_STRIDE * SR01_SLOTS),
  };
  const host = sr01SubscribeHost(bus);
  resources.retain(host);
  const W = randomUUID(),
    M = randomUUID(),
    E = "event-1",
    gen = randomUUID();
  const message = {
    role: "toolResult",
    toolName: "message",
    toolCallId: plan.call,
    isError: false,
    __openclaw: { runId: "run-F" },
    details: {
      message: {
        id: M,
        direction: "outbound",
        accountId: plan.account,
        conversation: { kind: "channel", id: plan.room },
        text: plan.nonce,
      },
    },
  };
  sr01ToolReturn(message, () => ({ session: plan.session, run: "run-F" }));
  const observed = sr01ReturnContinuation(
    message,
    "run-F",
  )?.(() =>
    sr01BindAppend(plan.session, { type: "message", id: E }, message, W, JSON.stringify(message)),
  );
  const wire = JSON.stringify(message);
  const owner: {
    databaseIdentity?: { key: string };
    executionAuthority?: { physicalIdentity: string; incarnation: string };
  } = {};
  expect(observed).toBeTypeOf("function");
  const leave = sr01Enter(
    { bus, source: randomUUID() },
    {
      type: "session.actor.appendToolResult",
      input: {
        commandId: W,
        target: { database: { kind: "file", physicalIdentity: plan.mainFile } },
        append: {
          kind: "metadata",
          input: {
            scope: { sessionId: plan.session },
            event: { id: E, type: "message" },
            message: { messageJson: wire },
          },
        },
      },
    },
    1,
    2,
    owner,
  );
  resources.retain(leave);
  const db = resources.open();
  const attach = (variant: "valid" | "file" | "generation" | "owner" = "valid") => {
    owner.databaseIdentity = { key: "file:" + plan.mainFile };
    sr01AfterGrant(db, label.operationLabel, () => ({
      owner: variant === "owner" ? { ...owner } : owner,
      opened: { identity: variant === "file" ? "9:99" : plan.mainFile, incarnation: gen },
      granted: {
        physicalIdentity: plan.mainFile,
        incarnation: variant === "generation" ? randomUUID() : gen,
      },
    }));
  };
  const rows = () =>
    Array.from({ length: SR01_SLOTS }, (_, i) => sr01Read(bus, i)).filter((r) => r !== undefined);
  return { db, attach, rows, E, plan, bus };
}
it.each(["valid", "file", "generation", "owner", "no-grant", "dropped"] as const)(
  "does not treat provisional decode as admission: %s",
  (variant) => {
    const { db, attach, rows, bus } = fixture();
    expect(rows().find((r) => r.kind === "decoded")).toMatchObject({
      optionalIdentityAtDecode: "absent",
    });
    expect(rows().some((r) => r.kind === "admitted")).toBe(false);
    const sentinel = new Error("denied");
    const run = () =>
      transaction(
        db,
        () => {
          if (variant === "no-grant") throw sentinel;
          if (variant === "dropped") Atomics.store(new Int32Array(bus.data), 0, SR01_SLOTS);
          attach(variant === "dropped" ? "valid" : variant);
          return 17;
        },
        label,
      );
    if (variant === "no-grant") expect(thrownBy(run)).toBe(sentinel);
    else expect(run()).toBe(17);
    expect(rows().some((r) => r.kind === "admitted")).toBe(variant === "valid");
    expect(rows().some((r) => r.kind === "native-enter")).toBe(variant === "valid");
    if (["file", "generation", "owner", "dropped"].includes(variant))
      expect(Atomics.load(new Int32Array(bus.data), 1)).toBe(1);
  },
);
it("disabled grant observation does not look up identity", () => {
  const read = vi.fn(() => {
    throw new Error("identity lookup");
  });
  sr01AfterGrant({}, label.operationLabel, read);
  expect(read).not.toHaveBeenCalled();
});
it("does not convert released savepoints into independent commits", () => {
  const { db, attach, rows } = fixture();
  expect(
    transaction(
      db,
      () => {
        attach();
        return transaction(db, () => 13);
      },
      label,
    ),
  ).toBe(13);
  const end = rows().filter((r) => r.kind === "native-leave" && r.op === "commit");
  expect(end).toHaveLength(1);
  expect(end[0]).toMatchObject({
    result: "ok",
    transaction: rows().find((r) => r.kind === "outer")?.transaction,
  });
});
it("keeps the statement's exact error and numeric code through outer rollback", () => {
  const { db, attach, rows, plan, E } = fixture();
  db.exec(
    "CREATE TABLE transcript_events(id INTEGER PRIMARY KEY); INSERT INTO transcript_events VALUES (1)",
  );
  const insert = getNodeSqliteKysely<{ transcript_events: { id: number } }>(db)
    .insertInto("transcript_events")
    .values({ id: 1 });
  let native: unknown;
  const thrown = thrownBy(() =>
    transaction(
      db,
      () => {
        attach();
        const leave = sr01Row(db, plan.session, E);
        try {
          executeSqliteQuerySync(db, insert);
        } catch (e) {
          native = e;
          throw e;
        } finally {
          leave?.();
        }
      },
      label,
    ),
  );
  expect(thrown).toBe(native);
  const error = rows().find((r) => r.kind === "native-leave" && r.op === "insert-run");
  expect(error).toMatchObject({ result: "threw", errcode: expect.any(Number) });
  expect(native).toMatchObject({ errcode: error?.errcode });
  expect(rows()).toContainEqual(
    expect.objectContaining({
      kind: "outer-recovery",
      outcome: "rollback",
      transaction: error?.transaction,
    }),
  );
  expect(rows().some((r) => r.op === "commit")).toBe(false);
});
it("separates a failed native COMMIT from successful statement execution and subsequent rollback", () => {
  const { db, attach, rows } = fixture();
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE a(id INTEGER PRIMARY KEY); " +
      "CREATE TABLE b(id INTEGER REFERENCES a(id) DEFERRABLE INITIALLY DEFERRED)",
  );
  const thrown = thrownBy(() =>
    transaction(
      db,
      () => {
        attach();
        db.prepare("INSERT INTO b VALUES (?)").run(7);
      },
      label,
    ),
  );
  const step = rows().find((r) => r.kind === "native-leave" && r.op === "commit");
  expect(step).toMatchObject({ result: "threw", errcode: expect.any(Number) });
  expect(thrown).toMatchObject({ errcode: step?.errcode });
  expect(rows()).toContainEqual(
    expect.objectContaining({
      kind: "outer-recovery",
      transaction: step?.transaction,
      outcome: "rollback",
    }),
  );
  expect(db.prepare("SELECT * FROM b").all()).toEqual([]);
});
