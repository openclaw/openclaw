import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import { buildMockOpenAiResponsesProvider } from "../../src/gateway/test-openai-responses-model.js";
import { runtimeProcessEntrypoints } from "../../src/infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../src/infra/runtime-worker-url.js";
import { bindInheritedNativeProcessOwner } from "../../src/process/supervisor/inherited-process-lineage.js";
import {
  createOpenClawTestInstance,
  type GatewayReadinessDiagnostic,
} from "../../test/helpers/openclaw-test-instance.js";
import {
  readMockUserText,
  summarizeMockInferenceRequest,
} from "../e2e/lib/mock-inference-facts.ts";
import { readBody } from "../e2e/lib/mock-openai-http.mjs";
import { readGatewayBenchHostCounters, type GatewayRpc } from "./gateway-bench-probes.ts";
import {
  buildGatewayBenchCommand,
  type GatewayBenchRuntimeOptions,
} from "./gateway-bench-runtime.ts";
import { stopHostCapturePath } from "./gateway-bench-stop-capture.mts";
import {
  assertStopWarmupEvidence,
  assertStopReleaseTiming,
  latestCompletedStopRead,
  isStopInjectAdmissionRefusal,
  observeIndependentStopAppend,
  withStopQueryEvidence,
  classifyStopProviderClose,
  observeStopReply,
  readStopEvidence,
  pollStopEvidence,
  releaseStopLock,
  stopDelay,
  stopError,
  stopReadCoverage,
  StopDatabase,
  StopObservationGroup,
  type StopReply,
  type StopRead,
  type StopQueryRecord,
} from "./gateway-bench-stop-evidence.ts";
import {
  diffPostgresWork,
  normalizePostgresWork,
  selectStopHostWindow,
  type PostgresStatementRow,
} from "./gateway-bench-stop-metrics.ts";

type StopStreamClose = {
  streamId: number;
  matched: boolean;
  selectedAtIssue: boolean;
  premature: boolean;
};

export function createStopProviderWitness(runId: string) {
  const marker = `[stop-fixture-turn:${runId}]`;
  const received = Promise.withResolvers<void>();
  const closure = Promise.withResolvers<void>();
  void received.promise.catch(() => {});
  void closure.promise.catch(() => {});
  let requests = 0;
  let target: ServerResponse | undefined;
  let issued: ServerResponse | undefined;
  let ended = false;
  let failure: Error | undefined;
  const refuse = (message: string) => {
    failure ??= new Error(message);
    received.reject(failure);
    closure.reject(failure);
  };
  return {
    message: `Wait for cancellation.\n${marker}`,
    incoming: received.promise,
    async receive(
      req: IncomingMessage,
      res: ServerResponse,
      onClose?: (fact: StopStreamClose) => void,
    ) {
      const streamId = ++requests;
      res.once("close", () => {
        const matched = res === target;
        const selectedAtIssue = res === issued;
        const premature = !res.writableFinished;
        onClose?.({ streamId, matched, selectedAtIssue, premature });
        if (matched) {
          ended = true;
        }
        if (selectedAtIssue && premature) {
          closure.resolve();
        } else {
          refuse("Provider stream did not close on the selected target turn after Stop issue");
        }
      });
      if (streamId !== 1) {
        refuse("Multiple provider requests for one Stop target turn");
        req.resume();
        res.writeHead(409).end();
        return;
      }
      try {
        const body: unknown = JSON.parse(await readBody(req, { requestMaxBytes: 4 * 1024 * 1024 }));
        const user =
          isRecord(body) &&
          Array.isArray(body.input) &&
          body.input.findLast(
            (item: unknown) =>
              !isRecord(item) ||
              (item.role !== "system" &&
                item.role !== "developer" &&
                (item.role !== "user" || readMockUserText(item) !== undefined)),
          );
        const matches =
          isRecord(user) &&
          user.role === "user" &&
          Array.isArray(user.content) &&
          user.content.some(
            (part: unknown) =>
              isRecord(part) &&
              part.type === "input_text" &&
              typeof part.text === "string" &&
              part.text.split(/\r?\n/u).includes(marker),
          );
        if (
          !matches ||
          summarizeMockInferenceRequest(body).purpose !== "other" ||
          failure ||
          res.destroyed
        ) {
          refuse("Provider request does not identify the expected target turn");
          if (!res.destroyed) {
            res.writeHead(422).end();
          }
          return;
        }
        target = res;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": pending\n\n");
        received.resolve();
      } catch {
        refuse("Unable to read the synthetic provider target turn");
        if (!res.destroyed && !res.headersSent) {
          res.writeHead(400).end();
        }
      }
    },
    ready() {
      if (failure) {
        throw failure;
      }
      return target !== undefined;
    },
    issue() {
      if (failure) {
        throw failure;
      }
      assert(
        requests === 1 && target && !ended && !target.destroyed && !target.writableEnded && !issued,
        "Target provider stream is not open at Stop issue",
      );
      issued = target;
      return { streamId: requests, closed: closure.promise };
    },
    checkClosed() {
      if (failure) {
        throw failure;
      }
      assert(
        requests === 1 && issued && issued === target && ended && !issued.writableFinished,
        "Selected provider stream did not cancel",
      );
    },
  };
}

type StopConnection = {
  request: GatewayRpc;
  close(): void;
  waitClosed(): Promise<void>;
  setDeadlineAt(value: number): void;
};
type StopEvent = { event: string; payload?: unknown };
type StopRow = {
  sid: string;
  status: string | null;
  run: string | null;
  writer: string | null;
  lifecycleRunId: string | null;
  lifecycleRevision: string | null;
};
// SQL projects absent JSON fields as null. A stopped run may still own its writer.
function ownsTerminalStop(
  row: StopRow,
  target: Pick<StopSample, "sessionId" | "runId" | "before">,
): boolean {
  return (
    row.sid === target.sessionId &&
    row.status === "killed" &&
    row.run === target.runId &&
    target.before !== undefined &&
    row.lifecycleRevision === target.before.lifecycleRevision &&
    row.lifecycleRunId === null &&
    (row.writer === null || row.writer === target.runId)
  );
}

type Drain = { status: string; writeCustody: { phase: string; count: number }[] };
type StopSample = {
  phase: "warmup" | "sample";
  admission: "setup" | "stop-requested";
  holdMs: number;
  runId: string;
  sessionId: string;
  sessionKey: string;
  providerRequests: number;
  providerStreamAtIssue?: number;
  providerCloses: number;
  abortedEvents: number;
  rpcCounts: Record<string, number>;
  providerOpen: number;
  providerClosures: {
    at: number;
    phase: "setup" | "observation" | "cleanup";
    premature: boolean;
    streamId: number;
    matched: boolean;
    selectedAtIssue: boolean;
  }[];
  observationEnded: boolean;
  startupReads: StopRead<StopRow>[];
  durableReads: StopRead<StopRow>[];
  appendReads: StopRead<{ session_id: string; event_id: string }[]>[];
  appendBefore?: { session_id: string; event_id: string }[];
  appendPostReleaseReads: StopRead<{ session_id: string; event_id: string }[]>[];
  appendReply?: { sessionId: string; messageId: string };
  drainReads: StopRead<Drain>[];
  appendCorrelation?: { messageId: string; matched: true };
  waiterReads: StopRead<
    {
      pid: number;
      blockers: number[];
      insert: boolean;
      wait_event: string | null;
      waited_ms: number | null;
    }[]
  >[];
  releaseWitness?: StopSample["waiterReads"][number];
  durableCoverage?: ReturnType<typeof stopReadCoverage>;
  queryRecords?: StopQueryRecord[];
  queryScope?: { begin: number; end: number; description: string };
  failures: { operation: string; error: string }[];
  cleanupFailures: { operation: string; error: string }[];
  postgresSnapshots?: {
    before: ReturnType<typeof normalizePostgresWork>;
    after?: ReturnType<typeof normalizePostgresWork>;
  };
  timestamps: Record<string, number>;
  reply?: StopReply;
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

function stopReadinessBrackets(readiness: readonly GatewayReadinessDiagnostic[]) {
  return readiness.map(({ child, outcome, startedAtMs, deadlineMs, elapsedMs }) => ({
    pid: child.pid,
    outcome,
    startedAtMs,
    deadlineMs,
    elapsedMs,
  }));
}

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
  const timer = setTimeout(
    () => controller.abort(new Error("Stop benchmark deadline exceeded")),
    options.timeoutMs,
  );
  const samples: StopSample[] = [];
  const errors: string[] = [];
  const phases: string[] = [];
  const setupTimings: Record<string, { issuedAt: number; completedAt?: number; error?: string }> =
    {};
  const timedSetup = async <T>(name: string, action: () => Promise<T>): Promise<T> => {
    const timing: { issuedAt: number; completedAt?: number; error?: string } = {
      issuedAt: performance.now(),
    };
    setupTimings[name] = timing;
    try {
      return await action();
    } catch (error) {
      timing.error = stopError(error);
      throw error;
    } finally {
      timing.completedAt = performance.now();
    }
  };
  const cleanupWork = async (name: string, action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      errors.push(`cleanup ${name}: ${stopError(error)}`);
    }
  };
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
  let gatewayReadiness: ReturnType<typeof stopReadinessBrackets> = [];
  let hostCapturePath: string | undefined;
  let gatewayGeneration: { pid: number; attempt: number } | undefined;
  let databaseVersion: string | undefined;
  let active: StopSample | undefined;
  let activeProvider: ReturnType<typeof createStopProviderWitness> | undefined;
  let shuttingDown = false;
  let gatewayExit: { exitCode: number | null; signal: string | null } | undefined;
  const poll = async <T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> => {
    while (performance.now() < deadlineAt) {
      controller.signal.throwIfAborted();
      const value = await read();
      if (ready(value)) {
        return value;
      }
      await stopDelay(20, controller.signal);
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
    const observer = new StopDatabase(dsn, prefix + "-observer", controller.signal, deadlineAt);
    resources.defer(() =>
      cleanupWork("observer", async () => {
        await observer.close();
        cleanup.observerClosed = true;
      }),
    );
    await timedSetup("databaseConnect", () => observer.connect());
    const owners = (
      await observer.query<{ nonce: string }>(
        "fixture-owner",
        "SELECT nonce FROM public.session_proof_owner",
      )
    ).rows;
    assert(
      owners.length === 1 && owners[0]?.nonce === nonce,
      "Private PostgreSQL ownership mismatch",
    );
    phases.push("database-ownership-verified");
    const configuration = (
      await observer.query<{ version: string; planning: string; utility: string }>(
        "statistics-config",
        "SELECT current_setting('server_version') AS version,current_setting('pg_stat_statements.track_planning') AS planning,current_setting('pg_stat_statements.track_utility') AS utility",
      )
    ).rows[0];
    assert(
      configuration?.planning === "on" && configuration.utility === "on",
      "Private PostgreSQL statement collection is not enabled",
    );
    databaseVersion = configuration.version;
    const role = prefix + "_gateway";
    await observer.query("create-statistics-role", `CREATE ROLE "${role}" LOGIN SUPERUSER`);
    const roleOid = Number(
      (
        await observer.query<{ oid: string }>(
          "statistics-role",
          "SELECT oid::text AS oid FROM pg_roles WHERE rolname=$1",
          [role],
        )
      ).rows[0]?.oid,
    );
    assert(Number.isSafeInteger(roleOid) && roleOid > 0, "Private statistics role was not created");
    const snapshot = async () => {
      const info = (
        await observer.query<{ reset: string; dealloc: number }>(
          "statistics-identity",
          "SELECT stats_reset::text AS reset,dealloc::float8 AS dealloc FROM pg_stat_statements_info",
        )
      ).rows[0];
      assert(info, "PostgreSQL statistics identity unavailable");
      const rows = (
        await observer.query<PostgresStatementRow>(
          "statistics-snapshot",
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
      if (req.method !== "POST" || req.url !== "/v1/responses" || !active || !activeProvider) {
        req.resume();
        res.writeHead(404).end();
        return;
      }
      const sample = active;
      sample.providerRequests++;
      sample.providerOpen++;
      sample.timestamps.providerReceived = performance.now();
      void activeProvider.receive(req, res, (fact) => {
        sample.providerOpen--;
        const at = performance.now();
        const phase = classifyStopProviderClose(
          sample.timestamps.issue,
          at,
          shuttingDown || sample.observationEnded || controller.signal.aborted,
        );
        sample.providerClosures.push({ ...fact, at, phase });
        if (fact.selectedAtIssue && fact.premature && phase === "observation") {
          sample.providerCloses++;
          sample.timestamps.providerClosed = at;
        }
      });
    });
    resources.defer(() =>
      cleanupWork("provider", async () => {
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
      }),
    );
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
    const fixture = await timedSetup("fixturePreparation", () =>
      createOpenClawTestInstance({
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
      }),
    );
    phases.push("fixture-created");
    const owned = { child: fixture.child };
    resources.defer(() =>
      cleanupWork("gateway", async () => {
        shuttingDown = true;
        await fixture.cleanup();
        cleanup.gatewayJoined = true;
        gatewayExit = {
          exitCode: owned.child?.exitCode ?? null,
          signal: owned.child?.signalCode ?? null,
        };
      }),
    );
    delete fixture.env.VITEST;
    delete fixture.env.NODE_ENV;
    try {
      await timedSetup("gatewayStartup", () => fixture.startGateway());
    } finally {
      gatewayReadiness = stopReadinessBrackets(fixture.readiness);
    }
    phases.push("gateway-started");
    owned.child = fixture.child;
    const gatewayPid = owned.child?.pid;
    const ready = fixture.readiness.at(-1);
    assert(
      gatewayPid !== undefined &&
        Number.isSafeInteger(gatewayPid) &&
        gatewayPid > 0 &&
        owned.child?.exitCode === null &&
        owned.child.signalCode === null &&
        ready?.outcome === "ready" &&
        ready.child.pid === gatewayPid &&
        ready.child.exitCode === null &&
        ready.child.signalCode === null &&
        gatewayReadiness.every(({ pid, outcome, startedAtMs, deadlineMs, elapsedMs }, i) => {
          const next = gatewayReadiness[i + 1];
          return (
            pid !== null &&
            Number.isSafeInteger(pid) &&
            pid > 0 &&
            [startedAtMs, deadlineMs, elapsedMs].every(
              (ms) => Number.isSafeInteger(ms) && ms >= 0,
            ) &&
            deadlineMs >= startedAtMs &&
            (!next || (outcome === "child-exit" && startedAtMs + elapsedMs <= next.startedAtMs))
          );
        }),
      "Gateway process generation is missing or ambiguous",
    );
    hostCapturePath = stopHostCapturePath(observationDirectory, gatewayPid, 0);
    gatewayGeneration = { pid: gatewayPid, attempt: gatewayReadiness.length };
    const client = await timedSetup("authenticatedConnection", () =>
      options.connect({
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
            payload.state === "aborted" &&
            (payload.stopReason === undefined || payload.stopReason === "rpc")
          ) {
            active.abortedEvents++;
            active.timestamps.publicAborted = performance.now();
          }
        },
      }),
    );
    resources.defer(() =>
      cleanupWork("client", async () => {
        shuttingDown = true;
        client.close();
        await client.waitClosed();
        cleanup.clientClosed = true;
      }),
    );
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
        admission: "setup",
        holdMs: phase === "warmup" ? 0 : options.holdMs,
        runId: randomUUID(),
        sessionId: "",
        sessionKey: key,
        providerRequests: 0,
        providerCloses: 0,
        abortedEvents: 0,
        rpcCounts: {},
        providerOpen: 0,
        providerClosures: [],
        observationEnded: false,
        startupReads: [],
        durableReads: [],
        appendReads: [],
        appendPostReleaseReads: [],
        drainReads: [],
        waiterReads: [],
        failures: [],
        cleanupFailures: [],
        timestamps: { setup: performance.now() },
      };
      samples.push(sample);
      active = sample;
      const stream = createStopProviderWitness(sample.runId);
      activeProvider = stream;
      let profiling = false;
      const control = new StopDatabase(
        dsn,
        prefix + "-" + phase + "-holder",
        controller.signal,
        deadlineAt,
      );
      const waiterReader = new StopDatabase(
        dsn,
        prefix + "-" + phase + "-waiter",
        controller.signal,
        deadlineAt,
      );
      const appendReader = new StopDatabase(
        dsn,
        prefix + "-" + phase + "-append",
        controller.signal,
        deadlineAt,
      );
      const observations = new StopObservationGroup(controller.signal);
      const waiterPolling = new AbortController();
      const setupRefusal = new AbortController();
      let windowBegin: number | undefined;
      let locked = false;
      let release: Promise<void> | undefined;
      let suspension: string | undefined;
      let suspensionRequested = false;
      const suspensionRequestId = randomUUID();
      await withStopQueryEvidence({
        begin: sample.timestamps.setup!,
        sources: [observer, control, waiterReader, appendReader],
        record: (evidence) => Object.assign(sample, evidence),
        run: async () => {
          try {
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
                  "schema-identity",
                  "SELECT table_schema FROM information_schema.tables WHERE table_name='session_nodes' AND starts_with(table_schema,$1)",
                  [prefix],
                )
              ).rows;
              assert.equal(rows.length, 1);
              assert.match(rows[0]!.table_schema, /^[a-z][a-z0-9_]*$/);
              schema = '"' + rows[0]!.table_schema + '"';
            }
            const row = async (): Promise<StopRow> => {
              const rows = (
                await observer.query<StopRow>(
                  "target-row",
                  `SELECT current_session_id AS sid,status,entry_json::jsonb->>'lastRunId' AS run,entry_json::jsonb->>'activeWriterRunId' AS writer,entry_json::jsonb->>'lifecycleRunId' AS "lifecycleRunId",entry_json::jsonb->>'lifecycleRevision' AS "lifecycleRevision" FROM ${schema}.session_nodes WHERE session_key=$1`,
                  [key],
                )
              ).rows;
              assert.equal(rows.length, 1);
              assert.equal(rows[0]!.sid, sample.sessionId);
              return rows[0]!;
            };
            const sent = await rpc<{ runId: string; status: string }>("chat.send", {
              sessionKey: key,
              message: stream.message,
              idempotencyKey: sample.runId,
            });
            assert.equal(sent.runId, sample.runId);
            assert.equal(sent.status, "started");
            await poll(async () => stream.ready(), Boolean);
            sample.before = await pollStopEvidence({
              read: row,
              accepts: (value) =>
                Boolean(value.lifecycleRevision?.trim()) &&
                value.writer === sample.runId &&
                value.lifecycleRunId === sample.runId &&
                value.status !== "killed",
              reads: sample.startupReads,
              signal: controller.signal,
              deadlineAt,
            });
            sample.timestamps.startupDurable = performance.now();
            windowBegin = monotonicMicros();
            const beforeWork = await snapshot();
            sample.postgresSnapshots = { before: beforeWork };
            await control.connect();
            await waiterReader.connect();
            await appendReader.connect();
            if (options.profileOutput && phase === "sample") {
              await controlProfile("start", 1);
              profiling = true;
            }
            await control.query("begin-holder", "BEGIN");
            locked = true;
            const holders = (
              await control.query<{ pid: number }>(
                "lock-holder",
                `SELECT pg_backend_pid() AS pid FROM ${schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
                [otherId],
              )
            ).rows;
            assert.equal(holders.length, 1);
            const holder = holders[0]!.pid;
            const readAppendRows = async () =>
              (
                await appendReader.query<{ session_id: string; event_id: string }>(
                  "append-row",
                  `SELECT i.session_id,i.event_id FROM ${schema}.transcript_event_identities i
JOIN ${schema}.transcript_events e USING (session_id,seq)
WHERE i.session_id=$1 AND i.event_type='message' AND e.message_role='assistant'`,
                  [otherId],
                )
              ).rows;
            const appendBefore = await readAppendRows();
            sample.appendBefore = appendBefore;
            const injection = observations.start(
              "inject",
              async () => {
                sample.timestamps.appendIssued = performance.now();
                try {
                  const reply = await rpc<{ messageId: string }>("chat.inject", {
                    sessionKey: other,
                    message: "Synthetic unrelated held insert.",
                  });
                  sample.timestamps.appendReply = performance.now();
                  sample.appendReply = { sessionId: otherId, messageId: reply.messageId };
                  return reply;
                } catch (error) {
                  sample.timestamps.appendRejected = performance.now();
                  if (sample.admission === "setup" && isStopInjectAdmissionRefusal(error)) {
                    setupRefusal.abort(error);
                  }
                  throw error;
                }
              },
              { cancelPeersOnFailure: false },
            );
            const append = observeIndependentStopAppend({
              sessionId: otherId,
              before: appendBefore,
              read: readAppendRows,
              reply: injection,
              reads: sample.appendReads,
              signal: AbortSignal.any([controller.signal, setupRefusal.signal]),
              deadlineAt,
            });
            void observations.start(
              "append-visibility",
              async () => {
                await append.visible;
                sample.timestamps.appendDurable = sample.appendReads.at(-1)!.completedAt;
              },
              { cancelPeersOnFailure: false },
            );
            void observations.start(
              "append-correlation",
              async () => {
                sample.appendCorrelation = { messageId: await append.correlated, matched: true };
              },
              { cancelPeersOnFailure: false },
            );
            const readWaiters = async () =>
              (
                await waiterReader.query<{
                  pid: number;
                  blockers: number[];
                  insert: boolean;
                  wait_event: string | null;
                  waited_ms: number | null;
                }>(
                  "blocker-witness",
                  "SELECT a.pid,pg_blocking_pids(a.pid) AS blockers,(a.query ~* 'insert') AS insert,a.wait_event,(SELECT extract(epoch FROM clock_timestamp()-min(l.waitstart))*1000 FROM pg_locks l WHERE l.pid=a.pid AND NOT l.granted)::float8 AS waited_ms FROM pg_stat_activity a WHERE a.application_name=$1 AND $2=ANY(pg_blocking_pids(a.pid))",
                  [application, holder],
                )
              ).rows;
            const waiters = await observations.start("initial-waiter", () =>
              pollStopEvidence({
                read: readWaiters,
                accepts: (rows) => rows.length === 1 && rows[0]?.waited_ms !== null,
                reads: sample.waiterReads,
                signal: AbortSignal.any([observations.signal, setupRefusal.signal]),
                deadlineAt,
              }),
            );
            setupRefusal.signal.throwIfAborted();
            assert.deepEqual(waiters[0]!.blockers, [holder]);
            assert.equal(waiters[0]!.insert, true);
            assert(typeof waiters[0]!.waited_ms === "number" && waiters[0]!.waited_ms >= 0);
            sample.blocker = {
              holder,
              waiter: waiters[0]!.pid,
              waitEvent: waiters[0]!.wait_event,
              initialWaitedMs: waiters[0]!.waited_ms,
            };
            assert.equal(sample.providerRequests, 1);
            assert.equal(sample.providerOpen, 1, "Provider stream closed before Stop issue");
            assert.equal(sample.providerClosures.length, 0, "Provider closed during setup");
            sample.providerStreamAtIssue = stream.issue().streamId;
            sample.timestamps.issue = performance.now();
            sample.admission = "stop-requested";
            const stoppedRequest = observeStopReply(
              rpc("chat.abort", {
                sessionKey: key,
                runId: sample.runId,
                userInitiated: true,
              }),
              sample.runId,
            );
            sample.timestamps.releaseScheduled = sample.timestamps.issue + sample.holdMs;
            release = observations.start("release", async () => {
              try {
                await releaseStopLock({
                  scheduledAt: sample.timestamps.releaseScheduled!,
                  signal: controller.signal,
                  timestamps: sample.timestamps,
                  holder: control,
                });
                locked = false;
              } finally {
                waiterPolling.abort();
              }
              sample.releaseWitness = latestCompletedStopRead(
                sample.waiterReads,
                sample.timestamps.releaseIssued!,
              );
              const witness = sample.releaseWitness?.value?.[0];
              sample.blocker!.beforeReleaseWaitedMs = witness?.waited_ms ?? undefined;
              if (
                !(
                  sample.releaseWitness?.matched &&
                  !sample.releaseWitness.error &&
                  sample.timestamps.releaseIssued! - sample.releaseWitness.issuedAt <= 100 &&
                  sample.releaseWitness.value?.length === 1 &&
                  witness?.pid === sample.blocker!.waiter &&
                  witness.blockers.length === 1 &&
                  witness.blockers[0] === holder &&
                  witness.insert &&
                  typeof witness.waited_ms === "number" &&
                  witness.waited_ms >= 0
                )
              ) {
                observations.failures.push({
                  operation: "release-witness",
                  error: "Latest completed release witness is missing, contradictory or stale",
                });
              }
            });
            void observations.start(
              "waiter-history",
              async () => {
                // This independent witness follows the holder through rollback, even if
                // the terminal or public observer fails. Invocation cancellation still wins.
                const signal = AbortSignal.any([controller.signal, waiterPolling.signal]);
                try {
                  while (!signal.aborted) {
                    await readStopEvidence(
                      readWaiters,
                      (rows) =>
                        rows.length === 1 &&
                        rows[0]?.pid === sample.blocker?.waiter &&
                        rows[0]?.blockers.length === 1 &&
                        rows[0]?.blockers[0] === holder,
                      sample.waiterReads,
                    );
                    await stopDelay(20, signal);
                  }
                } catch (error) {
                  if (!waiterPolling.signal.aborted || controller.signal.aborted) {
                    throw error;
                  }
                }
              },
              { cancelPeersOnFailure: false },
            );
            void observations.start("stop-reply", async () => {
              sample.reply = await stoppedRequest;
              sample.timestamps.replySettled = sample.reply.settledAt;
              if (sample.reply.receivedAt !== undefined) {
                sample.timestamps.reply = sample.reply.receivedAt;
              }
            });
            void observations.start("durable-terminal", async () => {
              await pollStopEvidence({
                read: row,
                accepts: (value) => ownsTerminalStop(value, sample),
                reads: sample.durableReads,
                signal: observations.signal,
                deadlineAt,
              });
              sample.timestamps.durable = sample.durableReads.at(-1)!.completedAt;
            });
            void observations.start("public-cancellation", () =>
              pollStopEvidence({
                read: async () => sample.providerCloses === 1 && sample.abortedEvents === 1,
                accepts: Boolean,
                reads: [],
                signal: observations.signal,
                deadlineAt,
              }),
            );
            await observations.settle();
            if (sample.timestamps.releaseCompleted !== undefined && sample.appendReply) {
              const { messageId } = sample.appendReply;
              void observations.start(
                "append-post-release",
                async () => {
                  await readStopEvidence(
                    readAppendRows,
                    (rows) => {
                      const ids = new Set(rows.map((entry) => entry.event_id));
                      return (
                        rows.every((entry) => entry.session_id === otherId) &&
                        rows.length === appendBefore.length + 1 &&
                        ids.size === rows.length &&
                        ids.has(messageId) &&
                        appendBefore.every(
                          (entry) => entry.event_id !== messageId && ids.has(entry.event_id),
                        )
                      );
                    },
                    sample.appendPostReleaseReads,
                  );
                  const fresh = sample.appendPostReleaseReads.at(-1)!;
                  assert(
                    fresh.issuedAt >= sample.timestamps.releaseCompleted!,
                    "Append verification preceded rollback acknowledgment",
                  );
                  assert(fresh.matched, "Post-release assistant append missing or ambiguous");
                  assert(
                    sample.timestamps.appendReply! >= sample.timestamps.releaseIssued!,
                    "Append reply received before release",
                  );
                  const first = sample.appendReads.find((read) => read.matched && !read.error);
                  assert(
                    first && first.completedAt >= sample.timestamps.releaseIssued!,
                    "Append became visible before release",
                  );
                },
                { cancelPeersOnFailure: false },
              );
              await observations.settle();
            }
            sample.failures.push(...observations.failures);
            sample.timestamps.observationsJoined = performance.now();
            suspensionRequested = true;
            sample.timestamps.drainIssued = performance.now();
            suspension = (
              await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
                requestId: suspensionRequestId,
                drain: true,
                terminalPolicy: "preserve",
              })
            ).suspensionId;
            await pollStopEvidence({
              read: async () => {
                const { status, writeCustody } = await rpc<Drain>("gateway.suspend.status", {
                  suspensionId: suspension,
                  includeLifecycle: true,
                });
                return {
                  status,
                  writeCustody: writeCustody.map(({ phase: custodyPhase, count }) => ({
                    phase: custodyPhase,
                    count,
                  })),
                };
              },
              accepts: (value) => value.status === "ready" && value.writeCustody.length === 0,
              reads: sample.drainReads,
              deadlineAt,
              signal: controller.signal,
            });
            sample.timestamps.ready = performance.now();
            sample.final = await row();
            const afterWork = await snapshot();
            sample.postgresSnapshots.after = afterWork;
            sample.window = { begin: windowBegin, end: monotonicMicros() };
            sample.postgres = diffPostgresWork(beforeWork, afterWork);
            if (profiling) {
              sample.cpuProfile = await controlProfile("stop", 2);
              profiling = false;
            }
            assert(
              ownsTerminalStop(sample.final, sample),
              "Final Stop row lacks terminal ownership",
            );
            assert.equal(sample.providerRequests, 1);
            stream.checkClosed();
            assert.equal(sample.providerCloses, 1);
            assert.equal(sample.abortedEvents, 1);
            assert(
              sample.timestamps.publicAborted! >= sample.timestamps.issue!,
              "Public abort preceded Stop issue",
            );
            assert(
              sample.reply &&
                (sample.reply.kind === "positive" || sample.reply.kind === "negative"),
              "No valid target Stop reply observed",
            );
            if (phase === "warmup") {
              assert(sample.reply.ok, "Warmup Stop was not successful");
              const sequence = randomUUID();
              const request = path.join(
                observationDirectory,
                `${gatewayPid}.snapshot-request.json`,
              );
              await fs.writeFile(request + ".tmp", JSON.stringify({ sequence }), { mode: 0o600 });
              await fs.rename(request + ".tmp", request);
              const checkpoint = await poll(
                async () => {
                  try {
                    const value: unknown = JSON.parse(
                      await fs.readFile(
                        path.join(observationDirectory, `${gatewayPid}.snapshot-reply.json`),
                        "utf8",
                      ),
                    );
                    assert(value && typeof value === "object", "Invalid host checkpoint");
                    return value as { sequence?: unknown; observations?: unknown };
                  } catch (error) {
                    if (
                      error &&
                      typeof error === "object" &&
                      "code" in error &&
                      error.code === "ENOENT"
                    ) {
                      return undefined;
                    }
                    throw error;
                  }
                },
                (value) => value?.sequence === sequence,
              );
              sample.host = selectStopHostWindow(
                checkpoint!.observations,
                gatewayPid,
                sample.window.begin,
                sample.window.end,
              );
            }
          } catch (error) {
            for (const failure of observations.failures) {
              if (!sample.failures.includes(failure)) {
                sample.failures.push(failure);
              }
            }
            sample.failures.push({ operation: "sample", error: stopError(error) });
          } finally {
            if (windowBegin !== undefined) {
              sample.window ??= { begin: windowBegin, end: monotonicMicros() };
            }
            sample.observationEnded = true;
            observations.stop();
            waiterPolling.abort();
            const finish = async (operation: string, work: () => Promise<unknown>) => {
              try {
                await work();
              } catch (error) {
                sample.cleanupFailures.push({ operation, error: stopError(error) });
              }
            };
            await finish("release-join", async () => {
              await release;
            });
            if (locked) {
              await finish("holder-rollback", async () => {
                await control.query("cleanup-holder", "ROLLBACK", undefined, true);
                locked = false;
              });
            }
            await finish("holder-close", () => control.close());
            await observations.settle();
            for (const failure of observations.failures) {
              if (!sample.failures.includes(failure)) {
                sample.failures.push(failure);
              }
            }
            if (profiling) {
              await finish("profile-stop", () => controlProfile("stop", 2));
            }
            client.setDeadlineAt(performance.now() + 10_000);
            if (suspensionRequested && !suspension) {
              await finish("reconcile-suspension", async () => {
                suspension = (
                  await client.request<{ suspensionId: string }>(
                    "gateway.suspend.prepare",
                    {
                      requestId: suspensionRequestId,
                      drain: true,
                      terminalPolicy: "preserve",
                    },
                    5_000,
                  )
                ).suspensionId;
              });
            }
            if (suspension) {
              await finish("resume", () =>
                client.request("gateway.suspend.resume", { suspensionId: suspension }, 5_000),
              );
            }
            client.setDeadlineAt(deadlineAt);
            await finish("waiter-close", () => waiterReader.close());
            await finish("append-close", () => appendReader.close());
            if (
              sample.timestamps.issue !== undefined &&
              sample.timestamps.releaseIssued !== undefined
            ) {
              sample.durableCoverage = stopReadCoverage(
                sample.durableReads,
                sample.timestamps.issue,
                sample.timestamps.releaseIssued,
                undefined,
                deadlineAt,
              );
            }
          }
        },
      });
      if (phase === "warmup") {
        try {
          assertStopWarmupEvidence(sample);
        } catch (error) {
          sample.failures.push({ operation: "warmup-admission", error: stopError(error) });
        }
      } else {
        try {
          assertStopReleaseTiming(sample.timestamps);
        } catch (error) {
          sample.failures.push({ operation: "release-admission", error: stopError(error) });
        }
      }
      if (sample.failures.length || sample.cleanupFailures.length) {
        errors.push(
          ...sample.failures.map((entry) => `${entry.operation}: ${entry.error}`),
          ...sample.cleanupFailures.map((entry) => `cleanup ${entry.operation}: ${entry.error}`),
        );
        break;
      }
    }
  } catch (error) {
    errors.unshift(reportError(error));
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  if (gatewayGeneration && hostCapturePath && cleanup.gatewayJoined) {
    const gatewayPid = gatewayGeneration.pid;
    if (options.profileOutput) {
      try {
        await fs.cp(observationDirectory, path.resolve(options.profileOutput), {
          recursive: true,
          errorOnExist: true,
          force: false,
        });
      } catch (error) {
        errors.push(reportError(error));
      }
    }
    try {
      const observations: unknown = JSON.parse(await fs.readFile(hostCapturePath, "utf8"));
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
    schemaVersion: 2,
    scenario: "postgres-stop-cancel",
    valid: errors.length === 0,
    errors,
    phases,
    setupTimings,
    cache: options.warm ? "after-one-cancellation" : "first-cancellation",
    pollIntervalMs: 20,
    samples,
    cleanup,
    gatewayExit,
    gatewayGeneration,
    gatewayReadiness,
    nativeOwner,
    stopSucceeded:
      samples.some((sample) => sample.phase === "sample") &&
      samples.every((sample) => sample.reply?.ok === true),
    hostBefore,
    hostAfter: readGatewayBenchHostCounters(),
    databaseVersion,
    attributionComplete:
      samples.length > 0 &&
      samples.every(
        (sample) => sample.postgres?.coverage.complete && sample.host?.coverage.complete,
      ),
    phaseAttribution:
      "host reservation/worker events, sampled process and main-thread resources, per-role server planning/execution/explicit COMMIT totals, and observed row-origin lock waits; layers are not additive",
    diagnosticProfiling: Boolean(options.profileOutput),
    profileOutput: options.profileOutput ? path.resolve(options.profileOutput) : undefined,
    performanceQualification: false,
  };
}
