import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { otelTraceConfig } from "../../test/e2e/qa-lab/runtime/otel-runtime.test-support.js";
import { startLocalOtlpReceiver } from "../../test/e2e/qa-lab/runtime/otel-test-support.js";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { resolvePendingFinalDeliveryCompletion } from "../auto-reply/reply/pending-final-delivery.js";
import { cliRecoveryEntrypoints } from "../cli/cli-entrypoint.test-support.js";
import { runCliProcessChild } from "../cli/cli-process-child.test-helpers.js";
import { runStartupConfigPreflight } from "../commands/startup-config-preflight.js";
import { getRuntimeConfig } from "../config/config.js";
import { resetConfigRuntimeState } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getDatabaseProcessRole } from "../infra/database-engine/admission-scope.js";
import { resetDatabaseEngineSelectionForTest } from "../infra/database-engine/context.test-support.js";
import { computeBackoffMs } from "../infra/delivery-recovery.shared.js";
import { migrateLegacyDesktopStreamOptOuts } from "../infra/device-pairing-node-desktop-migration.js";
import {
  areDiagnosticsEnabledForProcess,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { markFinal } from "../infra/outbound/delivery-completion.shard-test-support.js";
import { enqueueDeliveryOnce } from "../infra/outbound/delivery-queue-storage.js";
import type { QueuedDelivery } from "../infra/outbound/delivery-queue-types.js";
import { dropPostgresTestSchemas } from "../infra/postgres-sync/schema-cleanup.test-support.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { refreshCostUsageCacheForAgent } from "../infra/session-cost-usage-aggregation.js";
import { resetLogger } from "../logging/logger.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createExporterDiagnosticsForTest } from "../plugins/service-diagnostics.test-support.js";
import { clearSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { withSecureTestNodeCommand } from "../secrets/test-node-command.test-support.js";
import type { SessionsUsageResult } from "../shared/usage-types.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../state/openclaw-state-worker-store.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withEnvAsync } from "../test-utils/env.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { writeSinkPlugin } from "./gateway.sessions-send-provenance.transport.test-support.js";
import {
  createDeliveryCrashPreload,
  createDeliveryCrashReader,
  readPostgresAnchor,
} from "./server-database-engine-delivery-crash.test-support.js";
import { installGatewayDatabaseEngine } from "./server-database-engine.js";
import { writeUsage } from "./server-methods/usage.test-support.js";
import { prepareGatewayServerBootstrap } from "./server-startup-bootstrap.js";
import { loadGatewayWorkerEnvironmentStartupState } from "./server-worker-environment-startup.js";
import { createWorkerStartupRuntime } from "./server-worker-environment-startup.runtime.test-support.js";
import { startGatewayServer } from "./server.js";
import { createSessionGoalFixture } from "./session-goal.test-support.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";
import { startClaimedGateway } from "./test-helpers.listener.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const DSN_ENV = "OPENCLAW_PGPREP_BOOTSTRAP_DSN";
const PREFIX = `pgprep_boot_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const PREFS_PATH = "/synthetic/postgres-bootstrap";
const splitReader = getEnvironmentData("openclaw.test.state.conformance.reader");

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

async function bootstrap() {
  const preflight = await runStartupConfigPreflight({ gateway: true, observe: false });
  expect(preflight.snapshot.valid).toBe(true);
  await using caches = new AsyncDisposableStack();
  caches.use(preflight.pluginCache);
  const log = createSubsystemLogger("gateway/postgres-bootstrap-test");
  const prepared = await prepareGatewayServerBootstrap({
    port: 18789,
    opts: {
      startupConfigSnapshotRead: preflight,
      bind: "loopback",
      controlUiEnabled: false,
      sidecarStartup: "defer",
    },
    log,
    logSecrets: log,
    loadWorkerEnvironmentStartupModule: () => import("./server-worker-environment-startup.js"),
    formatRuntimeGatewayAuthTokenWarning: () => "unused",
  });
  prepared.startupTrace.close();
  return prepared.configSnapshot;
}

describe.skipIf(!connection)("Gateway PostgreSQL shared-state bootstrap", () => {
  const client = new pg.Client({ connectionString: connection });
  let state: OpenClawTestState | undefined;

  beforeAll(() => client.connect());
  afterAll(() => client.end());

  async function queryRows<T extends pg.QueryResultRow>(sql: string, values: unknown[]) {
    return (await client.query<T>(sql, values)).rows;
  }
  async function bootstrapped(execCommand?: string) {
    const current = await fixture(connection, execCommand);
    const snapshot = await bootstrap();
    await closeStateDatabaseForTest();
    const anchor = await readPostgresAnchor(current);
    if (!anchor) {
      throw new Error("Gateway bootstrap did not open shared state");
    }
    return { current, snapshot, anchor };
  }
  afterEach(async () => {
    clearSecretsRuntimeSnapshot();
    resetConfigRuntimeState();
    await closeStateDatabaseForTest();
    try {
      await state?.restoreEnv();
      await dropPostgresTestSchemas(client, PREFIX);
    } finally {
      await state?.cleanup();
      state = undefined;
      resetLogger();
      resetDatabaseEngineSelectionForTest();
    }
  });

  async function fixture(dsn = connection ?? "", execCommand?: string): Promise<OpenClawTestState> {
    state = await createOpenClawTestState({
      label: "gateway-postgres-bootstrap",
      env: {
        [DSN_ENV]: dsn,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        OPENCLAW_GATEWAY_RESTART_TRACE: "0",
        OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
        OPENCLAW_SKIP_CANVAS_HOST: "1",
        OPENCLAW_SKIP_CHANNELS: "1",
        OPENCLAW_SKIP_CRON: "1",
        OPENCLAW_SKIP_GMAIL_WATCHER: "1",
        OPENCLAW_SKIP_PROVIDERS: "1",
        OPENCLAW_TEST_MINIMAL_GATEWAY: "1",
        VITEST: "1",
      },
    });
    await state.writeConfig({
      database: {
        engine: "postgres",
        postgres: {
          connection: execCommand
            ? { source: "exec", provider: "database", id: "connection" }
            : { source: "env", provider: "default", id: DSN_ENV },
          schemaPrefix: PREFIX,
        },
      },
      ...(execCommand
        ? {
            secrets: {
              providers: {
                database: {
                  source: "exec",
                  command: execCommand,
                  args: [
                    "-e",
                    "process.stdin.resume(); require('node:fs').appendFileSync(process.env.OPENCLAW_PGPREP_EXEC_CALLS, 'resolved\\n'); process.stdout.write(process.env.OPENCLAW_PGPREP_BOOTSTRAP_DSN)",
                  ],
                  passEnv: [DSN_ENV],
                  env: { OPENCLAW_PGPREP_EXEC_CALLS: state.path("exec-calls.log") },
                  jsonOnly: false,
                },
              },
            },
          }
        : {}),
      gateway: {
        mode: "local",
        auth: { mode: "token", token: "postgres-bootstrap-synthetic-token" },
        controlUi: { enabled: false },
      },
      plugins: { enabled: false },
      skills: { load: { watch: false } },
    });
    return state;
  }

  it
    .skipIf(typeof splitReader !== "string")
    .for([
      "gateway run",
      "gateway run installation",
      "gateway run cron",
      "gateway run cron online",
      "gateway run revoke",
      ...(typeof splitReader === "string" &&
      new URL(splitReader).searchParams.get("host")?.startsWith("/")
        ? ["gateway run recovery" as const]
        : []),
      "agents add retained",
      "doctor --fix writer only",
      "doctor --fix online",
      "doctor --fix offline",
    ] as const)(
    "admits an existing split PostgreSQL store through %s",
    { timeout: 480_000 },
    async (mode, { signal }) => {
      const replica = splitReader;
      if (typeof replica !== "string") {
        throw new Error("Expected streaming reader");
      }
      const node = resolveTestNodeExecPath();
      const readerKey = "OPENCLAW_PGPREP_READER_DSN";
      const instance = await createOpenClawTestInstance({
        name: "postgres-split-cli",
        signal,
        entrypoint: resolveRuntimeWorkerArgv(
          resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli),
          node,
        ),
        gatewayCommandPrefix: [node],
        gatewayArgs: ["run"],
        env: {
          [DSN_ENV]: connection,
          [readerKey]: mode.endsWith("online")
            ? replica
            : "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
          OPENCLAW_SKIP_CHANNELS: "1",
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
          OPENCLAW_SKIP_CRON: mode.startsWith("gateway run ") ? undefined : "1",
          OPENCLAW_SKIP_GMAIL_WATCHER: "1",
          OPENCLAW_SKIP_PROVIDERS: "1",
          OPENCLAW_NO_RESPAWN: "1",
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        },
        config: {
          database: {
            engine: "postgres",
            postgres: {
              connection: { source: "env", provider: "default", id: DSN_ENV },
              schemaPrefix: PREFIX,
            },
          },
          gateway: { mode: "local", controlUi: { enabled: false } },
          plugins: { enabled: false },
          skills: { load: { watch: false } },
        },
      });
      try {
        const current = instance.state;
        current.applyEnv();
        const { sourceConfig } = await bootstrap();
        const { withEngineStoreAdmission } =
          await import("../infra/database-engine/admission-scope.js");
        const { createUpdateRun, finishUpdateRun, recordUpdateRunStep } =
          await import("../infra/update-run-ledger.js");
        const warning = "split-history-fixture";
        let reconnect: (() => Promise<void>) | undefined;
        let deliveryId: string | undefined;
        if (mode === "gateway run recovery") {
          const target = new URL(replica);
          const socketDir = target.searchParams.get("host");
          if (!socketDir) {
            throw new Error("Recovery needs the test socket directory");
          }
          const alias = path.join(current.home, "standby");
          target.searchParams.set("host", alias);
          instance.env[readerKey] = target.href;
          reconnect = () => fs.symlink(socketDir, alias, "dir");
          const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: current.env });
          await replaceSessionEntry(
            { agentId: "main", sessionKey: "agent:main:split-retry", storePath },
            { sessionId: randomUUID(), updatedAt: Date.now() },
          );
          await closeOpenClawAgentDatabasesAsync(current.stateDir);
          const { enqueueClaimedSessionDelivery, failSessionDelivery } =
            await import("../infra/session-delivery-queue-storage.js");
          const queue = captureOpenClawStateWorkerContext({ env: current.env });
          const media = "https://example.test/queued.txt";
          const entry = await enqueueClaimedSessionDelivery(
            {
              kind: "agentTurn",
              sessionKey: "agent:main:split-retry",
              messageId: "recovery-proof",
              expectedMediaUrls: [media],
              preparedMediaBlocks: { [media]: [{ type: "text", text: "reader recovery proof" }] },
              route: { channel: "webchat", to: "fixture", chatType: "direct" },
              inputProvenance: { kind: "inter_session" },
              sourceReplyDeliveryMode: "automatic",
              completionRetention: "permanent",
            },
            25000,
            queue,
          );
          deliveryId = entry.id;
          await failSessionDelivery(entry.id, "fixture retry", queue);
        }
        if (mode.startsWith("gateway run cron")) {
          const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: current.env });
          await replaceSessionEntry(
            { agentId: "main", sessionKey: "agent:main:split-cron", storePath },
            { sessionId: randomUUID(), updatedAt: Date.now() },
          );
          await closeOpenClawAgentDatabasesAsync(current.stateDir);
        }
        let testDevice: string | undefined;
        let otherDevice: string | undefined;
        if (mode === "gateway run installation" || mode === "gateway run revoke") {
          const { loadOrCreateDeviceIdentity, publicKeyRawBase64UrlFromPem } =
            await import("../infra/device-identity.js");
          const { requestDevicePairing } = await import("../infra/device-pairing.js");
          const { approveDevicePairing } = await import("../infra/device-pairing-approval.js");
          const { storeDeviceAuthToken } = await import("../infra/device-auth-store.js");
          const pairDevice = async (scopes: string[], identityKey?: string) => {
            const identity = loadOrCreateDeviceIdentity({
              identityKey,
              env:
                mode === "gateway run revoke"
                  ? { ...current.env, OPENCLAW_STATE_DIR: current.path("revoke-device") }
                  : current.env,
            });
            const pending = await requestDevicePairing({
              deviceId: identity.deviceId,
              publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
              platform: process.platform,
              role: "operator",
              scopes,
              silent: true,
            });
            const approved = await approveDevicePairing(pending.request.requestId, {
              callerScopes: scopes,
            });
            const token =
              approved?.status === "approved" ? approved.device.tokens?.operator?.token : undefined;
            if (!token) {
              throw new Error("Missing test pairing approval");
            }
            if (mode === "gateway run revoke") {
              return identity.deviceId;
            }
            await storeDeviceAuthToken({
              deviceId: identity.deviceId,
              role: "operator",
              token,
              scopes,
              env: current.env,
            });
            return undefined;
          };
          if (mode === "gateway run revoke") {
            otherDevice = await pairDevice(["operator.read"], "read-target");
            testDevice = await pairDevice(["operator.pairing"], "pairing-target");
          } else {
            await pairDevice(["operator.read"]);
          }
        }
        if (mode === "agents add retained") {
          const { openOpenClawAgentDatabase } = await import("../state/openclaw-agent-db.js");
          withEngineStoreAdmission(() =>
            openOpenClawAgentDatabase({ agentId: "keeper", env: current.env }),
          );
          await closeOpenClawAgentDatabasesAsync();
        } else if (!mode.startsWith("gateway run")) {
          withEngineStoreAdmission(() => {
            const { runId } = createUpdateRun({ trigger: "cli" });
            recordUpdateRunStep(runId, {
              step: "warning:openclaw doctor",
              status: "completed",
              detail: warning,
              endedAtMs: Date.now(),
            });
            finishUpdateRun(runId, { status: "succeeded" });
          });
        }
        await closeStateDatabaseForTest();
        const anchor = await readPostgresAnchor(current);
        expect(anchor).toBeDefined();
        await current.writeConfig({
          ...sourceConfig,
          ...(mode.startsWith("gateway run ") ? { agents: { entries: { main: {} } } } : {}),
          database: {
            ...sourceConfig.database,
            postgres: {
              ...sourceConfig.database?.postgres,
              ...(mode.endsWith("installation") ? { ownership: "installation" as const } : {}),
              ...(mode.endsWith("writer only")
                ? {}
                : {
                    readConnection: { source: "env" as const, provider: "default", id: readerKey },
                  }),
            },
          },
        });
        delete instance.env.NODE_OPTIONS;
        delete instance.env.VITEST;
        delete instance.env.NODE_ENV;
        if (mode === "agents add retained") {
          const retainedPath = resolveOpenClawAgentSqlitePath({
            agentId: "keeper",
            env: current.env,
          });
          const retained = await readPostgresAnchor(current, retainedPath);
          expect(retained).toBeDefined();
          const args = [
            "agents",
            "add",
            "keeper",
            "--non-interactive",
            "--workspace",
            path.join(current.stateDir, "workspace-keeper"),
            "--json",
          ];
          const result = await instance.cli(args, { execPath: node, timeoutMs: 60000 });
          expect(result.code).toBe(0);
          expect(JSON.parse(result.stdout)).toMatchObject({ agentId: "keeper" });
          expect(await readPostgresAnchor(current, retainedPath)).toEqual(retained);
        } else if (mode.startsWith("gateway run")) {
          await instance.startGateway();
          expect(instance.child?.pid).toBeGreaterThan(0);
          expect(instance.readiness.at(-1)?.outcome).toBe("ready");
          if (!mode.endsWith("online")) {
            expect(instance.logs()).toContain("PostgreSQL reader: unreachable (blocked)");
            expect(instance.logs()).toContain("Device pairing preload deferred");
          }
          if (reconnect && deliveryId && anchor) {
            const pid = instance.child?.pid;
            const readQueue = () =>
              queryRows(
                `SELECT status FROM ${quoteIdentifier(anchor.namespace)}.delivery_queue_entries WHERE queue_name='session' AND id=$1`,
                [deliveryId],
              );
            expect(await readQueue()).toEqual([{ status: "pending" }]);
            await reconnect();
            await expect
              .poll(
                async () =>
                  (
                    await instance.cli(["cron", "list", "--all", "--json"], {
                      execPath: node,
                      timeoutMs: 30000,
                    })
                  ).code,
                { timeout: 40000, interval: 500 },
              )
              .toBe(0);
            const create = await instance.cli(
              [
                "gateway",
                "call",
                "sessions.create",
                "--params",
                JSON.stringify({
                  key: "agent:main:after-recovery",
                  agentId: "main",
                  label: "Recovered",
                }),
                "--json",
              ],
              { execPath: node, timeoutMs: 30000 },
            );
            expect(create.code).toBe(0);
            expect(JSON.parse(create.stdout)).toMatchObject({ key: "agent:main:after-recovery" });
            await expect
              .poll(readQueue, { timeout: 50000, interval: 500 })
              .toEqual([{ status: "completed" }]);
            expect(instance.child?.pid).toBe(pid);
            expect(instance.logs().includes("agent database remains degraded")).toBe(false);
            await instance.stopGateway();
            return;
          }
          if (mode.startsWith("gateway run cron") || mode === "gateway run revoke") {
            const checkCommand = (
              name: string,
              result: { code: number | null; stderr: string },
            ) => {
              const reason = result.stderr.match(
                /reader blocked: [a-z-]+|sessions remain unavailable|session access facts are unavailable|agent database [a-z-]+|timed out|timeout|invalid params|permission denied|not connected|gateway unavailable/iu,
              )?.[0];
              expect(result.code, reason ? name + ": " + reason : name).toBe(0);
            };
            const call = (method: string, params: Record<string, unknown>) =>
              instance.cli(
                [
                  "gateway",
                  "call",
                  method,
                  "--params",
                  JSON.stringify(params),
                  "--timeout",
                  "30000",
                  "--json",
                ],
                { execPath: node, timeoutMs: 60000 },
              );
            if (mode === "gateway run revoke") {
              expect(testDevice).toBeDefined();
              expect(otherDevice).toBeDefined();
              const denied = await call("device.token.revoke", {
                deviceId: otherDevice,
                role: "operator",
              });
              expect(denied.code).not.toBe(0);
              expect(instance.logs().includes("reason=caller-missing-scope")).toBe(true);
              const revoked = await call("device.token.revoke", {
                deviceId: testDevice,
                role: "operator",
              });
              checkCommand("device.token.revoke", revoked);
              expect(JSON.parse(revoked.stdout)).toMatchObject({
                deviceId: testDevice,
                role: "operator",
              });
              await instance.stopGateway();
              return;
            }
            const created = await call("sessions.create", {
              key: "agent:main:split-created",
              agentId: "main",
              label: "Offline create",
            });
            checkCommand("sessions.create", created);
            expect(JSON.parse(created.stdout)).toMatchObject({ key: "agent:main:split-created" });
            const patched = await call("sessions.patch", {
              key: "agent:main:split-cron",
              label: "Offline patch",
            });
            checkCommand("sessions.patch", patched);
            const agentAnchor = await readPostgresAnchor(
              current,
              resolveOpenClawAgentSqlitePath({ agentId: "main", env: current.env }),
            );
            if (!agentAnchor || !anchor) {
              throw new Error("Missing seeded PostgreSQL store");
            }
            const sessions = await queryRows(
              `SELECT session_key, entry_json::jsonb->>'label' AS label FROM ${quoteIdentifier(agentAnchor.namespace)}.session_nodes WHERE session_key IN ($1,$2) ORDER BY session_key`,
              ["agent:main:split-created", "agent:main:split-cron"],
            );
            expect(sessions).toEqual([
              { session_key: "agent:main:split-created", label: "Offline create" },
              { session_key: "agent:main:split-cron", label: "Offline patch" },
            ]);
            const add = await instance.cli(
              [
                "cron",
                "add",
                "--name",
                "offline-cron",
                "--every",
                "1d",
                "--agent",
                "main",
                "--session",
                "session:agent:main:split-cron",
                "--message",
                "fixture",
                "--no-deliver",
                "--disabled",
                "--json",
              ],
              { execPath: node, timeoutMs: 60000 },
            );
            checkCommand("cron add with session", add);
            const job = JSON.parse(add.stdout);
            expect(job).toMatchObject({ name: "offline-cron", enabled: false });
            const update = await call("cron.update", {
              id: job.id,
              patch: { name: "changed-cron", sessionTarget: "session:agent:main:split-cron" },
            });
            checkCommand("cron.update", update);
            const readJob = () =>
              queryRows(
                `SELECT name FROM ${quoteIdentifier(anchor.namespace)}.cron_jobs WHERE job_id=$1`,
                [job.id],
              );
            expect(await readJob()).toEqual([{ name: "changed-cron" }]);
            const list = await instance.cli(["cron", "list", "--all", "--json"], {
              execPath: node,
              timeoutMs: 60000,
            });
            if (mode.endsWith("online")) {
              checkCommand("cron list online", list);
              expect(JSON.parse(list.stdout).jobs).toContainEqual(
                expect.objectContaining({ id: job.id, name: "changed-cron" }),
              );
            } else {
              expect(list.code).not.toBe(0);
              expect(list.stderr).toMatch(/reader blocked/i);
            }
            const remove = await call("cron.remove", { id: job.id });
            checkCommand("cron.remove", remove);
            expect(await readJob()).toEqual([]);
            const plain = await instance.cli(
              [
                "cron",
                "add",
                "--name",
                "default-target",
                "--every",
                "1d",
                "--message",
                "fixture",
                "--disabled",
                "--no-deliver",
                "--json",
              ],
              { execPath: node, timeoutMs: 60000 },
            );
            checkCommand("cron add without session", plain);
            const plainJob = JSON.parse(plain.stdout);
            expect(plainJob).toMatchObject({ name: "default-target", enabled: false });
            checkCommand(
              "cron.remove default target",
              await call("cron.remove", { id: plainJob.id }),
            );
            if (mode.endsWith("online")) {
              await instance.stopGateway();
              return;
            }
          }
          if (mode.endsWith("installation")) {
            const { probeGateway } = await import("./probe.js");
            const paired = await probeGateway({
              url: instance.url,
              env: current.env,
              timeoutMs: 10000,
              detailLevel: "presence",
              auth: { token: instance.gatewayToken },
            });
            expect.soft(paired.error).toBeNull();
            expect.soft(paired.ok).toBe(true);
            const json = await instance.cli(["status", "--json"], {
              execPath: node,
              timeoutMs: 60000,
            });
            expect.soft(json.code).toBe(0);
            if (!json.code) {
              expect(JSON.parse(json.stdout)).toMatchObject({
                partial: true,
                databaseReader: { reason: "unreachable" },
                gateway: { reachable: true },
                collection: {
                  notCollected: expect.arrayContaining([
                    expect.objectContaining({ fields: ["updateRunStatus", "backups"] }),
                  ]),
                },
                sessions: { count: null },
                unavailable: ["sessions", "heartbeat", "channelSummary", "queuedSystemEvents"],
              });
            }
            const deep = await instance.cli(["status", "--deep"], {
              execPath: node,
              timeoutMs: 60000,
            });
            expect.soft(deep.code).toBe(0);
            expect.soft(deep.stdout).toContain("Security audit");
            expect.soft(deep.stdout).toMatch(/Health|Checks/);
            expect(deep.stdout).toMatch(/PostgreSQL reader.*unreachable/i);
            const report = await instance.cli(["status"], { execPath: node, timeoutMs: 60000 });
            expect.soft(report.code).toBe(0);
            expect.soft(report.stdout).toMatch(/PostgreSQL reader.*unreachable/i);
            for (const section of [
              "sessions",
              "heartbeat",
              "channelSummary",
              "queuedSystemEvents",
            ]) {
              expect(report.stdout).toContain(section + ": unavailable");
            }
          }
          const status = await instance.cli(["gateway", "call", "status", "--json"], {
            execPath: node,
            timeoutMs: 30000,
          });
          expect(status.code).toBe(0);
          expect(JSON.parse(status.stdout)).toMatchObject({
            partial: true,
            databaseReader: { reason: "unreachable" },
            sessions: { count: null },
            heartbeat: { defaultAgentId: null },
            unavailable: ["sessions", "heartbeat", "channelSummary", "queuedSystemEvents"],
            channelSummary: null,
            queuedSystemEvents: null,
          });
          await instance.stopGateway();
        } else {
          const result = await instance.cli(["doctor", "--fix", "--non-interactive"], {
            execPath: node,
            timeoutMs: 420_000,
          });
          const output = result.stdout + result.stderr;
          expect.soft(result.code).toBe(0);
          expect
            .soft(
              output.match(
                /reconciliation could not complete|wrong-instance|warning could not be saved|missing update_runs/,
              )?.[0],
            )
            .toBeUndefined();
          expect(output.includes(warning)).toBe(true);
        }
        expect(await readPostgresAnchor(current)).toEqual(anchor);
      } finally {
        await closeStateDatabaseForTest();
        await instance.state.restoreEnv();
        await instance.cleanup();
      }
    },
  );

  it("reports invalid config with exit 78 through gateway run on PostgreSQL and SQLite", async () => {
    const { current, snapshot } = await bootstrapped();
    const agents = { ownership: "explicit", entries: { main: {}, helper: {} } };
    await current.writeConfig({
      ...snapshot.sourceConfig,
      agents,
      gateway: { ...snapshot.sourceConfig.gateway, port: "invalid" },
    });
    const sqliteConfigPath = current.path("sqlite-invalid.json");
    await fs.writeFile(
      sqliteConfigPath,
      JSON.stringify({ gateway: { mode: "local", port: "invalid" }, agents }),
    );
    const diagnostic = "gateway.port: Invalid input: expected number, received string";
    const nodeExecutable = resolveTestNodeExecPath();
    for (const engine of ["sqlite", "postgres"]) {
      const result = await runCliProcessChild({
        nodeExecutable,
        timeoutMs: 30_000,
        nodeArgs: [
          ...resolveRuntimeWorkerArgv(
            resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli),
            nodeExecutable,
          ),
          "gateway",
          "run",
        ],
        env: {
          ...process.env,
          ...current.env,
          ...(engine === "sqlite"
            ? { OPENCLAW_CONFIG_PATH: sqliteConfigPath, OPENCLAW_STATE_DIR: current.path("sqlite") }
            : {}),
          NODE_ENV: undefined,
          NODE_OPTIONS: undefined,
          VITEST: undefined,
          VITEST_POOL_ID: undefined,
          VITEST_WORKER_ID: undefined,
          OPENCLAW_NO_RESPAWN: "1",
          OPENCLAW_HIDE_BANNER: "1",
        },
      });
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result, `${engine}: ${output}`).toMatchObject({ code: 78, signal: null });
      expect(output).toContain(diagnostic);
      expect(output).not.toContain("Cannot open PostgreSQL connection");
    }
  });

  it("resolves an exec DSN during bootstrap, captures workers' input, and reuses the anchor on restart", () =>
    withSecureTestNodeCommand(async (command) => {
      const { current, snapshot, anchor } = await bootstrapped(command);
      const callsPath = current.path("exec-calls.log");
      const initialResolutions = await fs.readFile(callsPath, "utf8");
      expect(initialResolutions).toContain("resolved\n");
      expect(await fs.readFile(current.configPath, "utf8")).not.toContain(connection);
      expect(anchor.namespace).toMatch(new RegExp(`^${PREFIX}_state_[a-f0-9]{16}$`, "u"));
      const metadata = await queryRows(
        `SELECT store_id FROM ${quoteIdentifier(anchor.namespace)}.openclaw_schema_meta WHERE store = $1`,
        ["state"],
      );
      expect(metadata).toEqual([{ store_id: anchor.storeId }]);
      const completion = await queryRows(
        `SELECT value_json FROM ${quoteIdentifier(anchor.namespace)}.config_machine_state WHERE state_key = $1`,
        [`webhookListeners:${current.configPath}`],
      );
      expect(completion).toEqual([{ value_json: "true" }]);

      await installGatewayDatabaseEngine(snapshot);
      expect(await migrateLegacyDesktopStreamOptOuts({}, current.stateDir)).toBe(0);
      expect(
        await queryRows(
          `SELECT status, report_json FROM ${quoteIdentifier(anchor.namespace)}.migration_runs WHERE id = $1`,
          ["node-desktop-stream-pairing-defaults-v1"],
        ),
      ).toEqual([
        { status: "completed", report_json: JSON.stringify({ retiredDesktopApprovals: 0 }) },
      ]);
      expect(await migrateLegacyDesktopStreamOptOuts({}, current.stateDir)).toBe(0);
      const workers = await loadGatewayWorkerEnvironmentStartupState();
      try {
        expect(workers.store.list()).toEqual([]);
        expect(await workers.placementStore.listAsync()).toEqual([]);
        const registry = createEmptyPluginRegistry();
        const runtime = await createWorkerStartupRuntime(workers, () => registry);
        try {
          expect(runtime.workerEnvironmentService).toBeDefined();
        } finally {
          await runtime.workerEnvironmentService?.stop();
        }
      } finally {
        await workers.store.close();
      }
      const context = captureOpenClawStateWorkerContext({ env: current.env });
      await withEnvAsync({ [DSN_ENV]: "postgresql://127.0.0.1:1/unreachable" }, async () => {
        await executeOpenClawStateWorker(context, {
          type: "machineState.write",
          input: { key: "tts.prefsPath", value: PREFS_PATH },
        });
        const read = await executeExistingOpenClawStateRead(
          { env: current.env },
          { type: "tts.prefsPath" },
          { context },
        );
        expect(read?.row?.value_json).toBe(JSON.stringify(PREFS_PATH));
        expect(await fs.readFile(callsPath, "utf8")).toBe(initialResolutions);
      });
      await closeStateDatabaseForTest();
      clearSecretsRuntimeSnapshot();
      resetConfigRuntimeState();
      resetDatabaseEngineSelectionForTest();

      await bootstrap();
      await closeStateDatabaseForTest();
      expect((await fs.readFile(callsPath, "utf8")).length).toBeGreaterThan(
        initialResolutions.length,
      );
      expect(await readPostgresAnchor(current)).toEqual(anchor);
      const persisted = await queryRows(
        `SELECT value_json FROM ${quoteIdentifier(anchor.namespace)}.config_machine_state WHERE state_key = $1`,
        ["tts.prefsPath"],
      );
      expect(persisted).toEqual([{ value_json: JSON.stringify(PREFS_PATH) }]);
    }));

  it.for(["receipt-before-ack", "acceptance-before-receipt", "response-lost"] as const)(
    "recovers a queued final after its Gateway dies at %s",
    { timeout: 90_000 },
    async (window, { signal }) => {
      const receiptCommitted = window === "receipt-before-ack";
      await using resources = new AsyncDisposableStack();
      type Boundary = { id: string; pid: number };
      const held = createDeferred<Boundary>();
      const recovered = createDeferred<Boundary>();
      const deliveries: Array<{ to: string; text: string }> = [];
      const summary = "Committed final result.";
      const server = createServer((request, response) => {
        void (async () => {
          const body = await readRequestText(request);
          if (request.method === "POST" && request.url === "/sink") {
            deliveries.push(JSON.parse(body));
            if (window === "response-lost") {
              response.destroy();
              return;
            }
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify({ channel: "telegram", messageId: "accepted-final" }));
          } else if (request.method === "POST" && request.url === "/held") {
            held.resolve(JSON.parse(body));
            response.writeHead(204).end();
          } else if (request.method === "POST" && request.url === "/recovered") {
            recovered.resolve(JSON.parse(body));
            response.writeHead(204).end();
          } else {
            response.writeHead(404).end();
          }
        })().catch((error: unknown) => response.writeHead(500).end(String(error)));
      });
      const serverUrl = await listenLoopback(server);
      resources.defer(() => closeHttpServer(server));
      const nodeExecutable = resolveTestNodeExecPath();
      const gatewayPrefix = [nodeExecutable];
      const instance = await createOpenClawTestInstance({
        name: "postgres-final-receipt-crash",
        signal,
        entrypoint: resolveRuntimeWorkerArgv(
          resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli),
          nodeExecutable,
        ),
        gatewayCommandPrefix: gatewayPrefix,
        env: {
          [DSN_ENV]: connection,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_GATEWAY_RESTART_TRACE: "0",
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_NO_RESPAWN: "1",
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
        config: {
          database: {
            engine: "postgres",
            postgres: {
              connection: { source: "env", provider: "default", id: DSN_ENV },
              schemaPrefix: PREFIX,
            },
          },
          gateway: { mode: "local" },
          skills: { load: { watch: false } },
        },
      });
      resources.defer(() => instance.cleanup());
      state = instance.state;
      const current = instance.state;
      current.applyEnv();
      const sinkPlugin = await writeSinkPlugin(current.workspaceDir, `${serverUrl}/sink`);
      const config: OpenClawConfig = {
        ...JSON.parse(await fs.readFile(current.configPath, "utf8")),
        agents: {
          defaults: {
            workspace: current.workspaceDir,
            skipBootstrap: true,
          },
          entries: { main: {} },
        },
        plugins: {
          allow: ["provenance-sink"],
          entries: { "provenance-sink": { enabled: true } },
          load: { paths: [sinkPlugin] },
          slots: { memory: "none" },
        },
        channels: {
          telegram: {
            enabled: true,
            botToken: "123456:isolated-proof",
            dmPolicy: "open",
            allowFrom: ["*"],
          },
        },
      };
      await current.writeConfig(config);
      delete instance.env.VITEST;
      delete instance.env.NODE_ENV;
      const preflight = await runStartupConfigPreflight({ gateway: true, observe: false });
      try {
        expect(preflight.snapshot.valid).toBe(true);
      } finally {
        await preflight.pluginCache?.[Symbol.asyncDispose]();
      }
      await closeOpenClawAgentDatabasesAsync(current.stateDir);
      await closeStateDatabaseForTest();
      const bootstrapAnchor = await readPostgresAnchor(current);
      if (!bootstrapAnchor) {
        throw new Error("Gateway startup did not persist its PostgreSQL anchor");
      }
      expect(
        await queryRows(
          `SELECT value_json FROM ${quoteIdentifier(bootstrapAnchor.namespace)}.config_machine_state WHERE state_key = $1`,
          [`webhookListeners:${current.configPath}`],
        ),
      ).toEqual([{ value_json: "true" }]);
      await installGatewayDatabaseEngine(preflight.snapshot, preflight.databaseEngineSelection);
      const sessionKey = "agent:main:final-receipt-crash";
      const target = "provenance-final-receipt-crash";
      const scope = {
        agentId: "main",
        sessionKey,
        storePath: resolveOpenClawAgentSqlitePath({ agentId: "main", env: current.env }),
      };
      const payloads = [{ text: summary }];
      const context = { channel: "telegram", to: target, accountId: "default" };
      const source: InternalSessionEntry = {
        sessionId: "final-receipt-crash",
        updatedAt: Date.now(),
      };
      await replaceSessionEntry(scope, source);
      await markFinal(scope, source, payloads, context);
      const completion = resolvePendingFinalDeliveryCompletion(payloads);
      if (!completion) {
        throw new Error("Missing queued pending-final completion");
      }
      await enqueueDeliveryOnce(
        { ...context, payloads, deliveryCompletion: completion, requiresProducerClaim: true },
        completion.deliveryId,
        current.stateDir,
      );
      await closeOpenClawAgentDatabasesAsync(current.stateDir);
      await closeStateDatabaseForTest();
      gatewayPrefix.push(
        "--import",
        createDeliveryCrashPreload({ window, id: completion.deliveryId, serverUrl }),
      );
      await instance.startGateway();
      const firstChild = instance.child!;
      const boundary = await withinTest(held.promise, signal);
      expect(boundary.pid).toBe(firstChild.pid);
      expect(boundary.id).toBe(completion.deliveryId);
      const anchor = await readPostgresAnchor(current);
      const agentAnchor = await readPostgresAnchor(
        current,
        resolveOpenClawAgentSqlitePath({ agentId: "main", env: current.env }),
      );
      if (!anchor || !agentAnchor) {
        throw new Error("Gateway final delivery did not persist both PostgreSQL anchors");
      }
      const { readEntry, readQueue } = createDeliveryCrashReader(
        client,
        anchor.namespace,
        agentAnchor.namespace,
        sessionKey,
        boundary.id,
      );
      const entry = await readEntry();
      expect(entry.sessionId).toEqual(expect.any(String));
      const queue = await readQueue();
      expect(queue).toMatchObject([{ status: "pending" }]);
      const queued: QueuedDelivery = JSON.parse(queue[0]!.entry_json);
      const expected = {
        intentId: expect.any(String),
        deliveries: [
          {
            id: boundary.id,
            state: receiptCommitted ? "delivered" : "queued",
            ...(receiptCommitted
              ? { receipt: { platformMessageId: "accepted-final", resultCount: 1 } }
              : {}),
          },
        ],
      };
      expect(entry.pendingFinalDelivery).toMatchObject(expected);
      if (!receiptCommitted) {
        expect(entry.pendingFinalDelivery?.deliveries?.[0]?.receipt).toBeUndefined();
      }
      expect(queued.recoveryState).toBe(
        window === "response-lost" ? "send_attempt_started" : "unknown_after_send",
      );
      if (window === "response-lost") {
        expect(queued.retryCount).toBe(1);
        expect(queued.lastError).toMatch(/fetch failed/i);
      }
      const identity = entry.pendingFinalDelivery!;
      expect(queued.deliveryCompletion).toMatchObject({
        kind: "pending-final",
        sessionKey,
        sessionId: entry.sessionId,
        intentId: identity.intentId,
        deliveryId: boundary.id,
      });
      expect(deliveries).toMatchObject([{ to: target, text: summary }]);
      expect(deliveries).toHaveLength(1);
      await instance.crashGateway();
      expect(firstChild.signalCode).toBe("SIGKILL");
      expect((await readEntry()).pendingFinalDelivery).toEqual(identity);
      const afterCrash = await readQueue();
      expect(afterCrash).toMatchObject([{ status: "pending" }]);
      const crashed: QueuedDelivery = JSON.parse(afterCrash[0]!.entry_json);
      if (window !== "response-lost") {
        expect(crashed.availableAt).toEqual(expect.any(Number));
      }
      gatewayPrefix[2] = createDeliveryCrashPreload({
        window,
        id: boundary.id,
        serverUrl,
        observe: true,
        offset:
          Math.max(
            0,
            (crashed.availableAt ?? 0) - Date.now(),
            (crashed.lastAttemptAt ?? crashed.enqueuedAt) +
              computeBackoffMs(crashed.retryCount) -
              Date.now(),
          ) + 1_000,
      });
      await instance.startGateway();
      const ack = await withinTest(recovered.promise, signal);
      expect(ack).toEqual({ id: boundary.id, pid: instance.child?.pid });
      expect(ack.pid).not.toBe(firstChild.pid);
      const settledEntry = await readEntry();
      if (receiptCommitted) {
        expect(await readQueue()).toEqual([]);
        expect(settledEntry.pendingFinalDelivery).toEqual(identity);
      } else {
        const failed = await readQueue();
        expect(failed).toMatchObject([{ status: "failed" }]);
        expect(JSON.parse(failed[0]!.entry_json)).toMatchObject({
          id: boundary.id,
          completionRetention: "permanent",
          recoveryState: "completed_permanent",
        });
        expect(settledEntry.pendingFinalDelivery).toMatchObject({
          ...identity,
          deliveries: [{ id: boundary.id, state: "unknown" }],
        });
        expect(settledEntry.pendingFinalDelivery?.deliveries?.[0]?.receipt).toBeUndefined();
      }
      await instance.stopGateway();
      expect(deliveries).toHaveLength(1);
    },
  );

  async function startSessionGateway(resources: AsyncDisposableStack) {
    const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
    const token = "postgres-bootstrap-synthetic-token";
    const gateway = await startClaimedGateway(claim, () =>
      startGatewayServer(claim.port, {
        bind: "loopback",
        auth: { mode: "token", token },
        controlUiEnabled: false,
      }),
    );
    resources.defer(() => gateway.close({ reason: "PostgreSQL session test complete" }));
    await gateway.startupSettled;
    const gatewayClient = await connectGatewayClient({
      url: `ws://127.0.0.1:${claim.port}`,
      token,
      scopes: ["operator.admin"],
    });
    resources.defer(() => disconnectGatewayClient(gatewayClient));
    return gatewayClient;
  }

  it("exports a blocked session write with separate PostgreSQL phases over OTLP", async () => {
    const current = await fixture();
    await using resources = new AsyncDisposableStack();
    const gateway = await startSessionGateway(resources);
    const key = "agent:main:postgres-trace";
    const sessionId = randomUUID();
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: current.env });
    await replaceSessionEntry(
      { agentId: "main", sessionKey: key, storePath },
      { sessionId, updatedAt: Date.now() },
    );
    const anchor = await readPostgresAnchor(current, storePath);
    if (!anchor) {
      throw new Error("Missing PostgreSQL agent anchor");
    }
    const { createDiagnosticsOtelService } = await loadBundledPluginFacade<{
      createDiagnosticsOtelService: () => import("../plugins/plugin-registration.types.js").OpenClawPluginService;
    }>({ pluginId: "diagnostics-otel", artifactBasename: "runtime-api.ts" });
    const receiver = startLocalOtlpReceiver();
    const port = await receiver.listen();
    resources.defer(() => receiver.close());
    const { diagnostics, lease } = createExporterDiagnosticsForTest("diagnostics-otel");
    resources.defer(() => lease.revoke());
    const original = areDiagnosticsEnabledForProcess();
    setDiagnosticsEnabledForProcess(true);
    resources.defer(() => setDiagnosticsEnabledForProcess(original));
    const service = createDiagnosticsOtelService();
    const ctx = {
      config: {
        diagnostics: otelTraceConfig(
          { tracesEndpoint: "http://127.0.0.1:" + port + "/v1/traces" },
          1,
          1000,
        ),
      },
      stateDir: current.stateDir,
      logger: { info() {}, warn() {}, error() {} },
      internalDiagnostics: diagnostics,
    };
    await service.start(ctx);
    resources.defer(() => service.stop?.(ctx));
    let blockedPid: number | undefined;
    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [
        createHash("sha256").update(anchor.storeId).digest().readBigInt64BE(),
      ]);
      const write = gateway.request("sessions.patch", {
        key,
        agentId: "main",
        expectedSessionId: sessionId,
        label: "Trace timing",
      });
      await awaitGateBeforeSettlement(
        expect
          .poll(
            async () => {
              const { rows } = await client.query<{ pid: number }>(
                "SELECT pid FROM pg_locks WHERE NOT granted AND locktype = 'advisory' AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
              );
              blockedPid = rows[0]?.pid;
              return rows.length;
            },
            { timeout: 10000 },
          )
          .toBeGreaterThan(0),
        write,
        "session write did not wait for the agent lock",
      );
      await client.query("COMMIT");
      await write;
    } finally {
      if (client.getTransactionStatus() !== "I") {
        await client.query("ROLLBACK");
      }
    }
    await waitForDiagnosticEventsDrained();
    await resources.disposeAsync();
    const dispatch = receiver.capturedSpans.find(
      (span) =>
        span.name === "openclaw.gateway.rpc.dispatch" &&
        span.attributes["openclaw.gateway.rpc.method"] === "sessions.patch",
    );
    expect(dispatch?.spanId).toBeTruthy();
    const request = receiver.capturedSpans.find(
      (span) =>
        span.name === "openclaw.postgresql.request" &&
        span.traceId === dispatch?.traceId &&
        span.attributes["openclaw.postgresql.store"] === "agent" &&
        span.parentSpanId === dispatch?.spanId &&
        span.attributes["openclaw.sqlite.request_class"] === "session.entries.replace",
    );
    for (const phase of ["lock_wait_ms", "statement_ms", "commit_ms"]) {
      expect(request?.attributes["openclaw.postgresql." + phase], phase).toBeGreaterThan(0);
    }
    expect(request?.attributes["openclaw.postgresql.backend_pid"]).toBe(blockedPid);
    const statements = receiver.capturedSpans.filter(
      (span) =>
        span.parentSpanId === request?.spanId && span.attributes["db.system.name"] === "postgresql",
    );
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement.attributes["openclaw.postgresql.backend_pid"]).toBe(blockedPid);
      expect(statement.attributes["db.query.text"]).toBeUndefined();
    }
  }, 90_000);

  it("saves a reaction and goal over WebSocket while another chat is blocked", async () => {
    const current = await fixture();
    await using resources = new AsyncDisposableStack();
    const gateway = await startSessionGateway(resources);
    const agentId = "main";
    const storePath = resolveOpenClawAgentSqlitePath({ agentId, env: current.env });
    const a = { sessionKey: "agent:main:busy", sessionId: randomUUID() };
    const b = { sessionKey: "agent:main:editing", sessionId: randomUUID() };
    const goal = createSessionGoalFixture("goal", "Original");
    for (const { sessionKey, sessionId } of [a, b]) {
      await replaceSessionEntry(
        { agentId, storePath, sessionKey },
        {
          sessionId,
          updatedAt: Date.now(),
          lifecycleRevision: randomUUID(),
          goal: sessionKey === b.sessionKey ? goal : undefined,
        },
      );
    }
    const inject = (sessionKey: string, message: string) =>
      gateway.request<{ messageId: string }>("chat.inject", { sessionKey, message });
    await inject(a.sessionKey, "First");
    const { messageId } = await inject(b.sessionKey, "Reaction target");
    const anchor = await readPostgresAnchor(current, storePath);
    if (!anchor) {
      throw new Error("Missing PostgreSQL agent anchor");
    }
    const schema = quoteIdentifier(anchor.namespace);
    const blocked = async () =>
      (
        await client.query(
          "select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))",
        )
      ).rowCount;
    await client.query("BEGIN");
    let pending: ReturnType<typeof inject> | undefined;
    try {
      const lock = `select session_id from ${schema}.session_windows where session_id=$1 for update`;
      expect((await client.query(lock, [a.sessionId])).rowCount).toBe(1);
      pending = inject(a.sessionKey, "Held");
      await awaitGateBeforeSettlement(
        expect.poll(blocked, { timeout: 10000 }).toBe(1),
        pending,
        "Expected a blocked transcript write",
      );
      const target = { agentId, sessionKey: b.sessionKey };
      const deadline = { timeoutMs: 10_000 };
      const replies = await Promise.allSettled([
        gateway.request("session.reactions.set", { ...target, messageId, emoji: "👍" }, deadline),
        gateway.request(
          "sessions.goal.update",
          {
            ...target,
            sessionId: b.sessionId,
            goalId: goal.id,
            operationId: "edit",
            action: "edit",
            objective: "Edited",
            issuedAtMs: Date.now(),
          },
          deadline,
        ),
      ]);
      expect(replies).toMatchObject([
        { status: "fulfilled", value: { messageId, reactions: [{ emoji: "👍", count: 1 }] } },
        { status: "fulfilled", value: { goal: { objective: "Edited" } } },
      ]);
      const sql = `select r.emoji, n.entry_json::jsonb->'goal'->>'objective' as objective
        from ${schema}.session_nodes n join ${schema}.session_reactions r
        on r.session_key=n.session_key and r.session_id=n.current_session_id
        where n.session_key=$1 and r.message_id=$2`;
      expect((await client.query(sql, [b.sessionKey, messageId])).rows).toEqual([
        { emoji: "👍", objective: "Edited" },
      ]);
      expect(await blocked()).toBe(1);
    } finally {
      await client.query("ROLLBACK");
      await pending;
    }
  }, 90_000);

  it("serves recorded session usage over WebSocket on PostgreSQL", async () => {
    const current = await fixture();
    await using resources = new AsyncDisposableStack();
    const gatewayClient = await startSessionGateway(resources);
    const sessionKey = "agent:main:postgres-usage";
    const sessionId = "postgres-usage";
    const scope = {
      agentId: "main",
      sessionKey,
      sessionId,
      storePath: resolveOpenClawAgentSqlitePath({ agentId: "main", env: current.env }),
    };
    const at = Date.now() - 3_600_000;
    await replaceSessionEntry(scope, { sessionId, updatedAt: at });
    await writeUsage(scope, current.workspaceDir, 37, at);
    await refreshCostUsageCacheForAgent({
      config: getRuntimeConfig(),
      agentId: "main",
      waitForRefresh: true,
    });

    const usage = await gatewayClient.request<SessionsUsageResult>("sessions.usage", {
      projection: "overview",
      range: "7d",
      mode: "specific",
    });
    expect(usage.totals.totalTokens).toBe(37);
    expect(usage.sessions).toEqual([
      expect.objectContaining({
        key: sessionKey,
        usage: expect.objectContaining({ totalTokens: 37 }),
      }),
    ]);
  }, 90_000);

  it("hot-reloads the agent roster with PostgreSQL shared state", async () => {
    const current = await fixture();
    await withEnvAsync({ OPENCLAW_TEST_MINIMAL_GATEWAY: "0" }, async () => {
      await using resources = new AsyncDisposableStack();
      const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
      const token = "postgres-bootstrap-synthetic-token";
      const gateway = await startClaimedGateway(claim, () =>
        startGatewayServer(claim.port, {
          bind: "loopback",
          auth: { mode: "token", token },
          controlUiEnabled: false,
          hotReloadRecovery: () => {
            throw new Error("agent roster reload unexpectedly required a restart");
          },
        }),
      );
      resources.defer(() => gateway.close({ reason: "PostgreSQL reload test complete" }));
      await gateway.startupSettled;
      const gatewayClient = await connectGatewayClient({
        url: `ws://127.0.0.1:${claim.port}`,
        token,
        scopes: ["operator.admin"],
      });
      resources.defer(() => disconnectGatewayClient(gatewayClient));
      const { hash } = await gatewayClient.request<{ hash: string }>("config.get", {});
      await gatewayClient.request("config.patch", {
        baseHash: hash,
        raw: JSON.stringify({
          agents: {
            ownership: "explicit",
            entries: { main: {}, helper: { workspace: current.path("helper") } },
          },
        }),
      });
      const { agents } = await gatewayClient.request<{ agents: Array<{ id: string }> }>(
        "agents.list",
        {},
      );
      expect(agents.map(({ id }) => id)).toContain("helper");
    });
  }, 90_000);

  it("updates old machine chats when the Gateway starts on PostgreSQL", async () => {
    const current = await fixture();
    const startGateway = async () => {
      const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
      return await startClaimedGateway(claim, () =>
        startGatewayServer(claim.port, {
          bind: "loopback",
          auth: { mode: "token", token: "postgres-bootstrap-synthetic-token" },
          controlUiEnabled: false,
        }),
      );
    };
    await withEnvAsync({ OPENCLAW_TEST_MINIMAL_GATEWAY: "0" }, async () => {
      const firstGateway = await startGateway();
      try {
        await firstGateway.startupSettled;
        // Keep startup orphan retirement from removing the migration fixtures.
        const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: current.env });
        for (const sessionId of ["active", "reclaimed", "failed", "local"]) {
          await replaceSessionEntry(
            { agentId: "main", sessionKey: `agent:main:${sessionId}`, storePath },
            { sessionId, updatedAt: Date.now() },
          );
        }
      } finally {
        await firstGateway.close({ reason: "PostgreSQL schema created" });
      }
      await closeOpenClawAgentDatabasesAsync(current.stateDir);
      await closeStateDatabaseForTest();
      const anchor = await readPostgresAnchor(current);
      if (!anchor) {
        throw new Error("Gateway start did not open shared state");
      }
      const schema = quoteIdentifier(anchor.namespace);
      await queryRows(
        `INSERT INTO ${schema}.worker_environments (
          environment_id, provider_id, profile_id, profile_snapshot_json, provision_operation_id,
          state, created_at_ms, updated_at_ms, state_changed_at_ms
        ) VALUES ('env-old', 'device', 'laptop', $1, 'op-old', 'failed', 1, 2, 3),
          ('env-live', 'device', 'laptop', $1, 'op-live', 'failed', 1, 2, 3)`,
        [JSON.stringify({ provider: "device", settings: {}, executionMode: "worker-turn" })],
      );
      await queryRows(
        `INSERT INTO ${schema}.worker_session_placements (
          session_id, agent_id, session_key, execution_mode, state, environment_id,
          transition_generation, active_owner_epoch, workspace_base_manifest_ref,
          remote_workspace_dir, worker_bundle_hash, recovery_error, created_at_ms, updated_at_ms,
          state_changed_at_ms, terminal_at_ms
        ) VALUES
          ('active', 'main', 'agent:main:active', 'worker-turn', 'active', 'env-live',
            4, 3, 'manifest-1', '/remote/workspace', 'bundle-1', NULL, 1, 2, 3, NULL),
          ('reclaimed', 'main', 'agent:main:reclaimed', 'worker-turn', 'reclaimed', 'env-old',
            4, 3, 'manifest-1', '/remote/workspace', 'bundle-1', NULL, 1, 2, 3, 5),
          ('failed', 'main', 'agent:main:failed', NULL, 'failed', 'env-gone',
            4, 3, NULL, NULL, NULL, 'worker lost', 1, 2, 3, 5),
          ('local', 'main', 'agent:main:local', NULL, 'local', NULL,
            0, NULL, NULL, NULL, NULL, NULL, 1, 2, 3, NULL)`,
        [],
      );
      clearSecretsRuntimeSnapshot();
      resetConfigRuntimeState();
      resetDatabaseEngineSelectionForTest();
      const gateway = await startGateway();
      try {
        await gateway.startupSettled;
        expect(getDatabaseProcessRole()).toBe("gateway");
        expect(
          await queryRows(
            `SELECT session_id AS id, execution_mode AS mode FROM ${schema}.worker_session_placements
             UNION ALL
             SELECT environment_id, profile_snapshot_json::jsonb ->> 'executionMode'
             FROM ${schema}.worker_environments ORDER BY id`,
            [],
          ),
        ).toEqual([
          { id: "active", mode: "remote-exec" },
          { id: "env-live", mode: "remote-exec" },
          { id: "env-old", mode: "worker-turn" },
          { id: "failed", mode: null },
          { id: "local", mode: null },
          { id: "reclaimed", mode: "worker-turn" },
        ]);
      } finally {
        await gateway.close({ reason: "PostgreSQL old chat test complete" });
      }
    });
  }, 90_000);

  it("refuses existing SQLite data and directs the operator to the port command", async () => {
    const current = await fixture();
    const pathname = resolveOpenClawStateSqlitePath(current.env);
    await fs.mkdir(current.statePath("state"), { recursive: true });
    {
      using original = openNodeSqliteDatabase(pathname);
      original.exec("CREATE TABLE existing_data (value TEXT NOT NULL)");
      original.prepare("INSERT INTO existing_data (value) VALUES (?)").run("preserved");
    }

    await expect(bootstrap()).rejects.toThrow(/existing SQLite[\s\S]*openclaw database port/iu);
    await closeStateDatabaseForTest();
    expect(await readPostgresAnchor(current)).toBeUndefined();
    using unchanged = openNodeSqliteDatabase(pathname, { readOnly: true });
    expect(unchanged.prepare("SELECT value FROM existing_data").all()).toEqual([
      { value: "preserved" },
    ]);
  });

  it("acquires, renews, publishes, and releases Gateway ownership in PostgreSQL", async () => {
    const { current, snapshot, anchor } = await bootstrapped();
    const claim = await acquireTestPortBlock({ offsets: [0] });
    await using claims = new AsyncDisposableStack();
    claims.defer(claim.release);
    await installGatewayDatabaseEngine(snapshot);
    const lock = await acquireGatewayLock({
      env: current.env,
      port: claim.port,
      listenerMode: "foreground",
      allowInTests: true,
    });
    if (!lock) {
      throw new Error("Gateway ownership was not acquired");
    }
    try {
      lock.markListening?.();
      const lease = await queryRows<Record<"payload_json" | "heartbeat_at" | "expires_at", string>>(
        `SELECT payload_json, heartbeat_at, expires_at FROM ${quoteIdentifier(anchor.namespace)}.state_leases WHERE scope = $1 AND lease_key = $2`,
        ["gateway-owner", "global"],
      );
      expect(lease).toHaveLength(1);
      const row = lease[0]!;
      expect(JSON.parse(row.payload_json)).toMatchObject({
        port: claim.port,
        mode: "foreground",
        listeningAt: expect.any(Number),
      });
      expect(Number(row.heartbeat_at)).toBeGreaterThan(0);
      expect(Number(row.expires_at)).toBeGreaterThan(Date.now());
    } finally {
      await lock.release();
    }
    const released = await queryRows(
      `SELECT owner FROM ${quoteIdentifier(anchor.namespace)}.state_leases WHERE scope = $1 AND lease_key = $2`,
      ["gateway-owner", "global"],
    );
    expect(released).toEqual([]);
  });

  it.each([
    ["invalid DSN", "postgresql://[invalid"],
    ["refused connection", "postgresql://127.0.0.1:1/unreachable?connect_timeout=1"],
  ])("fails loudly for %s without creating SQLite state", async (_label, dsn) => {
    const current = await fixture(dsn);
    await expect(bootstrap()).rejects.toThrow(
      /postgres|connection|connect|invalid URL|ECONNREFUSED/iu,
    );
    await closeStateDatabaseForTest();
    await readPostgresAnchor(current);
  });
});
