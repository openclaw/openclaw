import { once } from "node:events";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { MessagePort, Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { hasSqliteWorkerOutcomeUnknown } from "../sqlite-worker-contract.js";
import { queryBackendWorking } from "./backend-activity.js";
import { PostgresSyncConnection } from "./connection.js";
import { usePostgresTestHarness } from "./postgres.test-support.js";
import type { BridgeRequest } from "./protocol.js";

const harness = usePostgresTestHarness("blackhole");

describe.skipIf(!harness.connection)("PostgreSQL silent transport loss", () => {
  it("names an idle probe even when the target backend is gone", async () => {
    const probe = harness.client;
    await probe.query("BEGIN");
    try {
      for (const name of ["", "ops-maint"]) {
        await probe.query("SELECT set_config('application_name', $1, true)", [name]);
        expect(await queryBackendWorking(probe, 0, "agent")).toBe(false);
        expect((await probe.query("SHOW application_name")).rows).toEqual([
          { application_name: name || `openclaw:agent:${process.pid}` },
        ]);
      }
    } finally {
      await probe.query("ROLLBACK");
    }
  });

  it.each([
    { mode: "commit", label: "commit connection" },
    { mode: "stalled", label: "commit connection behind a stalled status check" },
    { mode: "rejected", label: "commit connection whose status check is rejected at startup" },
    { mode: "unreadable", label: "commit connection whose status check cannot start" },
    { mode: "idle", label: "idle connection" },
  ])(
    "isolates a silent $label without replaying writes",
    async ({ mode }) => {
      const schema = `${harness.prefix}_${mode}`;
      const target = new URL(harness.connection!);
      const directory = harness.directories.make("pg-blackhole-");
      const signal = new SharedArrayBuffer(12);
      const proxyState = new Int32Array(signal);
      const proxy = new Worker(
        `const net = require("node:net");
       const { parentPort, workerData } = require("node:worker_threads");
       const dropped = new Int32Array(workerData.signal);
       let accepted = 0;
       const server = net.createServer({ allowHalfOpen: true }, (downstream) => {
         const original = accepted++ === 0;
         if (!original && workerData.stall) {
           Atomics.add(dropped, 1, 1);
           Atomics.add(dropped, 2, 1);
           if (workerData.stall === "rejected") {
             const fields = Buffer.from("SFATAL\0C28000\0Mrejected\0\0");
             const header = Buffer.alloc(5);
             header.write("E");
             header.writeUInt32BE(fields.length + 4, 1);
             downstream.once("data", () => downstream.write(Buffer.concat([header, fields])));
           }
           downstream.on("close", () => Atomics.sub(dropped, 1, 1));
           downstream.on("error", () => downstream.destroy());
           downstream.on("end", () => setTimeout(() => downstream.write(Buffer.from([0])), 100));
           return void downstream.resume();
         }
         const upstream = net.connect(workerData.target);
         downstream.on("data", (bytes) => upstream.write(bytes));
         upstream.on("data", (bytes) => {
           if (!original || !Atomics.load(dropped, 0)) downstream.write(bytes);
         });
         downstream.on("error", () => upstream.destroy());
         upstream.on("error", () => downstream.destroy());
         downstream.on("close", () => upstream.destroy());
         upstream.on("close", () => downstream.destroy());
       });
       server.listen(workerData.path, () => parentPort.postMessage("ready"));`,
        {
          eval: true,
          workerData: {
            signal,
            stall: mode === "stalled" || mode === "rejected" ? mode : false,
            path: `${directory}/.s.PGSQL.5432`,
            target: target.searchParams.get("host")?.startsWith("/")
              ? { path: `${target.searchParams.get("host")}/.s.PGSQL.${target.port || 5432}` }
              : { host: target.hostname, port: Number(target.port || 5432) },
          },
        },
      );
      const anchor = new DatabaseSync(":memory:");
      const opened: PostgresSyncConnection[] = [];
      const run = withEngineStoreAdmission;
      const open = (connection: string, statementTimeoutMs?: number) => {
        const db = run(
          () =>
            new PostgresSyncConnection(connection, schema, anchor, schema, {
              statementTimeoutMs,
            }),
        );
        opened.push(db);
        return db;
      };
      try {
        await once(proxy, "message");
        await harness.client.query(`CREATE SCHEMA "${schema}"`);
        target.hostname = "";
        target.port = "5432";
        target.searchParams.set("host", directory);
        const rootCert = `${directory}/root.crt`;
        if (mode === "unreadable") {
          fs.writeFileSync(rootCert, "");
          target.searchParams.set("sslmode", "disable");
          target.searchParams.set("sslrootcert", rootCert);
        }
        const writer = open(target.href, 1000);
        const peers = Array.from({ length: 4 }, () => open(harness.connection!));
        const peerPids = peers.map((db) =>
          run(() => db.query("SELECT pg_backend_pid() AS pid").rows),
        );
        run(() => {
          writer.exec("CREATE TABLE entries (id integer)");
          writer.exec(
            mode !== "idle"
              ? "BEGIN; INSERT INTO entries VALUES (7)"
              : "INSERT INTO entries VALUES (7)",
          );
        });
        if (mode === "unreadable") {
          fs.rmSync(rootCert);
        }
        Atomics.store(proxyState, 0, 1);
        using clock = vi.spyOn(Date, "now");
        clock.mockReturnValue(Date.now() + 60_000);
        // oxlint-disable-next-line typescript/unbound-method
        const post = MessagePort.prototype.postMessage;
        using grace = vi.spyOn(MessagePort.prototype, "postMessage");
        grace.mockImplementation(function (this: MessagePort, ...args) {
          const request = args[0] as Partial<BridgeRequest> | undefined;
          if (request?.operation === "query") {
            args[0] = { ...request, busyServerGraceMs: 300_000 };
          }
          return Reflect.apply(post, this, args);
        });
        const started = performance.now();
        let failure: unknown;
        try {
          if (mode !== "idle") {
            run(() => writer.exec("COMMIT"));
          } else {
            expect(run(() => writer.query("SELECT id FROM entries").rows)).toEqual([{ id: 7 }]);
          }
        } catch (error) {
          failure = error;
        }
        if (mode !== "idle") {
          expect(hasSqliteWorkerOutcomeUnknown(failure)).toBe(true);
          expect(writer.isOpen).toBe(false);
        } else {
          expect(failure).toBeUndefined();
          expect(writer.isOpen).toBe(true);
        }
        expect(performance.now() - started).toBeLessThan(mode === "stalled" ? 30_000 : 20_000);
        const closeBy = performance.now() + 2_000;
        while (Atomics.load(proxyState, 1) > 0 && performance.now() < closeBy) {
          await new Promise((resolve) => {
            setTimeout(resolve, 50);
          });
        }
        expect(Atomics.load(proxyState, 1)).toBe(0);
        if (mode === "stalled" || mode === "rejected") {
          expect(Atomics.load(proxyState, 2)).toBeGreaterThan(0);
        }
        expect(
          peers.map((db) => run(() => db.query("SELECT pg_backend_pid() AS pid").rows)),
        ).toEqual(peerPids);
        expect((await harness.client.query(`SELECT id FROM "${schema}".entries`)).rows).toEqual([
          { id: 7 },
        ]);
        if (mode !== "idle") {
          expect(() => run(() => writer.exec("COMMIT"))).toThrow("outcome unknown");
        }
      } finally {
        for (const db of opened) {
          try {
            run(() => db.close());
          } catch {}
        }
        anchor.close();
        await proxy.terminate();
      }
    },
    150_000,
  );

  it("keeps waiting at the cutoff for a commit the server is still completing", async () => {
    const schema = `${harness.prefix}_slow_commit`;
    await harness.client.query(`CREATE SCHEMA "${schema}";
      CREATE TABLE "${schema}".entries (id integer);
      CREATE FUNCTION "${schema}".slow_commit() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN PERFORM pg_sleep(5); RETURN NULL; END $$;
      CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON "${schema}".entries
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "${schema}".slow_commit()`);
    const anchor = new DatabaseSync(":memory:");
    const db = withEngineStoreAdmission(
      () => new PostgresSyncConnection(harness.connection!, schema, anchor, schema),
    );
    const now = performance.now.bind(performance);
    let skippedMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now() + skippedMs);
    // oxlint-disable-next-line typescript/unbound-method
    const post = MessagePort.prototype.postMessage;
    vi.spyOn(MessagePort.prototype, "postMessage").mockImplementation(function (
      this: MessagePort,
      ...args
    ) {
      const request = args[0] as Partial<BridgeRequest> | undefined;
      if (request?.operation === "query" && request.sql === "COMMIT") {
        args[0] = { ...request, deadlineMs: 21_000, busyServerGraceMs: 30_000 };
        skippedMs = 117_000;
      }
      return Reflect.apply(post, this, args);
    });
    try {
      withEngineStoreAdmission(() => {
        db.exec("BEGIN; INSERT INTO entries VALUES (7)");
        db.exec("COMMIT");
      });
      expect(db.isOpen).toBe(true);
      expect((await harness.client.query(`SELECT id FROM "${schema}".entries`)).rows).toEqual([
        { id: 7 },
      ]);
    } finally {
      vi.restoreAllMocks();
      withEngineStoreAdmission(() => db.close());
      anchor.close();
    }
  }, 60_000);

  it("keeps a statement running until shortly before a longer request deadline", async () => {
    const schema = `${harness.prefix}_deadline`;
    await harness.client.query(`CREATE SCHEMA "${schema}"`);
    const anchor = new DatabaseSync(":memory:");
    const db = withEngineStoreAdmission(
      () =>
        new PostgresSyncConnection(harness.connection!, schema, anchor, schema, {
          statementTimeoutMs: 1000,
        }),
    );
    // oxlint-disable-next-line typescript/unbound-method
    const post = MessagePort.prototype.postMessage;
    vi.spyOn(MessagePort.prototype, "postMessage").mockImplementation(function (
      this: MessagePort,
      ...args
    ) {
      const request = args[0] as Partial<BridgeRequest> | undefined;
      if (request?.operation === "query") {
        args[0] = { ...request, deadlineMs: 45_000 };
      }
      return Reflect.apply(post, this, args);
    });
    try {
      withEngineStoreAdmission(() => {
        db.exec("BEGIN; SET LOCAL statement_timeout = '1h'");
        expect(db.query("SELECT 7 AS value FROM pg_sleep(12)").rows).toEqual([{ value: 7 }]);
        db.exec("COMMIT");
      });
    } finally {
      vi.restoreAllMocks();
      withEngineStoreAdmission(() => db.close());
      anchor.close();
    }
  }, 60_000);
});
