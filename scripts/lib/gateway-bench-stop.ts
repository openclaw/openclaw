import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { buildMockOpenAiResponsesProvider } from "../../src/gateway/test-openai-responses-model.js";
import { runtimeProcessEntrypoints } from "../../src/infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../src/infra/runtime-worker-url.js";
import { bindInheritedNativeProcessOwner } from "../../src/process/supervisor/inherited-process-lineage.js";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.js";
import { readGatewayBenchHostCounters, type GatewayRpc } from "./gateway-bench-probes.ts";
import {
  buildGatewayBenchCommand,
  type GatewayBenchRuntimeOptions,
} from "./gateway-bench-runtime.ts";
import {
  diffPostgresWork,
  normalizePostgresWork,
  selectStopHostWindow,
  type PostgresStatementRow,
} from "./gateway-bench-stop-metrics.ts";

type StopConnection = {
  request: GatewayRpc;
  close(): void;
  waitClosed(): Promise<void>;
};
type StopEvent = { event: string; payload?: unknown };
type StopRow = { sid: string; status: string | null; run: string | null; writer: string | null };
type Drain = { status: string; writeCustody: { phase: string; count: number }[] };
type StopSample = {
  phase: "warmup" | "sample";
  holdMs: number;
  runId: string;
  sessionId: string;
  sessionKey: string;
  providerRequests: number;
  providerCloses: number;
  abortedEvents: number;
  rpcCounts: Record<string, number>;
  observerQueries: number;
  timestamps: Record<string, number>;
  reply?: { ok: boolean; error?: string };
  blocker?: {
    holder: number;
    waiter: number;
    waitEvent: string | null;
    initialWaitedMs: number;
    beforeReleaseWaitedMs?: number;
  };
  window?: { begin: number; end: number };
  postgres?: ReturnType<typeof diffPostgresWork>;
  host?: ReturnType<typeof selectStopHostWindow>;
  cpuProfile?: Record<string, unknown>;
  before?: StopRow;
  final?: StopRow;
};

export async function runGatewayStopBenchmark(
  options: GatewayBenchRuntimeOptions & {
    entry: string;
    holdMs: number;
    warm: boolean;
    profileOutput?: string;
    timeoutMs: number;
    connect(params: {
      port: number;
      token: string;
      deadlineAt: number;
      onEvent(this: void, event: StopEvent): void;
    }): Promise<StopConnection>;
  },
) {
  const root = process.env.OPENCLAW_BENCH_PRIVATE_DIR ?? "";
  const dsn = process.env.OPENCLAW_BENCH_POSTGRES_CONNECTION ?? "";
  assert.match(root, /^\/tmp\/session-stop-[a-zA-Z0-9]+$/);
  if (!/^postgresql:\/\/postgres@127\.0\.0\.1:[0-9]+\/session_proof$/.test(dsn)) {
    throw new Error("Stop benchmark requires its private PostgreSQL launcher");
  }
  assert.equal(await fs.realpath(root), root);
  const nonce = (await fs.readFile(path.join(root, "nonce"), "utf8")).trim();
  assert(/^[a-f0-9]{32}$/.test(nonce), "Invalid private database ownership marker");
  const deadlineAt = performance.now() + options.timeoutMs;
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Stop benchmark interrupted"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const timer = setTimeout(cancel, options.timeoutMs);
  const samples: StopSample[] = [];
  const errors: string[] = [];
  const phases: string[] = [];
  const cleanup = {
    gatewayJoined: false,
    providerClosed: false,
    clientClosed: false,
    observerClosed: false,
  };
  let nativeOwner: { url: string; sha256: string } | undefined;
  const hostBefore = readGatewayBenchHostCounters();
  const observationDirectory = path.join(root, "observations");
  const monotonicMicros = () => Number(process.hrtime.bigint() / 1_000n);
  let gatewayPid: number | undefined;
  let databaseVersion: string | undefined;
  let active: StopSample | undefined;
  let shuttingDown = false;
  let gatewayExit: { exitCode: number | null; signal: string | null } | undefined;
  const poll = async <T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> => {
    while (performance.now() < deadlineAt) {
      controller.signal.throwIfAborted();
      const value = await read();
      if (ready(value)) {
        return value;
      }
      await delay(20, undefined, { signal: controller.signal });
    }
    throw new Error("Stop benchmark observation deadline exceeded");
  };
  const reportError = (error: unknown, depth = 0): string => {
    if (depth > 6) {
      return "nested error limit";
    }
    if (error && typeof error === "object" && "suppressed" in error && "error" in error) {
      return `initial: ${reportError(error.suppressed, depth + 1)}; disposal: ${reportError(error.error, depth + 1)}`;
    }
    if (error instanceof AggregateError) {
      return `${error.message}: ${error.errors.map((cause) => reportError(cause, depth + 1)).join("; ")}`;
    }
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  };
  try {
    await using resources = new AsyncDisposableStack();
    const prefix = "stopbench_" + randomUUID().replaceAll("-", "").slice(0, 12);
    const observer = new Client({ connectionString: dsn, application_name: prefix + "-observer" });
    await observer.connect();
    resources.defer(async () => {
      await observer.end();
      cleanup.observerClosed = true;
    });
    const owners = (
      await observer.query<{ nonce: string }>("SELECT nonce FROM public.session_proof_owner")
    ).rows;
    assert(
      owners.length === 1 && owners[0]?.nonce === nonce,
      "Private PostgreSQL ownership mismatch",
    );
    phases.push("database-ownership-verified");
    const configuration = (
      await observer.query<{ version: string; planning: string; utility: string }>(
        "SELECT current_setting('server_version') AS version,current_setting('pg_stat_statements.track_planning') AS planning,current_setting('pg_stat_statements.track_utility') AS utility",
      )
    ).rows[0];
    assert(
      configuration?.planning === "on" && configuration.utility === "on",
      "Private PostgreSQL statement collection is not enabled",
    );
    databaseVersion = configuration.version;
    const role = prefix + "_gateway";
    await observer.query(`CREATE ROLE "${role}" LOGIN SUPERUSER`);
    const roleOid = Number(
      (
        await observer.query<{ oid: string }>(
          "SELECT oid::text AS oid FROM pg_roles WHERE rolname=$1",
          [role],
        )
      ).rows[0]?.oid,
    );
    assert(Number.isSafeInteger(roleOid) && roleOid > 0, "Private statistics role was not created");
    const snapshot = async () => {
      const info = (
        await observer.query<{ reset: string; dealloc: number }>(
          "SELECT stats_reset::text AS reset,dealloc::float8 AS dealloc FROM pg_stat_statements_info",
        )
      ).rows[0];
      assert(info, "PostgreSQL statistics identity unavailable");
      const rows = (
        await observer.query<PostgresStatementRow>(
          "SELECT queryid::text AS queryid,query,calls::float8 AS calls,rows::float8 AS rows,total_plan_time AS plan_ms,total_exec_time AS exec_ms FROM pg_stat_statements WHERE userid=$1 AND dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND toplevel",
          [roleOid],
        )
      ).rows;
      return normalizePostgresWork(roleOid, info.reset, info.dealloc, rows);
    };
    await fs.mkdir(observationDirectory, { mode: 0o700 });
    const nativeOwnerUrl = resolveRuntimeWorkerUrl({
      ...runtimeProcessEntrypoints.serviceChildGroupAnchor,
      root: path.dirname(path.dirname(path.resolve(options.entry))),
    });
    assert.match(nativeOwnerUrl.pathname, /\.m?js$/u);
    nativeOwner = {
      url: nativeOwnerUrl.href,
      sha256: createHash("sha256")
        .update(await fs.readFile(nativeOwnerUrl))
        .digest("hex"),
    };
    resources.defer(bindInheritedNativeProcessOwner(nativeOwnerUrl.href));
    phases.push("native-owner-bound");

    const provider = createServer((req, res) => {
      req.resume();
      if (req.method !== "POST" || req.url !== "/v1/responses" || !active) {
        res.writeHead(404).end();
        return;
      }
      const sample = active;
      sample.providerRequests++;
      sample.timestamps.providerReceived = performance.now();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": pending\n\n");
      res.once("close", () => {
        if (!res.writableFinished && !shuttingDown) {
          sample.providerCloses++;
          sample.timestamps.providerClosed = performance.now();
        }
      });
    });
    resources.defer(async () => {
      shuttingDown = true;
      provider.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        provider.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
      cleanup.providerClosed = true;
    });
    await new Promise<void>((resolve, reject) => {
      provider.once("error", reject);
      provider.listen(0, "127.0.0.1", resolve);
    });
    phases.push("provider-listening");
    const address = provider.address();
    assert(address && typeof address !== "string");
    const model = buildMockOpenAiResponsesProvider(`http://127.0.0.1:${address.port}/v1`);

    const application = prefix + "-gateway";
    const connection = new URL(dsn);
    connection.searchParams.set("application_name", application);
    connection.username = role;
    const command = buildGatewayBenchCommand(
      ["--import", new URL("./gateway-bench-stop-observer.mts", import.meta.url).href],
      options,
    );
    const fixture = await createOpenClawTestInstance({
      name: prefix,
      signal: controller.signal,
      entrypoint: [path.resolve(options.entry)],
      gatewayCommandPrefix: [command.command, ...command.args],
      env: {
        OPENCLAW_BENCH_POSTGRES_CONNECTION: connection.href,
        OPENCLAW_BENCH_STOP_OBSERVATIONS: observationDirectory,
        OPENCLAW_BENCH_STOP_CPU_PROFILE: options.profileOutput ? "1" : undefined,
        OPENCLAW_NO_RESPAWN: "1",
        OPENCLAW_SKIP_CRON: "1",
        OPENCLAW_SKIP_CHANNELS: "1",
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      },
      config: {
        database: {
          engine: "postgres",
          postgres: {
            connection: {
              source: "env",
              provider: "default",
              id: "OPENCLAW_BENCH_POSTGRES_CONNECTION",
            },
            schemaPrefix: prefix,
          },
        },
        agents: {
          defaults: {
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
    });
    phases.push("fixture-created");
    const owned = { child: fixture.child };
    resources.defer(async () => {
      await fixture.cleanup();
      cleanup.gatewayJoined = true;
      gatewayExit = {
        exitCode: owned.child?.exitCode ?? null,
        signal: owned.child?.signalCode ?? null,
      };
    });
    delete fixture.env.VITEST;
    delete fixture.env.NODE_ENV;
    await fixture.startGateway();
    phases.push("gateway-started");
    owned.child = fixture.child;
    gatewayPid = owned.child?.pid;
    assert(gatewayPid !== undefined, "Gateway process identity unavailable");
    const client = await options.connect({
      port: Number(new URL(fixture.url).port),
      token: fixture.gatewayToken,
      deadlineAt,
      onEvent(event) {
        if (
          event.event !== "chat" ||
          !active ||
          !event.payload ||
          typeof event.payload !== "object"
        ) {
          return;
        }
        const payload = event.payload as Record<string, unknown>;
        if (
          payload.runId === active.runId &&
          payload.sessionKey === active.sessionKey &&
          payload.state === "aborted"
        ) {
          active.abortedEvents++;
          active.timestamps.publicAborted = performance.now();
        }
      },
    });
    resources.defer(async () => {
      client.close();
      await client.waitClosed();
      cleanup.clientClosed = true;
    });
    phases.push("client-connected");
    const controlProfile = async (action: "start" | "stop", sequence: number) => {
      const request = path.join(observationDirectory, `${gatewayPid}.profile-request.json`);
      await fs.writeFile(request + ".tmp", JSON.stringify({ action, sequence }), { mode: 0o600 });
      await fs.rename(request + ".tmp", request);
      const response = await poll(
        async () => {
          try {
            const value: unknown = JSON.parse(
              await fs.readFile(
                path.join(observationDirectory, `${gatewayPid}.profile-reply.json`),
                "utf8",
              ),
            );
            assert(value && typeof value === "object", "Invalid profile response");
            return value as Record<string, unknown>;
          } catch (error) {
            if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
              return undefined;
            }
            throw error;
          }
        },
        (value) => value?.sequence === sequence,
      );
      assert(
        response && response.pid === gatewayPid && response.ok === true,
        `CPU profile failed: ${typeof response?.error === "string" ? response.error : "missing identity"}`,
      );
      return response;
    };
    let schema: string | undefined;
    const rpc: GatewayRpc = (method, params, timeoutMs) => {
      if (active) {
        active.rpcCounts[method] = (active.rpcCounts[method] ?? 0) + 1;
      }
      return client.request(method, params, timeoutMs);
    };
    for (const phase of options.warm ? (["warmup", "sample"] as const) : (["sample"] as const)) {
      const key = `agent:main:${prefix}-${phase}`;
      const other = key + "-other";
      const sample: StopSample = {
        phase,
        holdMs: phase === "warmup" ? 0 : options.holdMs,
        runId: randomUUID(),
        sessionId: "",
        sessionKey: key,
        providerRequests: 0,
        providerCloses: 0,
        abortedEvents: 0,
        rpcCounts: {},
        observerQueries: 0,
        timestamps: { setup: performance.now() },
      };
      samples.push(sample);
      active = sample;
      sample.sessionId = (
        await rpc<{ sessionId: string }>("sessions.create", { key, agentId: "main" })
      ).sessionId;
      const otherId = (
        await rpc<{ sessionId: string }>("sessions.create", { key: other, agentId: "main" })
      ).sessionId;
      assert.notEqual(sample.sessionId, otherId);
      if (!schema) {
        const rows = (
          await observer.query<{ table_schema: string }>(
            "SELECT table_schema FROM information_schema.tables WHERE table_name='session_nodes' AND starts_with(table_schema,$1)",
            [prefix],
          )
        ).rows;
        assert.equal(rows.length, 1);
        assert.match(rows[0]!.table_schema, /^[a-z][a-z0-9_]*$/);
        schema = '"' + rows[0]!.table_schema + '"';
      }
      const row = async (): Promise<StopRow> => {
        sample.observerQueries++;
        const rows = (
          await observer.query<StopRow>(
            `SELECT current_session_id AS sid,status,entry_json::jsonb->>'lastRunId' AS run,entry_json::jsonb->>'lifecycleRunId' AS writer FROM ${schema}.session_nodes WHERE session_key=$1`,
            [key],
          )
        ).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.sid, sample.sessionId);
        return rows[0]!;
      };
      const sent = await rpc<{ runId: string; status: string }>("chat.send", {
        sessionKey: key,
        message: "Synthetic Stop benchmark.",
        idempotencyKey: sample.runId,
      });
      assert.equal(sent.runId, sample.runId);
      assert.equal(sent.status, "started");
      await poll(
        async () => sample.providerRequests,
        (count) => count === 1,
      );
      sample.before = await row();
      assert.equal(sample.before.writer, sample.runId);
      assert.notEqual(sample.before.status, "killed");
      let profiling = false;
      if (options.profileOutput && phase === "sample") {
        await controlProfile("start", 1);
        profiling = true;
      }
      const windowBegin = monotonicMicros();
      const beforeWork = await snapshot();
      const control = new Client({ connectionString: dsn, application_name: prefix + "-holder" });
      await control.connect();
      let locked = false;
      let injection: Promise<{ messageId: string }> | undefined;
      let release: Promise<void> | undefined;
      let suspension: string | undefined;
      const suspensionRequestId = randomUUID();
      try {
        await control.query("BEGIN");
        locked = true;
        const holders = (
          await control.query<{ pid: number }>(
            `SELECT pg_backend_pid() AS pid FROM ${schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
            [otherId],
          )
        ).rows;
        assert.equal(holders.length, 1);
        const holder = holders[0]!.pid;
        injection = rpc("chat.inject", {
          sessionKey: other,
          message: "Synthetic unrelated held insert.",
        });
        void injection.catch(() => {});
        const readWaiters = async () => {
          sample.observerQueries++;
          return (
            await observer.query<{
              pid: number;
              blockers: number[];
              insert: boolean;
              wait_event: string | null;
              waited_ms: number | null;
            }>(
              "SELECT a.pid,pg_blocking_pids(a.pid) AS blockers,(a.query ~* 'insert') AS insert,a.wait_event,(SELECT extract(epoch FROM clock_timestamp()-min(l.waitstart))*1000 FROM pg_locks l WHERE l.pid=a.pid AND NOT l.granted)::float8 AS waited_ms FROM pg_stat_activity a WHERE a.application_name=$1 AND $2=ANY(pg_blocking_pids(a.pid))",
              [application, holder],
            )
          ).rows;
        };
        const waiters = await poll(
          readWaiters,
          (rows) => rows.length === 1 && rows[0]?.waited_ms !== null,
        );
        assert.deepEqual(waiters[0]!.blockers, [holder]);
        assert.equal(waiters[0]!.insert, true);
        assert(typeof waiters[0]!.waited_ms === "number" && waiters[0]!.waited_ms >= 0);
        sample.blocker = {
          holder,
          waiter: waiters[0]!.pid,
          waitEvent: waiters[0]!.wait_event,
          initialWaitedMs: waiters[0]!.waited_ms,
        };
        sample.timestamps.issue = performance.now();
        release = delay(sample.holdMs).then(async () => {
          const last = await readWaiters();
          assert.equal(last.length, 1);
          assert.equal(last[0]!.pid, sample.blocker!.waiter);
          assert.deepEqual(last[0]!.blockers, [holder]);
          assert(typeof last[0]!.waited_ms === "number" && last[0]!.waited_ms >= 0);
          sample.blocker!.beforeReleaseWaitedMs = last[0]!.waited_ms;
          sample.timestamps.releaseIssued = performance.now();
          await control.query("ROLLBACK");
          locked = false;
          sample.timestamps.released = performance.now();
        });
        void release.catch(() => {});
        const stopped = rpc<{ aborted: boolean; runIds: string[] }>("chat.abort", {
          sessionKey: key,
          runId: sample.runId,
          userInitiated: true,
        }).then(
          (reply) => {
            sample.timestamps.reply = performance.now();
            assert.equal(reply.aborted, true);
            assert(reply.runIds.includes(sample.runId));
            sample.reply = { ok: true };
          },
          (error: unknown) => {
            sample.timestamps.reply = performance.now();
            sample.reply = { ok: false, error: reportError(error) };
          },
        );
        const durable = poll(
          row,
          (value) => value.status === "killed" && value.run === sample.runId,
        ).then((value) => {
          sample.timestamps.durable = performance.now();
          return value;
        });
        const cancelled = poll(
          async () => sample.providerCloses === 1 && sample.abortedEvents === 1,
          Boolean,
        );
        await Promise.all([stopped, durable, cancelled, release]);
        const appended = await injection;
        assert.equal(
          (
            await observer.query(
              `SELECT 1 FROM ${schema}.transcript_event_identities WHERE session_id=$1 AND event_id=$2`,
              [otherId, appended.messageId],
            )
          ).rows.length,
          1,
        );
        suspension = (
          await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
            requestId: suspensionRequestId,
            drain: true,
            terminalPolicy: "preserve",
          })
        ).suspensionId;
        await poll(
          () =>
            rpc<Drain>("gateway.suspend.status", {
              suspensionId: suspension,
              includeLifecycle: true,
            }),
          (value) => value.status === "ready" && value.writeCustody.length === 0,
        );
        sample.timestamps.ready = performance.now();
        sample.final = await row();
        sample.window = { begin: windowBegin, end: monotonicMicros() };
        sample.postgres = diffPostgresWork(beforeWork, await snapshot());
        if (profiling) {
          sample.cpuProfile = await controlProfile("stop", 2);
          profiling = false;
        }
        assert.equal(sample.final.status, "killed");
        assert.equal(sample.final.run, sample.runId);
        assert.equal(sample.providerRequests, 1);
        assert.equal(sample.providerCloses, 1);
        assert.equal(sample.abortedEvents, 1);
      } finally {
        try {
          if (profiling) {
            await controlProfile("stop", 2).catch((error: unknown) =>
              errors.push(reportError(error)),
            );
          }
          try {
            await release;
          } finally {
            if (locked) {
              await control.query("ROLLBACK");
            }
          }
          await injection?.catch(() => {});
          if (suspension) {
            await rpc("gateway.suspend.resume", { suspensionId: suspension });
          }
        } finally {
          await control.end();
        }
      }
    }
  } catch (error) {
    errors.push(reportError(error));
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  if (gatewayPid !== undefined && cleanup.gatewayJoined) {
    try {
      const observations: unknown = JSON.parse(
        await fs.readFile(path.join(observationDirectory, `${gatewayPid}-0.json`), "utf8"),
      );
      if (options.profileOutput) {
        await fs.cp(observationDirectory, path.resolve(options.profileOutput), {
          recursive: true,
          errorOnExist: true,
          force: false,
        });
      }
      for (const sample of samples) {
        assert(sample.window, "Benchmark work window missing");
        sample.host = selectStopHostWindow(
          observations,
          gatewayPid,
          sample.window.begin,
          sample.window.end,
        );
      }
    } catch (error) {
      errors.push(reportError(error));
    }
  }
  if (
    gatewayExit?.exitCode !== 0 ||
    gatewayExit.signal !== null ||
    Object.values(cleanup).some((value) => !value)
  ) {
    errors.push("Stop benchmark cleanup was not complete and graceful");
  }
  return {
    schemaVersion: 1,
    scenario: "postgres-stop-cancel",
    valid: errors.length === 0,
    errors,
    phases,
    cache: options.warm ? "after-one-cancellation" : "first-cancellation",
    pollIntervalMs: 20,
    samples,
    cleanup,
    gatewayExit,
    nativeOwner,
    stopSucceeded:
      samples.some((sample) => sample.phase === "sample") &&
      samples.every((sample) => sample.reply?.ok === true),
    hostBefore,
    hostAfter: readGatewayBenchHostCounters(),
    databaseVersion,
    phaseAttribution:
      "host reservation/worker events, sampled process and main-thread resources, per-role server planning/execution/explicit COMMIT totals, and observed row-origin lock waits; layers are not additive",
    diagnosticProfiling: Boolean(options.profileOutput),
    profileOutput: options.profileOutput ? path.resolve(options.profileOutput) : undefined,
    performanceQualification: false,
  };
}
