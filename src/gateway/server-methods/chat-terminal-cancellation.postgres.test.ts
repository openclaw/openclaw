import "../../test-utils/prepare-compiled-subprocesses.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import * as entryOwner from "../../config/sessions/session-accessor.sqlite-entry.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { resetDatabaseEngineSelectionForTest } from "../../infra/database-engine/context.test-support.js";
import { dropPostgresTestSchemas } from "../../infra/postgres-sync/schema-cleanup.test-support.js";
import type { SqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-admission.js";
import * as workerStore from "../../infra/sqlite-worker-store.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { isAgentDatabaseClosing } from "../../state/openclaw-agent-db-resources.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { captureOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";
import { agentDatabaseWriteAdmissionState } from "../../state/openclaw-agent-write-admission-state.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { captureEnv } from "../../test-utils/env.js";
import { closeProvider, listenProvider } from "../gateway-provider-fixture.test-support.js";
import { startGatewayWithClient, disconnectGatewayClient } from "../test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "../test-openai-responses-model.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connectionString = typeof configured === "string" ? configured : undefined;

it
  .skipIf(!connectionString)
  .for([
    "disjoint",
    "same-session",
    "maintenance",
    "rollback",
    "preview-decode",
    "preview-cache",
    "stale-run",
    "stale-source",
    "unconfirmed",
    "stale-generation",
    "close",
    "drain",
  ] as const)(
  "settles an exact RPC cancellation on its owned PostgreSQL generation: %s",
  { timeout: 120_000 },
  async (mode, { signal, annotate }) => {
    await using cleanup = new AsyncDisposableStack();
    const prefix = "terminal_" + randomUUID().replaceAll("-", "").slice(0, 12);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-stop-"));
    cleanup.defer(() => fs.rm(root, { force: true, recursive: true }));
    const env = {
      HOME: root,
      OPENCLAW_HOME: root,
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_CONFIG_PATH: path.join(root, "config.json"),
      OPENCLAW_CANCEL_TEST_DSN: connectionString!,
    };
    const old = captureEnv(Object.keys(env));
    cleanup.defer(() => old.restore());
    Object.assign(process.env, env);
    cleanup.defer(() => resetDatabaseEngineSelectionForTest());
    const control = new Client({ connectionString });
    await control.connect();
    cleanup.defer(async () => {
      try {
        await dropPostgresTestSchemas(control, prefix);
      } finally {
        await control.end();
      }
    });
    const observe = async <T>(read: (client: Client) => Promise<T>) => {
      const c = new Client({ connectionString });
      await c.connect();
      try {
        return await read(c);
      } finally {
        await c.end();
      }
    };
    const incoming = createDeferred(),
      closed = createDeferred();
    const provider = createServer((req, res) => {
      req.resume();
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": pending\n\n");
      incoming.resolve();
      res.once("close", () => {
        if (!res.writableFinished) {
          closed.resolve();
        }
      });
    });
    const model = buildMockOpenAiResponsesProvider(await listenProvider(provider));
    cleanup.defer(() => closeProvider(provider));
    const target = "agent:main:terminal-save",
      other = "agent:main:other",
      runId = randomUUID(),
      abort = createDeferred(),
      entered = createDeferred(),
      committed: string[] = [],
      events: string[] = [];
    let armPreviewFailure: (() => Promise<void>) | undefined;
    let previewFaultArmed = false;
    const terminalScope = new AsyncLocalStorage<boolean>();
    const initial = entryOwner.applySessionEntryTargetOperation;
    using entryProbe = vi
      .spyOn(entryOwner, "applySessionEntryTargetOperation")
      .mockImplementation(async (scope, op, opts) => {
        if (
          op.kind !== "lifecycle" ||
          op.lifecycle.event.runId !== runId ||
          op.lifecycle.event.data?.aborted !== true
        ) {
          return initial(scope, op, opts);
        }
        const phase = String(op.lifecycle.event.data.phase);
        events.push(phase);
        if (phase === "end" && armPreviewFailure && !previewFaultArmed) {
          await armPreviewFailure();
          previewFaultArmed = true;
        }
        entered.resolve();
        const nextScope =
          mode === "stale-source" && phase === "end" && scope.readSource
            ? { ...scope, readSource: { ...scope.readSource, databaseBirthtime: "foreign" } }
            : scope;
        if (mode === "stale-generation" && phase === "end") {
          rotateAgentEventLifecycleGeneration();
        }
        if (mode === "stale-run" && phase === "end") {
          await entryOwner.patchSessionEntryCore(
            { agentId: "main", sessionKey: target, storePath: scope.storePath },
            () => ({ lifecycleRunId: "successor", activeWriterRunId: "successor" }),
          );
        }
        return terminalScope.run(phase === "end", () =>
          initial(nextScope, op, {
            ...opts,
            onCommitted(entry, ...rest) {
              if (entry.status === "killed" && entry.lastRunId) {
                committed.push(entry.lastRunId);
              }
              opts?.onCommitted?.(entry, ...rest);
            },
          }),
        );
      });
    let unknowns = 0;
    const lost = createDeferred(),
      reportLoss = createDeferred();
    const runOperation = workerStore.runSqliteWorkerStoreOperation;
    using settlementProbe = vi
      .spyOn(workerStore, "runSqliteWorkerStoreOperation")
      .mockImplementation((store, work, state, assertCurrent, factory) =>
        runOperation(
          store,
          work,
          state,
          assertCurrent,
          mode === "unconfirmed" && terminalScope.getStore() && factory
            ? (retained) => {
                const bound: { admission?: SqliteWorkerOperationAdmission } = {};
                const result = factory({
                  ...retained,
                  settled: retained.settled.then(async (outcome) => {
                    const facts = bound.admission?.committed?.facts;
                    if (
                      outcome.kind !== "completed" ||
                      !isRecord(facts) ||
                      facts.kind !== "session-entry-patch-committed"
                    ) {
                      return outcome;
                    }
                    unknowns++;
                    lost.resolve();
                    await reportLoss.promise;
                    return {
                      kind: "unknown" as const,
                      error: new Error("test: native settlement unconfirmed"),
                    };
                  }),
                });
                bound.admission = result.admission;
                return result;
              }
            : factory,
        ),
      );
    void entryProbe;
    void settlementProbe;
    const gw = await startGatewayWithClient({
      token: randomUUID(),
      scopes: ["operator.read", "operator.write", "operator.admin"],
      configPath: env.OPENCLAW_CONFIG_PATH,
      connectSignal: signal,
      cfg: {
        database: {
          engine: "postgres",
          postgres: {
            connection: { source: "env", provider: "default", id: "OPENCLAW_CANCEL_TEST_DSN" },
            schemaPrefix: prefix,
          },
        },
        agents: {
          defaults: {
            workspace: root,
            skipBootstrap: true,
            model: { primary: model.modelRef },
            models: { [model.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } } },
          },
          entries: { main: {} },
        },
        models: { mode: "replace", providers: { [model.providerId]: model.config } },
        gateway: { mode: "local" },
        browser: { enabled: false },
        cron: { enabled: false },
      },
      onEvent(evt) {
        const payload = evt.payload;
        if (
          evt.event === "chat" &&
          payload &&
          typeof payload === "object" &&
          "runId" in payload &&
          payload.runId === runId &&
          "sessionKey" in payload &&
          payload.sessionKey === target &&
          "state" in payload &&
          payload.state === "aborted"
        ) {
          abort.resolve();
        }
      },
    });
    cleanup.defer(async () => {
      try {
        await disconnectGatewayClient(gw.client);
      } finally {
        await gw.server.close();
      }
    });
    await gw.server.startupSettled;
    const rpc = <T>(method: string, params: object) =>
      gw.client.request<T>(method, params, { timeoutMs: 30_000 });
    const a = (
      await rpc<{ sessionId: string }>("sessions.create", { key: target, agentId: "main" })
    ).sessionId;
    const b = (await rpc<{ sessionId: string }>("sessions.create", { key: other, agentId: "main" }))
      .sessionId;
    expect(a).not.toBe(b);
    const schemas = (
      await control.query<{ table_schema: string }>(
        "SELECT table_schema FROM information_schema.tables WHERE table_name='session_nodes' AND starts_with(table_schema,$1)",
        [prefix],
      )
    ).rows;
    expect(schemas).toHaveLength(1);
    const name = schemas[0]!.table_schema;
    expect(name).toMatch(/^[a-z0-9_]+$/);
    const schema = '"' + name + '"';
    const row = () =>
      observe(
        async (c) =>
          (
            await c.query<{
              pid: number;
              id: string;
              status: string | null;
              run: string | null;
              writer: string | null;
            }>(
              `SELECT pg_backend_pid() AS pid,current_session_id AS id,status,entry_json::jsonb->>'lastRunId' AS run,entry_json::jsonb->>'lifecycleRunId' AS writer FROM ${schema}.session_nodes WHERE session_key=$1`,
              [target],
            )
          ).rows[0]!,
      );
    let previewSeed: string | undefined;
    let previousActivity: string | null | undefined;
    const activity = () =>
      observe(
        async (c) =>
          (
            await c.query<{ last: string | null }>(
              `SELECT last_activity_at::text AS last FROM ${schema}.session_nodes WHERE session_key=$1 AND current_session_id=$2`,
              [target, a],
            )
          ).rows[0]!.last,
      );
    if (mode === "preview-decode" || mode === "preview-cache") {
      const seeded = await rpc<{ messageId: string }>("chat.inject", {
        sessionKey: target,
        message: "Synthetic preview control.",
      });
      previewSeed = seeded.messageId;
      expect(previewSeed).toBeTruthy();
      armPreviewFailure = async () => {
        previousActivity = await activity();
        if (mode === "preview-cache") {
          await control.query(`CREATE SEQUENCE ${schema}.preview_fault_probe;
            CREATE FUNCTION ${schema}.reject_preview() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
            PERFORM nextval('${name}.preview_fault_probe'); RAISE EXCEPTION 'fixture optional preview cache refused'; END$$;
            CREATE TRIGGER preview_cache_only BEFORE UPDATE OF row_transcript_json ON ${schema}.session_windows
            FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_preview()`);
        } else {
          // Damage only the display payload of this private, already-indexed seed; its identity and row stay intact.
          const changed = await control.query(
            `UPDATE ${schema}.transcript_events SET event_json=$3,event_zstd=NULL,event_utf8_bytes=NULL
             WHERE session_id=$1 AND seq=(SELECT seq FROM ${schema}.transcript_event_identities WHERE session_id=$1 AND event_id=$2)`,
            [a, previewSeed, "fixture unreadable preview"],
          );
          expect(changed.rowCount).toBe(1);
        }
      };
    }
    await rpc("sessions.subscribe", {});
    expect(
      await rpc("chat.send", {
        sessionKey: target,
        message: "Wait for cancellation.",
        deliver: false,
        idempotencyKey: runId,
      }),
    ).toMatchObject({ runId, status: "started" });
    await withinTest(incoming.promise, signal);
    const prior = await row();
    expect(prior).toMatchObject({ id: a, writer: runId, status: null });
    let locked = false;
    let suspension: string | undefined;
    const pending: Promise<unknown>[] = [];
    const watch = <T>(p: Promise<T>) => {
      pending.push(p);
      void p.catch(() => {});
      return p;
    };
    const release = createDeferred();
    let observedFinalState = false;
    cleanup.defer(async () => {
      try {
        if (locked) {
          await control.query("ROLLBACK");
        }
      } finally {
        release.resolve();
        reportLoss.resolve();
        try {
          await Promise.allSettled(pending);
          if (mode === "disjoint" && !observedFinalState) {
            // Preserve the original failure; eventual persistence cannot turn it into a pass.
            const [sql, drain] = await Promise.allSettled([
              row(),
              (async () => {
                suspension ??= (
                  await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
                    requestId: randomUUID(),
                    drain: true,
                    terminalPolicy: "preserve",
                  })
                ).suspensionId;
                return rpc("gateway.suspend.status", {
                  suspensionId: suspension,
                  includeLifecycle: true,
                });
              })(),
            ]);
            await annotate(
              JSON.stringify({
                phase: "failed-stop-after-release",
                runId,
                a,
                b,
                sql,
                drain,
                committed,
              }),
            );
          }
        } finally {
          if (suspension) {
            await rpc("gateway.suspend.resume", { suspensionId: suspension });
          }
        }
      }
    });
    const file = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    let holder: Promise<unknown> | undefined,
      holderPid: number | undefined,
      waiter: number | undefined;
    if (mode === "same-session" || mode === "disjoint") {
      await control.query("BEGIN");
      locked = true;
      const same = mode === "same-session";
      holderPid = (
        await control.query<{ pid: number }>(
          `SELECT pg_backend_pid() AS pid FROM ${schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
          [same ? a : b],
        )
      ).rows[0]!.pid;
      holder = watch(
        rpc("chat.inject", { sessionKey: same ? target : other, message: "held append" }),
      );
      await expect
        .poll(
          async () => {
            const wait = await observe(
              async (c) =>
                (
                  await c.query<{ pid: number }>(
                    "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                    [holderPid],
                  )
                ).rows,
            );
            if (wait.length === 1) {
              waiter = wait[0]!.pid;
            }
            return wait.length;
          },
          { timeout: 10_000 },
        )
        .toBe(1);
    } else if (mode === "maintenance") {
      const active = createDeferred();
      holder = watch(
        runOpenClawAgentWriteAdmission({ agentId: "main", path: file }, async () => {
          active.resolve();
          await release.promise;
        }),
      );
      await withinTest(active.promise, signal);
    } else if (mode === "rollback" || mode === "drain" || mode === "close") {
      const statement =
        mode === "rollback"
          ? "RAISE EXCEPTION 'test terminal COMMIT refused';"
          : "PERFORM pg_advisory_xact_lock(82871,18);";
      await control.query(
        `CREATE FUNCTION ${schema}.terminal_test() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${statement} RETURN NEW; END$$`,
      );
      await control.query(
        `CREATE CONSTRAINT TRIGGER terminal_test AFTER UPDATE ON ${schema}.session_nodes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status='killed') EXECUTE FUNCTION ${schema}.terminal_test()`,
      );
      if (mode === "drain" || mode === "close") {
        await control.query("BEGIN");
        locked = true;
        await control.query("SELECT pg_advisory_xact_lock(82871,18)");
        holderPid = (await control.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
          .rows[0]!.pid;
      }
    }
    let replied = false;
    const stop = watch(
      rpc("chat.abort", { sessionKey: target, runId, userInitiated: true }).then((result) => {
        replied = true;
        return result;
      }),
    );
    await withinTest(Promise.all([abort.promise, closed.promise, entered.promise]), signal);
    if (
      mode === "rollback" ||
      mode === "stale-run" ||
      mode === "stale-generation" ||
      mode === "stale-source" ||
      mode === "unconfirmed"
    ) {
      if (mode === "unconfirmed") {
        await withinTest(lost.promise, signal);
        const sus = await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
          requestId: randomUUID(),
          drain: true,
          terminalPolicy: "preserve",
        });
        suspension = sus.suspensionId;
        const st = await rpc<{ status: string; writeCustody: unknown[] }>(
          "gateway.suspend.status",
          { suspensionId: sus.suspensionId, includeLifecycle: true },
        );
        expect(st.status).not.toBe("ready");
        expect(st.writeCustody.length).toBeGreaterThan(0);
        expect(committed).toEqual([]);
        expect(replied).toBe(false);
        reportLoss.resolve();
      }
      await expect(stop).rejects.toThrow();
      expect(replied).toBe(false);
      expect(committed).toEqual([]);
      const saved = await row();
      expect(events.filter((phase) => phase === "end")).toHaveLength(1);
      if (mode === "stale-run") {
        expect(saved.writer).toBe("successor");
      }
      if (mode !== "unconfirmed") {
        expect(saved.run).not.toBe(runId);
        expect(saved.status).not.toBe("killed");
      } else {
        expect(unknowns).toBe(1);
        expect(saved).toMatchObject({ id: a, status: "killed", run: runId });
      }
      await annotate(JSON.stringify({ mode, runId, a, saved, committed, events }));
      return;
    }
    if (mode === "same-session" || mode === "maintenance") {
      await expect
        .poll(
          () =>
            agentDatabaseWriteAdmissionState.queues
              .get(file)
              ?.pending.some((t) => t.keys?.has("pg-session-id:" + a)),
          { timeout: 8_000 },
        )
        .toBe(true);
      expect(replied).toBe(false);
      expect(committed).toEqual([]);
      expect(await row()).toMatchObject({ id: a, writer: runId, status: null });
      if (locked) {
        await control.query("ROLLBACK");
        locked = false;
      }
      release.resolve();
      await holder;
    }
    if (mode === "drain" || mode === "close") {
      await expect
        .poll(
          () =>
            observe(
              async (c) =>
                (
                  await c.query(
                    "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND upper(ltrim(query)) LIKE 'COMMIT%'",
                    [holderPid],
                  )
                ).rowCount,
            ),
          { timeout: 8_000 },
        )
        .toBe(1);
      let assertRetired: (() => void) | undefined;
      let closing: Promise<boolean> | undefined,
        joined = false;
      if (mode === "close") {
        const handle = captureOpenClawAgentDatabaseExecution({ agentId: "main", path: file });
        const claim = handle.captureGenerationClaim();
        claim.assertCurrent();
        cleanup.defer(() => handle.release());
        assertRetired = () => expect(() => claim.assertCurrent()).toThrow();

        closing = watch(
          closeOpenClawAgentDatabaseByPathAsync(file, "main").then((value) => {
            joined = true;
            return value;
          }),
        );
        await expect
          .poll(() => isAgentDatabaseClosing({ path: file, agentId: "main" }), { timeout: 5_000 })
          .toBe(true);
        expect(joined).toBe(false);
      } else {
        suspension = (
          await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
            requestId: randomUUID(),
            drain: true,
            terminalPolicy: "preserve",
          })
        ).suspensionId;
        const state = await rpc<{ status: string; writeCustody: unknown[] }>(
          "gateway.suspend.status",
          { suspensionId: suspension, includeLifecycle: true },
        );
        expect(state.status).not.toBe("ready");
        expect(state.writeCustody.length).toBeGreaterThan(0);
      }
      expect(replied).toBe(false);
      expect(committed).toEqual([]);
      expect(await row()).toMatchObject({ id: a, status: null });
      await control.query("ROLLBACK");
      locked = false;
      if (closing) {
        await closing;
        assertRetired?.();
        expect(joined).toBe(true);
      }
    }
    expect(await stop).toMatchObject({ aborted: true, runIds: [runId] });
    expect(committed).toEqual([runId]);
    const saved = await row();
    expect(saved).toMatchObject({ id: a, status: "killed", run: runId });
    if (mode === "preview-decode" || mode === "preview-cache") {
      expect(previewFaultArmed).toBe(true);
      if (mode === "preview-cache") {
        const hit = await observe(
          async (c) =>
            (await c.query(`SELECT is_called FROM ${schema}.preview_fault_probe`)).rows[0]
              ?.is_called,
        );
        expect(hit).toBe(true);
      }
      expect(await activity()).toBe(previousActivity);
      await annotate(
        JSON.stringify({ mode, previewFaultArmed, previousActivity, saved, committed }),
      );
    }
    if (mode === "disjoint") {
      expect(
        await observe(
          async (c) =>
            (
              await c.query(
                "SELECT pid FROM pg_stat_activity WHERE pid=$1 AND $2=ANY(pg_blocking_pids(pid))",
                [waiter, holderPid],
              )
            ).rowCount,
        ),
      ).toBe(1);
      suspension = (
        await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
          requestId: randomUUID(),
          drain: true,
          terminalPolicy: "preserve",
        })
      ).suspensionId;
      const during = await rpc<{ status: string; writeCustody: unknown[] }>(
        "gateway.suspend.status",
        {
          suspensionId: suspension,
          includeLifecycle: true,
        },
      );
      expect(during.status).not.toBe("ready");
      expect(during.writeCustody).toContainEqual({ phase: "session-transcript", count: 1 });
      await annotate(
        JSON.stringify({
          phase: "stop-before-release",
          runId,
          targetId: a,
          unrelatedId: b,
          saved,
          committed: [...committed],
          stopReplied: replied,
          publicAbortedAndProviderCancelled: true,
          waiter,
          holderPid,
          drainStatus: during.status,
          writeCustodyCount: during.writeCustody.length,
        }),
      );
      await control.query("ROLLBACK");
      locked = false;
      await holder;
    }
    suspension ??= (
      await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
        requestId: randomUUID(),
        drain: true,
        terminalPolicy: "preserve",
      })
    ).suspensionId;
    await expect
      .poll(
        () => rpc("gateway.suspend.status", { suspensionId: suspension, includeLifecycle: true }),
        { timeout: 10_000 },
      )
      .toMatchObject({ status: "ready", writeCustody: [] });
    const drained = await row();
    expect(drained).toMatchObject({ id: a, status: "killed", run: runId });
    expect(committed).toEqual([runId]);
    await rpc("gateway.suspend.resume", { suspensionId: suspension });
    suspension = undefined;
    await annotate(
      JSON.stringify({
        mode,
        a,
        b,
        runId,
        holderPid,
        waiter,
        prior,
        saved,
        drained,
        events,
        committed,
      }),
    );
    observedFinalState = true;
  },
);
