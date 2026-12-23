import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, it } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { isMainThread } from "node:worker_threads";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { initSessionState } from "../auto-reply/reply/session.js";
import { buildTestCtx } from "../auto-reply/reply/test-ctx.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import {
  deleteLifecycleTargetRows,
  writeSessionEntry,
} from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import { fillSessionReadQueue, fillWriterQueue } from "../gateway/full-queues.test-support.js";
import { GatewayConnectionWork } from "../gateway/server-connection-work.js";
import { prepareGatewayRunShutdown } from "../gateway/server-run-shutdown.js";
import { withExecRequestTurn } from "../infra/exec-request-context.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueSystemEvent,
  peekSystemEventEntries,
} from "../infra/system-events.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import {
  resetGatewayWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../process/spawn-broker/host.js";
import { shutdownProcessSupervisor } from "../process/supervisor/index.js";
import type { SecretEgressProxyHandle } from "../secrets/egress-proxy/proxy-server.js";
import {
  clearSecretEgressProxy,
  publishSecretEgressProxy,
} from "../secrets/egress-proxy/registry.js";
import { chatRef } from "../sessions/chat-ref.js";
import { owe } from "../sessions/owed.js";
import { beginSessionEffect } from "../sessions/session-controller.lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createAgentDatabaseInspectionRefusal,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import { withAgentDatabasePreparationContext } from "../state/agent-database-preparation-context.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createDurableProcessStore } from "./bash-durable-process-store.js";
import {
  captureExecRequestCancellation,
  stopSessionExecProcesses,
} from "./bash-process-control.js";
import { prepareAdoptedDurableProcessNotification } from "./bash-process-durable-notify.js";
import {
  disposeDurableProcesses,
  initializeDurableProcesses,
  startDurableExecProcess,
} from "./bash-process-durable.js";
import { launchdDurableSupervisor } from "./bash-process-launchd.js";
import { readBackgroundProcesses } from "./bash-process-observation.js";
import {
  getSession,
  getFinishedSession,
  getActiveBackgroundExecSessionCount,
  listExecSessionsForCancellation,
  createProcessSession,
  hasExecYieldWake,
  markBackgrounded,
  markProcessAwaitedByYield,
  retireExecYieldWake,
  settleNotifyOnExit,
  execResultId,
  type ProcessSession,
  setExitWakeRecorder,
  waitForExecSession,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { systemdDurableSupervisor } from "./bash-process-systemd.js";
import { settleExecCompletionSaves } from "./bash-tools.exec-notify.js";
import { hasExitWake } from "./bash-tools.exec-output.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { createProcessTool } from "./bash-tools.process.js";
import { createAgentRunRestartAbortError } from "./run-termination.js";
import { resolveOwnSpillFile } from "./sessions/tools/private-temp-file.js";
import { readChildCompletionFindings } from "./subagents/announce/subagent-announce-output.js";
import { subagentRuns } from "./subagents/registry/subagent-registry-memory.js";
import { seedSubagentRunForReadTest } from "./subagents/registry/subagent-registry.test-helpers.js";

assert.equal(isMainThread, true, "Durable exec requires the host SQLite writer broker");
after(shutdownProcessSupervisor);
const sessionKey = "agent:main:durable-proof";
const sessionId = "durable-session";

function retiredOutputKey(id: string): string | undefined {
  const process = getFinishedSession(id) ?? getSession(id);
  return process && execResultId(process);
}

async function readRetiredOutput(key: string | undefined): Promise<string | undefined> {
  if (!key) {
    return undefined;
  }
  const scope = { agentId: "main", sessionKey, sessionId };
  const row = (await listSessionPendingInputs(scope)).items.find(
    (item) => item.message.idempotencyKey === key,
  );
  if (!row || row.state === "queued") {
    return undefined;
  }
  assert.equal(row.state, "cancelled");
  assert.equal(row.endCause, "restart-unrecoverable");
  const reports = (await loadTranscriptEvents(scope))
    .filter(isIndexedSessionEntry)
    .filter(
      (event) =>
        event.type === "custom_message" && event.customType === `legacy-owed-exec-result:${row.id}`,
    );
  assert.equal(reports.length, 1);
  const report = reports[0]!;
  assert.ok(report.type === "custom_message");
  assert.equal(report.display, true);
  assert.equal(report.excludeFromContext, true);
  assert.ok(typeof report.content === "string");
  return report.content;
}

async function readRetiredOutputs() {
  const { items } = await listSessionPendingInputs({ agentId: "main", sessionKey, sessionId });
  return Promise.all(items.map((item) => readRetiredOutput(item.message.idempotencyKey)));
}

const managerSource = `#!${process.execPath}
const fs = require('node:fs');
const file = process.env.OPENCLAW_DURABLE_MANAGER_FIXTURE;
fs.appendFileSync(file + '.parents', process.ppid + '\\n');
const args = process.argv.slice(2);
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = value => fs.writeFileSync(file, JSON.stringify(value));
if (args.includes('--version')) console.log('systemd 250');
else if (args.includes('--property=Version')) console.log('Version=250');
else if (args.includes('show-environment')) console.log('UNRELATED_TOKEN=synthetic-manager-secret');
else if (args.some(arg => arg.startsWith('--unit='))) {
  const properties = Object.fromEntries(args.filter(arg => arg.startsWith('--property=')).map(arg => {
    const pair = arg.slice(11); const i = pair.indexOf('='); return [pair.slice(0,i), pair.slice(i+1)];
  }));
  const unit = args.find(arg => arg.startsWith('--unit=')).slice(7);
  const value = { unit, properties, envNames: args.filter(arg => arg.startsWith('--setenv=')),
    state: 'running', credentialInjected: process.env.GH_TOKEN === 'synthetic-env-secret',
    secretEgressInjected: Object.keys(process.env).some(key =>
      /^(SERVICE_API_KEY|HTTPS?_PROXY|https?_proxy|NODE_USE_ENV_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|GIT_SSL_CAINFO)$/.test(key)) };
  save(value);
  fs.appendFileSync(properties.StandardOutput.slice(7), 'worker ready\\n');
} else if (args.includes('stop') || args.includes('reset-failed')) save(null);
else if (args.includes('show')) {
  const value = read();
  if (value && value.finalOutput) {
    fs.appendFileSync(value.properties.StandardOutput.slice(7), value.finalOutput);
    delete value.finalOutput;
    save(value);
  }
  if (!value) { console.log('LoadState=not-found'); process.exitCode = 4; }
  else console.log('LoadState=loaded\\nActiveState=active\\nSubState=' +
    (value.state === 'running' ? 'running' : 'exited') + '\\nMainPID=' +
    (value.state === 'running' ? process.ppid : '0') + '\\nExecMainCode=1\\nExecMainStatus=' +
    (value.exitCode || 0) + '\\nResult=' + (value.exitCode ? 'exit-code' : 'success'));
} else process.exitCode = 1;
`;

type ManagerRecord = {
  unit: string;
  state: string;
  properties: Record<string, string>;
  credentialInjected: boolean;
  secretEgressInjected: boolean;
  envNames: string[];
  exitCode?: number;
};

async function scenario(
  run: (state: OpenClawTestState, managerFile: string) => Promise<void>,
  { ordinaryExec = false } = {},
) {
  await withOpenClawTestState({ label: "durable-registry" }, async (state) => {
    const bin = state.path("systemd-bin");
    const managerFile = state.path("systemd-manager-fixture.json");
    await fs.mkdir(bin);
    await fs.writeFile(managerFile, "null");
    await fs.writeFile(path.join(bin, "systemctl"), managerSource, { mode: 0o700 });
    await fs.symlink("systemctl", path.join(bin, "systemd-run"));
    await withEnvAsync(
      {
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
        SHELL: "/bin/sh",
        OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
        OPENCLAW_CHILD_OOM_SCORE_ADJ: "0",
        OPENCLAW_DURABLE_MANAGER_FIXTURE: managerFile,
        XDG_RUNTIME_DIR: state.path("runtime"),
        DBUS_SESSION_BUS_ADDRESS: "unix:path=synthetic-user-manager",
      },
      async () => {
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        try {
          setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
          openOpenClawStateDatabase({ env: state.env });
          const agent = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
          writeSessionEntry(agent, sessionKey, { sessionId, updatedAt: Date.now() });
          const broker = createSpawnBrokerHost();
          try {
            await broker.ready();
            if (!ordinaryExec) {
              Object.defineProperty(process, "platform", { value: "linux" });
            }
            await runWithSpawnBroker(broker, () => run(state, managerFile));
            if (ordinaryExec) {
              return;
            }
            const parents = (await fs.readFile(managerFile + ".parents", "utf8"))
              .trim()
              .split("\n")
              .map(Number);
            assert.ok(parents.length > 0);
            assert.ok(
              parents.every((pid) => pid === broker.pid),
              JSON.stringify(parents),
            );
          } finally {
            await broker.close();
          }
        } finally {
          await disposeDurableProcesses();
          resetProcessRegistryForTests();
          resetGatewayWorkAdmission();
          await nextTurn();
          Object.defineProperty(process, "platform", platform);
        }
      },
    );
  });
}

async function launch(
  state: OpenClawTestState,
  notifyOnExit: boolean,
  signal?: AbortSignal,
  title?: string,
  command = "printf worker --credential synthetic-command-secret",
  task?: { runId: string; childSessionKey: string },
) {
  const tool = createExecTool({
    host: "gateway",
    security: "full",
    ask: "off",
    bypassHostApprovalFloors: true,
    agentId: "main",
    runId: task?.runId,
    sessionKey: task?.childSessionKey ?? sessionKey,
    sessionId,
    scopeKey: task?.childSessionKey ?? sessionKey,
    spillOwner: { agentId: "main", sessionId },
    cwd: state.workspaceDir,
    notifyOnExit,
    notifyOnExitEmptySuccess: true,
    preparedRunEnvironment: {
      credentialScrubEnv: {},
      localIdentityEnv: { GH_TOKEN: "synthetic-env-secret", GH_HOST: "github.com" },
      excludedStoreNames: ["GH_TOKEN", "GH_HOST"],
      managedLocalIdentity: true,
    },
    preparedSubagentExecution: false,
  });
  const result = await tool.execute(
    "durable-launch",
    {
      command,
      title,
      background: true,
      timeoutSeconds: 60,
    },
    signal,
  );
  assert.ok(result.details?.status === "running", JSON.stringify(result));
  assert.ok(result.details.sessionId);
  return { id: result.details.sessionId, content: result.content };
}

for (const [exitTick, expectedReads] of [
  [2, 2],
  [43, 5],
] as const) {
  void it(`notices a durable exit without a PID at tick ${exitTick} with ${expectedReads} status reads`, async (t) => {
    await scenario(async (state) => {
      let now = Math.floor(performance.now());
      t.mock.method(performance, "now", () => now);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      await initializeDurableProcesses();
      const { id } = await launch(state, true);
      const session = getSession(id)!;
      let exited = false;
      const read = t.mock.method(systemdDurableSupervisor, "read", async () =>
        exited
          ? ({
              state: "exited",
              exitCode: 0,
              exitSignal: null,
              reason: "exit",
              result: "success",
            } as const)
          : ({ state: "running" } as const),
      );
      try {
        for (let tick = 1; tick <= exitTick; tick++) {
          exited = tick === exitTick;
          now += 250;
          t.mock.timers.tick(250);
          await session.durable!.drain();
          await nextTurn();
        }
        assert.equal(read.mock.callCount(), expectedReads);
        await waitForExecSession(session);
        assert.equal(session.exitCode, 0);
        const wakes = peekSystemEventEntries(sessionKey).filter(
          (event) => event.contextKey === execResultId(session),
        );
        assert.equal(wakes.length, 1);
        consumeSelectedSystemEventEntries(sessionKey, wakes);
      } finally {
        t.mock.timers.reset();
        t.mock.restoreAll();
      }
    });
  });
}

void it("observes durable completion outside the initiating request context", async (t) => {
  await scenario(async (state, managerFile) => {
    const request = new AsyncLocalStorage<string>();
    const observation = createDeferredCore<string | undefined>();
    let now = Math.floor(performance.now());
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await initializeDurableProcesses();
    const { id } = await request.run("expired-request", () => launch(state, false));
    const session = getSession(id)!;
    const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
    await fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited" }));
    const readUnit = systemdDurableSupervisor.read.bind(systemdDurableSupervisor);
    t.mock.method(systemdDurableSupervisor, "read", (...args: Parameters<typeof readUnit>) => {
      observation.resolve(request.getStore());
      return readUnit(...args);
    });
    now += 1000;
    t.mock.timers.tick(1000);
    const context = await observation.promise;
    await waitForExecSession(session);
    assert.equal(context, undefined);
    t.mock.timers.reset();
    t.mock.restoreAll();
  });
});

void it("retires a chat admission with a durable service and a pending status check", async (t) => {
  await scenario(async (state) => {
    const connection = new GatewayConnectionWork();
    await initializeDurableProcesses({ observationSignal: connection.signal });
    const records = createDurableProcessStore();
    const entered = createDeferredCore<{
      id: string;
      before: Awaited<ReturnType<typeof records.list>>;
    }>();
    const held = createDeferredCore<{ state: "missing" }>();
    const resolveGatewayContext = () => undefined;
    const effect = await beginSessionEffect({
      scope: state.stateDir,
      identities: [sessionKey],
      resolveGatewayContext,
      isSettling: () => true,
    });
    const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
    const observed = connection
      .track(() =>
        effect.run(() =>
          withExecRequestTurn(
            { identity: { sessionKey, sessionId }, abortSignal: connection.signal },
            async () => {
              const { id } = await launch(state, false);
              const before = await records.list();
              t.mock.method(systemdDurableSupervisor, "read", () => {
                entered.resolve({ id, before });
                return held.promise;
              });
              return await tool.execute("poll", { action: "poll", sessionId: id });
            },
          ),
        ),
      )
      .finally(() => effect.release());
    const outcome = observed.then(
      () => "completed",
      (error: unknown) => (error instanceof Error ? error.name : "unexpected rejection"),
    );
    const { id, before } = await Promise.race([
      entered.promise,
      observed.then(() => assert.fail("Expected a pending status check")),
    ]);
    try {
      const admissions = await prepareGatewayRunShutdown({
        resolveGatewayContext,
        warnings: [],
        cancelReceivedWork: (reason) => connection.beginClose(reason),
      });
      assert.equal(
        await Promise.race([outcome, nextTurn("still waiting for observation")]),
        "AbortError",
      );
      await Promise.all([admissions.released, connection.drain()]);
    } finally {
      held.resolve({ state: "missing" });
      await outcome;
    }
    assert.deepEqual(await records.list(), before);
    assert.equal(getSession(id)?.exited, false);
  });
});

void it("releases a durable exec invocation interrupted for restart during its launch", async (t) => {
  await scenario(async (state, managerFile) => {
    await initializeDurableProcesses();
    const controller = new AbortController();
    const reason = createAgentRunRestartAbortError();
    const launchUnit = systemdDurableSupervisor.launch.bind(systemdDurableSupervisor);
    t.mock.method(
      systemdDurableSupervisor,
      "launch",
      async (params: Parameters<typeof launchUnit>[0]) => {
        const result = await launchUnit(params);
        controller.abort(reason);
        return result;
      },
    );
    const outcome = await launch(state, false, controller.signal).then(
      () => "returned a handle",
      (error: unknown) => error,
    );
    assert.equal(outcome, reason);
    const [record] = await createDurableProcessStore().list();
    assert.ok(record && !record.cancellationRequested);
    assert.equal(JSON.parse(await fs.readFile(managerFile, "utf8")).state, "running");
  });
});

void it("settles an accepted durable kill when Gateway close interrupts observation", async (t) => {
  await scenario(async (state) => {
    const connection = new GatewayConnectionWork();
    await initializeDurableProcesses({ observationSignal: connection.signal });
    const { id } = await launch(state, false);

    const stopUnit = systemdDurableSupervisor.stop.bind(systemdDurableSupervisor);
    t.mock.method(
      systemdDurableSupervisor,
      "stop",
      async (...args: Parameters<typeof stopUnit>) => {
        await stopUnit(...args);
        connection.beginClose(createAgentRunRestartAbortError());
      },
    );
    const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
    await tool.execute("kill", { action: "kill", sessionId: id });
    await disposeDurableProcesses();
    assert.partialDeepStrictEqual((await createDurableProcessStore().list())[0], {
      cancellationRequested: true,
      result: { reason: "manual-cancel" },
    });
  });
});

for (const variant of ["titled", "untitled", "sensitive", "indirect", "legacy"] as const) {
  void it(`restores the ${variant} process name without keeping command arguments`, async () => {
    await scenario(async (state) => {
      await initializeDurableProcesses();
      const title =
        variant === "sensitive"
          ? "Authorization: Bearer synthetic-command-secret"
          : variant === "titled" || variant === "legacy"
            ? "Serve preview files"
            : undefined;
      const { id } = await launch(
        state,
        false,
        undefined,
        title,
        variant === "indirect" ? "EXAMPLE=synthetic-command-secret printf worker" : undefined,
      );
      const name = () =>
        readBackgroundProcesses({ agentId: "main", scopeKeys: [sessionKey] }).processes.find(
          (row) => row.processId === id,
        )?.name;
      const expected =
        variant === "titled" || variant === "legacy"
          ? "Serve preview files"
          : `${variant === "indirect" ? "Background process" : "printf"} · ${id}`;
      assert.equal(name(), expected);
      const store = createDurableProcessStore();
      const [record] = await store.list();
      assert.ok(record);
      assert.doesNotMatch(JSON.stringify(record), /synthetic-|--credential/);
      assert.equal(record.title, expected);
      await disposeDurableProcesses();
      resetProcessRegistryForTests();
      if (variant === "legacy") {
        delete record.title;
        await store.upsert(record);
      }
      await initializeDurableProcesses();
      assert.equal(name(), variant === "legacy" ? "Durable background" : expected);
    });
  });
}

void it("re-adopts persisted work with scoped list/log/poll/kill and restart admission", async () => {
  await scenario(async (state, managerFile) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, true);
    const store = createDurableProcessStore();
    const [record] = await store.list();
    assert.equal(record?.id, id);
    assert.equal(record?.unitName, systemdDurableSupervisor.unitName(id));
    assert.doesNotMatch(JSON.stringify(record), /synthetic-/);
    assert.equal(getActiveBackgroundExecSessionCount(), 0);
    const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
    assert.equal(manager.credentialInjected, true);
    assert.equal(manager.properties.KillMode, "control-group");
    assert.equal(manager.properties.RuntimeMaxSec, "60s");
    assert.equal(manager.properties.UnsetEnvironment, "UNRELATED_TOKEN");
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    assert.equal(JSON.parse(await fs.readFile(managerFile, "utf8")).state, "running");
    await initializeDurableProcesses();
    const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
    const list = await tool.execute("list", { action: "list" });
    assert.partialDeepStrictEqual(list.details, {
      sessions: [{ sessionId: id, status: "running" }],
    });
    const log = await tool.execute("log", { action: "log", sessionId: id });
    assert.match(JSON.stringify(log), /worker ready/);
    assert.doesNotMatch(JSON.stringify(log), /synthetic-env-secret/);
    const write = await tool.execute("write", { action: "write", sessionId: id, data: "input" });
    assert.match(JSON.stringify(write), /no interactive input/);
    let adopted = getSession(id)!;
    assert.equal(adopted.independentService, true);
    assert.equal(hasExitWake(adopted), true);
    const chat = { agentId: "main", sessionKey };
    const stop = captureExecRequestCancellation({ ...chat, sessionId });
    stop.cancel();
    await stop.settle();
    assert.equal(hasExecYieldWake(chat), false, "Stop must retire the restored service wake");
    assert.equal((await store.list())[0]?.notificationSettled, true);
    assert.equal(getSession(id), adopted);
    await markProcessAwaitedByYield(adopted, "restored-wait");
    assert.equal(hasExecYieldWake(chat), true);
    await Promise.all(retireExecYieldWake("restored-wait", sessionKey, chat.agentId));
    assert.equal(hasExecYieldWake(chat), false);
    assert.equal(getSession(id), adopted);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await initializeDurableProcesses();
    adopted = getSession(id)!;
    assert.equal(adopted.independentService, true);
    assert.equal(hasExecYieldWake(chat), false);
    await markProcessAwaitedByYield(adopted, "new-wait");
    assert.equal((await store.list())[0]?.notificationSettled, false);
    assert.equal(hasExecYieldWake(chat), true);
    const running = await runWithSpawnBroker(undefined, () =>
      tool.execute("running", { action: "poll", sessionId: id }),
    );
    assert.doesNotMatch(JSON.stringify(running.content), /completion wake is unavailable/);
    await fs.appendFile(record.logPath, "x".repeat(adopted.maxOutputChars));
    await tool.execute("kill", { action: "kill", sessionId: id });
    await waitForExecSession(adopted);
    const poll = await runWithSpawnBroker(undefined, () =>
      tool.execute("poll", { action: "poll", sessionId: id }),
    );
    assert.partialDeepStrictEqual(poll.details, {
      status: "completed",
      exitReason: "manual-cancel",
    });
    assert.ok(
      poll.content.some((item) => item.type === "text" && item.text.includes(record.logPath)),
    );
    const owner = { agentId: "main", sessionId };
    assert.equal(
      await resolveOwnSpillFile(owner, record.logPath),
      await fs.realpath(record.logPath),
    );
    assert.equal(
      await resolveOwnSpillFile({ ...owner, sessionId: "successor" }, record.logPath),
      undefined,
    );
    assert.equal(JSON.parse(await fs.readFile(managerFile, "utf8")), null);
    assert.partialDeepStrictEqual((await store.list())[0], {
      cancellationRequested: true,
      notificationSettled: true,
    });
  });
});

void it("keeps child output readable after clearing the finished root", async (t) => {
  await scenario(async (state, managerFile) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, false);
    const session = getSession(id)!;
    const [record] = await createDurableProcessStore().list();
    await using log = await fs.open(record!.logPath, "a");
    using writer = spawn("cat", { stdio: ["pipe", log.fd, "ignore"] });
    const closed = once(writer, "close");
    t.mock.method(systemdDurableSupervisor, "cleanup", async () => writer.exitCode !== null);
    const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
    await fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited" }));
    await session.durable!.observe();
    await waitForExecSession(session);

    const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
    await tool.execute("clear", { action: "clear", sessionId: id });
    assert.equal(getFinishedSession(id), undefined);
    await session.durable!.finalize();
    writer.stdin!.end("written after clear\n");
    assert.deepEqual(await closed, [0, null]);
    assert.equal((await log.stat()).nlink, 1, "clearing the root unlinked its child's stdout");
    assert.match(await fs.readFile(record!.logPath, "utf8"), /written after clear/);
  });
});

void it("reports a restored follow-up exit without calling a polled result unread", async () => {
  await scenario(async (state, managerFile) => {
    const task = {
      runId: "followup",
      childSessionKey: "agent:main:subagent:kept",
      childSessionIdentity: { sessionId, lifecycleRevision: "revision" },
      childAgentId: "main",
      spawnMode: "session" as const,
    };
    seedSubagentRunForReadTest(task);
    try {
      await initializeDurableProcesses();
      const { id } = await launch(state, false, undefined, undefined, "printf worker", task);
      const command = getSession(id)!;
      const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
      await fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited", exitCode: 7 }));
      await command.durable!.observe();
      await waitForExecSession(command);
      const tool = createProcessTool({
        agentId: "main",
        sessionKey: task.childSessionKey,
        scopeKey: task.childSessionKey,
      });
      acknowledgeInternalToolResult(await tool.execute("read", { action: "poll", sessionId: id }));
      assert.equal(command.terminalPollObserved, true);
      await disposeDurableProcesses();
      resetProcessRegistryForTests();
      seedSubagentRunForReadTest({
        ...task,
        endedAt: command.endedAt! + 1,
        outcome: { status: "ok" },
        completion: { required: true, resultText: "Done." },
      });
      await initializeDurableProcesses();
      const run = subagentRuns.get(task.runId)!;
      const { text } = await readChildCompletionFindings([run], () => run);
      assert.match(text ?? "", /code 7/);
      assert.doesNotMatch(text ?? "", /never received/);
    } finally {
      subagentRuns.clear();
    }
  });
});

void it("keeps a stopped and cleared durable process gone across restart", async () => {
  await scenario(async (state) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, false);
    const session = getSession(id)!;
    const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
    const stopped = await tool.execute("kill", { action: "kill", sessionId: id });
    assert.partialDeepStrictEqual(stopped.details, { cancellationRequested: true });
    await waitForExecSession(session);
    const cleared = await tool.execute("clear", { action: "clear", sessionId: id });
    assert.deepEqual(cleared.details, { status: "completed" });
    await session.durable!.finalize();
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await initializeDurableProcesses();
    const list = await tool.execute("list", { action: "list" });
    assert.deepEqual(list.details, { status: "completed", sessions: [] });
  });
});

void it("records a downtime exit as one display-only session result", async () => {
  await scenario(async (state, managerFile) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, true);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
    await fs.writeFile(
      managerFile,
      JSON.stringify({
        ...manager,
        state: "exited",
        exitCode: 7,
        finalOutput: "worker final output\\n",
      }),
    );
    const suspended = tryBeginGatewaySuspendAdmission(() => {});
    assert.ok(suspended?.commit());
    try {
      await initializeDurableProcesses();
      const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
      const adopted = getSession(id)!;
      const poll = await runWithSpawnBroker(undefined, () =>
        tool.execute("downtime", { action: "poll", sessionId: id }),
      );
      await waitForExecSession(adopted);
      assert.match(JSON.stringify(poll), /worker final output/);
      assert.equal(getFinishedSession(id)?.exitCode, 7);
      assert.partialDeepStrictEqual((await createDurableProcessStore().list())[0], {
        result: { exitCode: 7 },
        notificationSettled: true,
      });
      assert.equal(peekSystemEventEntries(sessionKey).length, 0);
      const outputKey = retiredOutputKey(id);
      const output = await readRetiredOutput(outputKey);
      assert.ok(output);
      assert.match(output, /code 7/);
      assert.match(output, /worker final output/);
      await disposeDurableProcesses();
      resetProcessRegistryForTests();
      await initializeDurableProcesses();
      const reAdopted = getSession(id)!;
      await tool.execute("retained", { action: "poll", sessionId: id });
      await waitForExecSession(reAdopted);
      assert.equal(peekSystemEventEntries(sessionKey).length, 0);
      assert.equal(await readRetiredOutput(outputKey), output);
    } finally {
      suspended!.release("fixture complete");
    }
  });
});

void it("keeps an expired memory-limit result until its chat database is ready", async (t) => {
  await scenario(async (state) => {
    await initializeDurableProcesses();
    const session = createProcessSession({
      id: "memory-limit-recovery",
      command: "printf worker",
      agentId: "main",
      sessionKey,
      scopeKey: sessionKey,
      cwd: state.workspaceDir,
      startedAt: Date.now(),
      cleanupMs: 60_000,
      maxOutputChars: 8_000,
      totalOutputChars: 0,
      pendingStdoutChars: 0,
      pendingStderrChars: 0,
      pendingOutputDropped: false,
      exited: false,
      truncated: false,
      backgrounded: true,
      cursorKeyMode: "normal",
      notifyOnExit: true,
    });
    const run = await startDurableExecProcess(session, {
      mode: "child",
      argv: ["/bin/sh", "-c", session.command],
      cwd: state.workspaceDir,
      env: process.env,
      timeoutMs: 600_000,
    });
    assert.equal(run.activity.deadlineAtMs, session.startedAt + 600_000);
    run.cancel("memory-limit");
    assert.equal((await run.wait()).reason, "memory-limit");
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    const store = createDurableProcessStore();
    const [record] = await store.list();
    assert.ok(record?.endedAt);
    const restoredAt = record.endedAt + record.cleanupMs;
    const ready = createDeferredCore();
    const waiting = createDeferredCore();
    const preparation = {
      hasPendingAgents: true,
      registerInputRecovery: () => {},
      isAgentInputRecoveryPending: () => false,
      waitForAgentPreparation: () => {
        waiting.resolve();
        return ready.promise;
      },
    };
    const refusal = createAgentDatabaseInspectionRefusal({
      agentId: "main",
      paths: [],
      reason: "Startup preparation is pending",
      pending: true,
    });
    const suspended = tryBeginGatewaySuspendAdmission(() => {});
    assert.ok(suspended?.commit());
    const clock = t.mock.method(Date, "now", () => restoredAt);
    try {
      let adopted: ProcessSession;
      try {
        recordAgentDatabaseAdmissions([refusal], { source: "startup" });
        await withAgentDatabasePreparationContext(() => preparation, initializeDurableProcesses);
        adopted = getSession(session.id)!;
        await adopted.durable!.observe();
        await Promise.race([waiting.promise, waitForExecSession(adopted)]);
        assert.equal(adopted.exitReason, "memory-limit");
        assert.equal(getFinishedSession(session.id), undefined);
        await adopted.durable!.drain();
        const [pending] = await store.list();
        assert.ok(pending && !pending.notificationSettled);
        assert.equal(pending.result?.reason, "memory-limit");
        await fs.access(record.logPath);
      } finally {
        recordAgentDatabaseAdmissions([], { source: "startup" });
        ready.resolve();
      }
      await waitForExecSession(adopted);
      assert.equal(peekSystemEventEntries(sessionKey).length, 0);
      const output = await readRetiredOutput(execResultId(adopted));
      assert.match(output!, /memory/);
      assert.deepEqual(await store.list(), []);
      await assert.rejects(fs.access(record.logPath), { code: "ENOENT" });
    } finally {
      clock.mock.restore();
      suspended!.release("fixture complete");
    }
  });
});

void it("wakes the chat of a restored service that ends while the read queue is full", async () => {
  await scenario(async (state, managerFile) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, true);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await initializeDurableProcesses();
    const adopted = getSession(id)!;
    assert.equal(hasExitWake(adopted), true);
    const outputKey = execResultId(adopted);
    const suspended = tryBeginGatewaySuspendAdmission(() => {});
    assert.ok(suspended?.commit());
    const reads = fillSessionReadQueue();
    try {
      const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
      await fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited" }));
      const observed = adopted.durable!.observe();
      // A refused read waits two seconds, so the lookup has failed at least once.
      await delay(3_000);
      await reads.release();
      await observed;
      await waitForExecSession(adopted);
      assert.ok(await readRetiredOutput(outputKey), "the finished result must reach its chat");
    } finally {
      await reads.release();
      suspended!.release("fixture complete");
    }
  });
});

void it("stops a restored service's chat while the read queue stays full", async () => {
  await scenario(async (state, managerFile) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, true);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await initializeDurableProcesses();
    const adopted = getSession(id)!;
    const reads = fillSessionReadQueue();
    try {
      const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
      await fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited" }));
      const observed = adopted.durable!.observe();
      await delay(3_000);
      const stopped = stopSessionExecProcesses([sessionKey], () => {}).then(() => "stopped");
      assert.equal(await Promise.race([stopped, delay(5_000)]), "stopped");
      await reads.release();
      await observed;
      assert.deepEqual(await readRetiredOutputs(), []);
      await disposeDurableProcesses();
      resetProcessRegistryForTests();
      await initializeDurableProcesses();
      assert.deepEqual(await readRetiredOutputs(), []);
      assert.equal(peekSystemEventEntries(sessionKey).length, 0);
      assert.equal((await createDurableProcessStore().list())[0]?.notificationSettled, true);
    } finally {
      await reads.release();
    }
  });
});

async function waitUntil(done: () => Promise<boolean>, limitMs = 10_000) {
  for (let waited = 0; waited < limitMs && !(await done()); waited += 100) {
    await delay(100);
  }
}

async function isDeliveryRefused(id: string) {
  const session = listExecSessionsForCancellation().find((candidate) => candidate.id === id);
  return session?.resultRetryLimit?.until !== undefined;
}

// The last Gateway recorded how a service ended, but could not deliver its result.
async function withResultOwedToNextStart(
  cleanupMs: number,
  run: (owed: {
    state: OpenClawTestState;
    store: ReturnType<typeof createDurableProcessStore>;
    logPath: string;
    stop: () => Promise<void>;
  }) => Promise<void>,
  { throughShutdown = false } = {},
) {
  await scenario(async (state, managerFile) => {
    const store = createDurableProcessStore();
    const stop = async () => {
      await disposeDurableProcesses();
      resetProcessRegistryForTests();
    };
    await initializeDurableProcesses();
    const { id } = await launch(state, true);
    await stop();
    const launched = (await store.list())[0]!;
    const suspended = tryBeginGatewaySuspendAdmission(() => {});
    assert.ok(suspended?.commit());
    const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
    const endCommand = () =>
      fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited" }));
    try {
      if (throughShutdown) {
        await store.upsert({ ...launched, cleanupMs });
        await initializeDurableProcesses();
        const adopted = getSession(id)!;
        const reads = fillSessionReadQueue();
        try {
          await endCommand();
          const observed = adopted.durable!.observe();
          await delay(500);
          await settleExecCompletionSaves(250);
          await waitForExecSession(adopted);
          await observed;
          await stop();
        } finally {
          await reads.release();
        }
      } else {
        await endCommand();
        await store.upsert({
          ...launched,
          cleanupMs,
          result: { reason: "exit", exitCode: 0, exitSignal: null, durationMs: 1_000 },
          endedAt: Date.now(),
          notificationSettled: false,
        });
      }
      assert.equal((await store.list())[0]?.notificationSettled, false);
      await fs.access(launched.logPath);
      assert.deepEqual(await readRetiredOutputs(), []);
      await run({ state, store, logPath: launched.logPath, stop });
    } finally {
      suspended!.release("fixture complete");
    }
  });
}

void it("delivers a restored result after the next start when reads stay full through shutdown", async () => {
  await withResultOwedToNextStart(
    1,
    async ({ store, logPath, stop }) => {
      await initializeDurableProcesses();
      await waitUntil(async () => (await store.list()).length === 0);
      const outputs = await readRetiredOutputs();
      assert.equal(outputs.length, 1, "the finished result must reach its chat once");
      assert.ok(outputs[0]);
      assert.deepEqual(await store.list(), []);
      await assert.rejects(fs.access(logPath), { code: "ENOENT" });
      await stop();
      await initializeDurableProcesses();
      assert.deepEqual(await readRetiredOutputs(), outputs);
    },
    { throughShutdown: true },
  );
});

void it("delivers a result kept for the next start once and keeps its record until cleanup", async () => {
  await withResultOwedToNextStart(60_000, async ({ store, logPath, stop }) => {
    await initializeDurableProcesses();
    await waitUntil(async () => (await store.list())[0]?.notificationSettled === true);
    const outputs = await readRetiredOutputs();
    assert.equal(outputs.length, 1, "the finished result must reach its chat once");
    assert.equal((await store.list())[0]?.notificationSettled, true);
    await fs.access(logPath);
    await stop();
    await initializeDurableProcesses();
    await delay(1_000);
    assert.deepEqual(await readRetiredOutputs(), outputs);
  });
});

for (const attempt of ["succeeds", "fails", "is not made"] as const) {
  void it(`handles a result owed for over three hours when its delivery ${attempt}`, async (t) => {
    await withResultOwedToNextStart(1, async ({ state, store, logPath, stop }) => {
      const [owed] = await store.list();
      await store.upsert({ ...owed!, endedAt: Date.now() - 4 * 60 * 60_000 });
      const file = path.join(state.stateDir, "retention.log");
      setLoggerOverride({ level: "warn", file });
      const reads = attempt === "succeeds" ? undefined : fillSessionReadQueue();
      try {
        await initializeDurableProcesses();
        if (attempt === "is not made") {
          await delay(500);
          await settleExecCompletionSaves(250);
          await stop();
          assert.equal((await store.list())[0]?.notificationSettled, false);
          await fs.access(logPath);
          return;
        }
        if (attempt === "fails") {
          await waitUntil(() => isDeliveryRefused(owed!.id), 30_000);
          assert.equal(await isDeliveryRefused(owed!.id), true, "the lookup must share the limit");
          const now = Date.now.bind(Date);
          t.mock.method(Date, "now", () => now() + 3.1 * 60 * 60_000);
          await waitUntil(async () => (await store.list()).length === 0, 20_000);
          assert.deepEqual(await store.list(), [], "a refused lookup must end after three hours");
        }
        await waitUntil(async () => (await store.list()).length === 0);
        t.mock.restoreAll();
        assert.equal(hasExecYieldWake({ agentId: "main", sessionKey }), false);
        assert.deepEqual(await store.list(), []);
        await assert.rejects(fs.access(logPath), { code: "ENOENT" });
        await flushLogger();
        const log = await fs.readFile(file, "utf8").catch(() => "");
        assert.equal(log.includes("was not delivered"), attempt === "fails");
        await reads?.release();
        assert.equal((await readRetiredOutputs()).length, attempt === "succeeds" ? 1 : 0);
      } finally {
        t.mock.restoreAll();
        setLoggerOverride(null);
        await reads?.release();
      }
    });
  });
}

void it("delivers a result kept for the next start when the writer has room only after its save gave up", async () => {
  await withResultOwedToNextStart(1, async ({ store, stop }) => {
    using writer = fillWriterQueue();
    const started = initializeDurableProcesses();
    // The call returns at once until the save is waiting, and then gives it up after 250 ms.
    const deadline = performance.now() + 10_000;
    for (let waited = 0; waited < 250;) {
      assert.ok(performance.now() < deadline, "the refused save never started waiting");
      await delay(50);
      const calledAt = performance.now();
      await settleExecCompletionSaves(250);
      waited = performance.now() - calledAt + 1;
    }
    // An attempt that is still under way must be refused too, before there is room.
    await settleExecCompletionSaves(10_000);
    // From here the record can be closed, although the result was never saved.
    writer.release();
    await started;
    await delay(500);
    await stop();
    assert.equal((await store.list())[0]?.notificationSettled, false);
    assert.deepEqual(await readRetiredOutputs(), []);
    await initializeDurableProcesses();
    await waitUntil(async () => (await store.list()).length === 0);
    const outputs = await readRetiredOutputs();
    assert.equal(outputs.length, 1, "the finished result must reach its chat once");
    assert.ok(outputs[0]);
  });
});

void it("ends a restored result three hours after its first refusal while the writer queue stays full", async (t) => {
  await withResultOwedToNextStart(1, async ({ state, store, stop }) => {
    const file = path.join(state.stateDir, "deadline.log");
    setLoggerOverride({ level: "warn", file });
    const { id, endedAt } = (await store.list())[0]!;
    const reads = fillSessionReadQueue();
    const now = Date.now.bind(Date);
    let hours = 0;
    t.mock.method(Date, "now", () => now() + hours * 60 * 60_000);
    const gaveUp = async () => {
      await flushLogger();
      return (await fs.readFile(file, "utf8").catch(() => "")).includes("stayed full too long");
    };
    let writer: ReturnType<typeof fillWriterQueue> | undefined;
    try {
      const started = initializeDurableProcesses();
      // Startup looks the chat up once without a limit, so the clock may only move after that.
      await waitUntil(() => isDeliveryRefused(id), 30_000);
      assert.equal(await isDeliveryRefused(id), true, "a refused lookup must start the limit");
      // Two hours in, the lookup succeeds. The writer is full from that moment, so the save is refused.
      hours = 2;
      const session = listExecSessionsForCancellation().find((candidate) => candidate.id === id)!;
      let target = session.notifySessionTarget;
      Object.defineProperty(session, "notifySessionTarget", {
        configurable: true,
        get: () => target,
        set: (found: typeof target) => {
          target = found;
          if (found) {
            writer ??= fillWriterQueue(false);
          }
        },
      });
      await reads.release();
      await waitUntil(async () => writer !== undefined, 30_000);
      assert.ok(writer, "the lookup must succeed before the limit");
      // Long enough for the first refused save.
      await delay(500);
      assert.equal(await gaveUp(), false);
      hours = 3.1;
      await waitUntil(gaveUp, 20_000);
      assert.equal(await gaveUp(), true, "every step must share one limit");
      // Long enough to refuse the "delivered" mark as well.
      await delay(500);
      writer.release();
      await started;
      // Nothing holds the waiting chat any more, so the sweep can say that its run has ended.
      const chat = { agentId: "main", sessionKey };
      await waitUntil(async () => !hasExecYieldWake(chat));
      assert.equal(hasExecYieldWake(chat), false);
      assert.deepEqual(await readRetiredOutputs(), []);
      // Its record could not be closed, so the next start still finds it and delivers it, once.
      assert.equal((await store.list())[0]?.notificationSettled, false);
      await stop();
      t.mock.restoreAll();
      writeSessionEntry(
        openOpenClawAgentDatabase({ agentId: "main", env: state.env }),
        sessionKey,
        // Only a chat that began after the command ended has lost its result to a reset.
        { sessionId, sessionStartedAt: endedAt!, updatedAt: Date.now() },
      );
      await initializeDurableProcesses();
      await waitUntil(async () => (await store.list()).length === 0);
      assert.deepEqual(await store.list(), []);
      assert.equal((await readRetiredOutputs()).length, 1);
    } finally {
      t.mock.restoreAll();
      setLoggerOverride(null);
      await reads.release();
      writer?.release();
      await stop();
    }
  });
});

for (const [ended, startedAfterMs] of [
  ["before", 1],
  ["just as", 0],
  ["after", -1],
] as const) {
  void it(`delivers a result kept for the next start whose command ended ${ended} its chat began`, async () => {
    await withResultOwedToNextStart(1, async ({ state, store, logPath }) => {
      const sessionStartedAt = (await store.list())[0]!.endedAt! + startedAfterMs;
      writeSessionEntry(
        openOpenClawAgentDatabase({ agentId: "main", env: state.env }),
        sessionKey,
        { sessionId, sessionStartedAt, updatedAt: Date.now() },
      );
      await initializeDurableProcesses();
      await waitUntil(async () => (await store.list()).length === 0);
      assert.deepEqual(await store.list(), []);
      await assert.rejects(fs.access(logPath), { code: "ENOENT" });
      assert.equal((await readRetiredOutputs()).length, 1, "delivered results");
    });
  });
}

void it("delivers a result kept for the next start after its chat rolled over by itself", async () => {
  await withResultOwedToNextStart(1, async ({ state, store }) => {
    const { endedAt } = (await store.list())[0]!;
    const agent = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const hourAgo = Date.now() - 60 * 60_000;
    writeSessionEntry(agent, sessionKey, {
      sessionId,
      sessionStartedAt: hourAgo,
      lastInteractionAt: hourAgo,
      updatedAt: hourAgo,
    });
    const { sessionEntry } = await initSessionState({
      ctx: buildTestCtx({ Body: "hello", SessionKey: sessionKey }),
      cfg: {
        agents: { entries: { main: {} } },
        session: { reset: { mode: "idle", idleMinutes: 30 } },
      },
      commandAuthorized: true,
    });
    assert.equal(sessionEntry.sessionId, sessionId);
    assert.ok(sessionEntry.sessionStartedAt! > endedAt!, "the chat must have rolled over");
    await initializeDurableProcesses();
    await waitUntil(async () => (await store.list()).length === 0);
    assert.equal((await readRetiredOutputs()).length, 1, "a rollover must not drop the result");
  });
});

void it("withdraws a result on a reset while a queue stays full, but delivers one that only the next start finds", async () => {
  await withResultOwedToNextStart(1, async ({ store, logPath, stop }) => {
    const [owed] = await store.list();
    const reads = fillSessionReadQueue();
    try {
      const started = initializeDurableProcesses();
      await waitUntil(() => isDeliveryRefused(owed!.id), 30_000);
      assert.equal(await isDeliveryRefused(owed!.id), true, "the reset must come after a refusal");
      await stopSessionExecProcesses([sessionKey], () => {});
      await reads.release();
      await started;
      await waitUntil(async () => (await store.list()).length === 0);
      assert.deepEqual(await store.list(), []);
      await assert.rejects(fs.access(logPath), { code: "ENOENT" });
      await stop();
      await initializeDurableProcesses();
      await delay(1_000);
      assert.deepEqual(await readRetiredOutputs(), []);
    } finally {
      await reads.release();
    }
  });

  // No Gateway holds this result during the reset, so nothing can withdraw it.
  await withResultOwedToNextStart(1, async ({ state, store }) => {
    const { endedAt } = (await store.list())[0]!;
    writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), sessionKey, {
      sessionId,
      updatedAt: Date.now(),
    });
    const { resetTriggered, sessionEntry } = await initSessionState({
      ctx: buildTestCtx({
        Body: "/new",
        RawBody: "/new",
        CommandBody: "/new",
        SessionKey: sessionKey,
      }),
      cfg: { agents: { entries: { main: {} } } },
      commandAuthorized: true,
    });
    assert.equal(resetTriggered, true);
    assert.equal(sessionEntry.sessionId, sessionId);
    assert.ok(sessionEntry.sessionStartedAt! > endedAt!, "the chat must have been reset");
    await initializeDurableProcesses();
    await waitUntil(async () => (await store.list()).length === 0);
    assert.equal((await readRetiredOutputs()).length, 1, "delivered results");
  });
});

const undeliverable = {
  "the chat was deleted": (state: OpenClawTestState) => {
    runOpenClawAgentWriteTransaction(
      (agent) => deleteLifecycleTargetRows(agent, { canonicalKey: sessionKey, storeKeys: [] }, []),
      { agentId: "main", env: state.env },
    );
  },
  "the chat was archived": (state: OpenClawTestState) => {
    const agent = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const now = Date.now();
    writeSessionEntry(agent, sessionKey, { sessionId, updatedAt: now, archivedAt: now });
  },
  "notifications were switched off": () =>
    setRuntimeConfigSnapshot({
      agents: { entries: { main: {} } },
      tools: { exec: { notifyOnExit: false } },
    }),
};
for (const [reason, prevent] of Object.entries(undeliverable)) {
  void it(`cleans up a result kept for the next start when ${reason}`, async () => {
    await withResultOwedToNextStart(1, async ({ state, store, logPath }) => {
      prevent(state);
      await initializeDurableProcesses();
      await waitUntil(async () => (await store.list()).length === 0);
      assert.deepEqual(await store.list(), []);
      await assert.rejects(fs.access(logPath), { code: "ENOENT" });
      assert.deepEqual(await readRetiredOutputs(), []);
    });
  });
}

const lostCommandRecord = () => ({
  kind: "ordinary" as const,
  id: "lost-command",
  agentId: "main",
  sessionKey,
  scopeKey: sessionKey,
  unitName: "lost-command",
  logPath: "lost-command.log",
  command: "Background exec",
  startedAt: Date.now(),
  cleanupMs: 60_000,
  maxOutputChars: 8_000,
  notifyOnExit: true,
});

void it("withdraws a lost command's notice when its chat is reset while reads stay full", async () => {
  await scenario(
    async () => {
      const store = createDurableProcessStore();
      await store.upsert(lostCommandRecord());
      const suspended = tryBeginGatewaySuspendAdmission(() => {});
      assert.ok(suspended?.commit());
      const reads = fillSessionReadQueue();
      try {
        await initializeDurableProcesses();
        // A refused read waits two seconds, so the lookup has failed at least once.
        await delay(3_000);
        assert.ok(getSession("lost-command"), "a reset must find the command while it waits");
        const processTool = createProcessTool({ agentId: "main", scopeKey: sessionKey });
        for (const action of ["list", "poll", "log"]) {
          const shown = await processTool.execute(`early-${action}`, {
            action,
            sessionId: "lost-command",
          });
          assert.doesNotMatch(
            JSON.stringify(shown),
            /outcome is unknown|still running|"running"/,
            `${action} must not report an outcome before the lookup ends`,
          );
        }
        await stopSessionExecProcesses([sessionKey], () => {});
        await reads.release();
        // Longer than the pause before the next lookup.
        await delay(6_000);
        assert.deepEqual(await readRetiredOutputs(), [], "a reset must withdraw the notice");
        assert.deepEqual(await store.list(), []);
        await disposeDurableProcesses();
        resetProcessRegistryForTests();
        await initializeDurableProcesses();
        await delay(1_000);
        assert.deepEqual(await readRetiredOutputs(), []);
      } finally {
        await reads.release();
        suspended!.release("fixture complete");
      }
    },
    { ordinaryExec: true },
  );
});

void it("keeps a lost command's notice for the next start when reads stay full through shutdown", async () => {
  await scenario(
    async () => {
      const store = createDurableProcessStore();
      await store.upsert(lostCommandRecord());
      const suspended = tryBeginGatewaySuspendAdmission(() => {});
      assert.ok(suspended?.commit());
      const reads = fillSessionReadQueue();
      try {
        await initializeDurableProcesses();
        await delay(500);
        await settleExecCompletionSaves(250);
        // The last refused lookup takes two seconds.
        await delay(2_500);
        await disposeDurableProcesses();
        assert.equal((await store.list())[0]?.id, "lost-command");
        resetProcessRegistryForTests();
        await reads.release();
        await initializeDurableProcesses();
        await waitUntil(async () => (await readRetiredOutputs())[0] !== undefined);
        const notices = await readRetiredOutputs();
        assert.equal(notices.length, 1, "the lost command must be reported once");
        assert.match(notices[0]!, /outcome is unknown/);
        assert.deepEqual(await store.list(), []);
        await disposeDurableProcesses();
        resetProcessRegistryForTests();
        await initializeDurableProcesses();
        await delay(1_000);
        assert.deepEqual(await readRetiredOutputs(), notices);
      } finally {
        await reads.release();
        suspended!.release("fixture complete");
      }
    },
    { ordinaryExec: true },
  );
});

for (const [room, expected] of [
  ["never has room", /so its outcome is unknown/],
  ["has room for one write", /result 42/],
  ["has room for every write", /result 42/],
  ["saved it but kept its record", /result 42/],
  // The next start cannot match these two records to a result, so it also reports them as unknown.
  ["saved it under the random id of an older version", /result 42/],
  ["kept the record of an earlier command with its id", /result 42/],
] as const) {
  void it(`reports an ordinary command when the writer queue is full at shutdown and ${room}`, async () => {
    await scenario(
      async (state) => {
        const store = createDurableProcessStore();
        const release = path.join(state.workspaceDir, "release");
        const reports = async () =>
          (await listSessionPendingInputs({ agentId: "main", sessionKey, sessionId })).items;
        const cwd = path.join(state.workspaceDir, "old-chat-folder");
        await fs.mkdir(cwd);
        await initializeDurableProcesses();
        const tool = createExecTool({
          host: "gateway",
          security: "full",
          ask: "off",
          bypassHostApprovalFloors: true,
          agentId: "main",
          sessionKey,
          sessionId,
          scopeKey: sessionKey,
          cwd,
          notifyOnExit: true,
        });
        const command = `while [ ! -f '${release}' ]; do sleep 0.05; done; echo "result $((6 * 7)) old-chat-output"; : old-chat-command`;
        const launched = await tool.execute("ordinary-launch", { command, yieldMs: 10 });
        assert.ok(launched.details?.status === "running", JSON.stringify(launched));
        const session = getSession(launched.details.sessionId!)!;
        await waitUntil(async () => (await store.list()).length === 1);
        const [record] = await store.list();
        assert.ok(record);
        const suspended = tryBeginGatewaySuspendAdmission(() => {});
        assert.ok(suspended?.commit());
        const { storePath } = session.notifySessionTarget!;
        const full = room.startsWith("never") || room.includes("older version");
        const reported = room.includes("older version") || room.includes("earlier command") ? 2 : 1;
        const writer = fillWriterQueue();
        let refilled: ReturnType<typeof fillWriterQueue> | undefined;
        try {
          await fs.writeFile(release, "");
          await waitUntil(async () => session.exited);
          await delay(100);
          if (room === "saved it but kept its record") {
            writer.release();
            await waitUntil(async () => (await reports()).length > 0);
            assert.equal((await reports()).length, 1, "SETUP: the result was never saved");
          }
          const settled = settleExecCompletionSaves(full ? 250 : 2_000);
          if (!full) {
            writer.release();
          }
          if (room === "has room for one write") {
            const refill = createDeferredCore<void>();
            Object.defineProperty(session, "notifyOnNextStart", {
              // Read right after the save, before the deletion of the record asks for room.
              get: () => {
                refilled ??= fillWriterQueue(false);
                refill.resolve();
              },
            });
            const ended = settled.then(() => settleExecCompletionSaves(60_000));
            await Promise.race([refill.promise, ended]);
            assert.equal((await reports()).length, 1, "SETUP: no write got through");
            await settled;
            await settleExecCompletionSaves(2_000);
            assert.equal((await store.list()).length, 1, "SETUP: a second write got through");
          }
          await settled;
          if (full) {
            // An attempt already under way must be refused before the writer gets room.
            await settleExecCompletionSaves(5_000);
          }
          await disposeDurableProcesses();
          writer.release();
          refilled?.release();
          if (room === "saved it but kept its record") {
            await store.upsert(record);
          }
          if (room.includes("earlier command")) {
            await store.upsert({ ...record, startedAt: record.startedAt - 60_000 });
          }
          if (room.includes("older version")) {
            await owe({
              id: `exec:${randomUUID()}`,
              to: chatRef({ agentId: "main", sessionKey, storePath: storePath! }),
              kind: "exec",
              text: "Exec completed (older, code 0) :: result 42",
            });
          }
          resetProcessRegistryForTests();
          await initializeDurableProcesses();
          await waitUntil(
            async () => (await store.list()).length === 0 && (await reports()).length >= reported,
          );
          if (room === "saved it but kept its record") {
            // Its real result is saved, so no "outcome is unknown" entry may stay behind for polls.
            await waitUntil(async () => !getSession(record.id) && !getFinishedSession(record.id));
            assert.equal(getSession(record.id) ?? getFinishedSession(record.id), undefined);
          }
          await disposeDurableProcesses();
          const found = await reports();
          assert.equal(found.length, reported, "wrong number of reports");
          const texts = (await readRetiredOutputs()).map(
            (text, index) => text ?? JSON.stringify(found[index]!.message),
          );
          assert.equal(texts.filter((text) => expected.test(text)).length, 1);
          if (room === "never has room") {
            // The chat may have been reset since, so the notice must not carry anything from it.
            assert.match(session.command, /old-chat-command/);
            assert.match(session.aggregated, /old-chat-output/);
            assert.equal(session.cwd, cwd);
            assert.doesNotMatch(
              JSON.stringify([found, texts]),
              /old-chat-/,
              "the saved notice must stay general",
            );
          }
          assert.equal(
            texts.filter((text) => text.includes("outcome is unknown")).length,
            reported === 2 || room === "never has room" ? 1 : 0,
          );
          assert.deepEqual(await store.list(), []);
        } finally {
          writer.release();
          refilled?.release();
          suspended!.release("fixture complete");
        }
      },
      { ordinaryExec: true },
    );
  });
}

void it("reports each wake-armed ordinary command a restart lost, once, with what happened to it", async () => {
  await scenario(
    async (state) => {
      const ordinary = async (command: string) => {
        const tool = createExecTool({
          host: "gateway",
          security: "full",
          ask: "off",
          bypassHostApprovalFloors: true,
          agentId: "main",
          sessionKey,
          sessionId,
          scopeKey: sessionKey,
          cwd: state.workspaceDir,
          notifyOnExit: true,
        });
        const result = await tool.execute("ordinary-launch", { command, yieldMs: 10 });
        assert.ok(result.details?.status === "running", JSON.stringify(result));
        return getSession(result.details.sessionId!)!;
      };
      const store = createDurableProcessStore();
      const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
      const stop = async (session: ProcessSession) => {
        const result = await tool.execute("kill", { action: "kill", sessionId: session.id });
        assert.partialDeepStrictEqual(result.details, { cancellationRequested: true });
        await waitForExecSession(session);
      };
      await initializeDurableProcesses();
      await waitForExecSession(await ordinary("sleep 0.2; printf finished"));
      const cleared = await ordinary("sleep 30");
      await stop(cleared);
      await tool.execute("clear", { action: "clear", sessionId: cleared.id });
      const crashed = await ordinary("sleep 30");
      await delay(5);
      const stopped = await ordinary("sleep 30");
      const unobserved = (id: string, key: string, sandboxContainerName?: string) => {
        const session = createProcessSession({
          id,
          command: "sleep 30",
          agentId: "main",
          sessionKey: key,
          sandboxContainerName,
          startedAt: Date.now(),
          cleanupMs: 60_000,
          maxOutputChars: 8_000,
          totalOutputChars: 0,
          pendingStdoutChars: 0,
          pendingStderrChars: 0,
          pendingOutputDropped: false,
          exited: false,
          truncated: false,
          backgrounded: false,
          cursorKeyMode: "normal",
          notifyOnExit: true,
          notifyOnExitEmptySuccess: true,
        });
        session.notifySessionTarget = stopped.notifySessionTarget;
        markBackgrounded(session);
        return session;
      };
      const sandboxed = unobserved("sandboxed-waiter", sessionKey, "sandbox-container");
      unobserved("incognito-waiter", "agent:main:dashboard:incognito-waiter");
      setExitWakeRecorder(undefined);
      await stop(crashed);
      await stop(stopped);
      await disposeDurableProcesses();
      assert.partialDeepStrictEqual(
        (await store.list()).toSorted((a, b) => a.startedAt - b.startedAt),
        [
          { id: crashed.id, kind: "ordinary", sessionKey, command: "Background exec" },
          { id: stopped.id, kind: "ordinary", sessionKey, command: "Background exec" },
          { id: sandboxed.id, kind: "ordinary", sandboxed: true, sessionKey },
        ],
      );
      assert.equal((await store.list()).length, 3);
      resetProcessRegistryForTests();
      const suspended = tryBeginGatewaySuspendAdmission(() => {});
      assert.ok(suspended?.commit());
      try {
        const prep = createDeferredCore();
        const preparation = {
          hasPendingAgents: true,
          registerInputRecovery: () => {},
          isAgentInputRecoveryPending: () => false,
          waitForAgentPreparation: () => prep.promise,
        };
        await withAgentDatabasePreparationContext(
          () => preparation,
          () =>
            initializeDurableProcesses({
              crashWindows: {
                main: [{ startedAt: crashed.startedAt, endedAt: stopped.startedAt }],
              },
            }),
        );
        assert.equal(hasExecYieldWake({ agentId: "main", sessionKey }), true);
        prep.resolve();
        assert.ok(
          enqueueSystemEvent(`Unrelated completion (${crashed.id.slice(0, 8)})`, {
            sessionKey,
            contextKey: "exec:unrelated-process",
          }),
        );
        const notice = async (session: ProcessSession) => {
          let outputKey = retiredOutputKey(session.id);
          let output = await readRetiredOutput(outputKey);
          for (let turn = 0; turn < 500 && output === undefined; turn++) {
            await delay(10);
            outputKey ??= retiredOutputKey(session.id);
            output = await readRetiredOutput(outputKey);
          }
          assert.ok(outputKey);
          assert.ok(output);
          assert.equal(
            peekSystemEventEntries(sessionKey).some((event) => event.contextKey === outputKey),
            false,
          );
          return output;
        };
        assert.match(
          await notice(crashed),
          process.platform === "linux"
            ? /restarted unexpectedly before it recorded .* outcome is unknown/
            : /It may still be running, but its result will not wake this conversation/,
        );
        assert.match(await notice(stopped), /shut down before it recorded .* outcome is unknown/);
        assert.match(await notice(sandboxed), /It may still be running/);
        assert.equal(
          peekSystemEventEntries(sessionKey).filter(
            (event) => event.contextKey === "exec:unrelated-process",
          ).length,
          1,
        );
        await disposeDurableProcesses();
        assert.equal(hasExecYieldWake({ agentId: "main", sessionKey }), false);
        assert.deepEqual(await store.list(), []);
        consumeSelectedSystemEventEntries(sessionKey, peekSystemEventEntries(sessionKey));
      } finally {
        suspended!.release("fixture complete");
      }
    },
    { ordinaryExec: true },
  );
});

void it("stops a durable service when its session is reset", async () => {
  await scenario(async (state, managerFile) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, false);
    const session = getSession(id)!;
    assert.ok(session.durable);
    await stopSessionExecProcesses([sessionKey], () => {});
    assert.equal(session.exitReason, "manual-cancel");
    assert.equal(JSON.parse(await fs.readFile(managerFile, "utf8")), null);
  });
});

void it("runs a service ordinarily where a durable unit cannot keep its contract", async (t) => {
  await scenario(
    async (state) => {
      await initializeDurableProcesses();
      const service = async (args: Record<string, unknown>) => {
        const tool = createExecTool({
          host: "gateway",
          security: "full",
          ask: "off",
          bypassHostApprovalFloors: true,
          agentId: "main",
          sessionKey,
          sessionId,
          scopeKey: sessionKey,
          cwd: state.workspaceDir,
          notifyOnExit: false,
        });
        const result = await tool.execute("ordinary-service", {
          command: "printf ready",
          background: true,
          ...args,
        });
        assert.ok(result.details?.status === "running", JSON.stringify(result));
        const session = getSession(result.details.sessionId!)!;
        assert.equal(session.durable, undefined);
        await waitForExecSession(session);
        assert.match(session.aggregated, /ready/);
      };
      await service({ pty: true });

      const proxy: SecretEgressProxyHandle = {
        caCertPath: "unused",
        proxyOrigin: "http://127.0.0.1:19090",
        getCertificateStatus: () => assert.fail("unused"),
        registerProcess: () => assert.fail("unused"),
        stop: async () => {},
      };
      publishSecretEgressProxy(proxy);
      try {
        await assert.rejects(
          service({}),
          /Secret egress proxy requires an admitted agent run instance/,
        );
      } finally {
        clearSecretEgressProxy(proxy);
      }

      for (const manager of [systemdDurableSupervisor, launchdDurableSupervisor]) {
        t.mock.method(manager, "requireHost", async () => {
          throw new Error("no user manager");
        });
      }
      await service({});
      assert.deepEqual(await createDurableProcessStore().list(), []);
    },
    { ordinaryExec: true },
  );
});

void it("wakes a restored hidden worker only when it yielded on the command", async () => {
  await withOpenClawTestState({ label: "durable-yielded-worker" }, async (state) => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    openOpenClawStateDatabase({ env: state.env });
    const agent = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    for (const [kind, pauseReason, wakes] of [
      ["yielded", "sessions_yield", true],
      ["running", undefined, false],
    ] as const) {
      const childSessionKey = `agent:main:subagent:${kind}`;
      const childSessionIdentity = { sessionId: kind };
      writeSessionEntry(agent, childSessionKey, {
        ...childSessionIdentity,
        updatedAt: Date.now(),
        spawnDepth: 1,
        spawnedBy: "agent:main:main",
      });
      seedSubagentRunForReadTest({
        runId: `run-${kind}`,
        childSessionKey,
        childSessionIdentity,
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: "Wait for CI",
        cleanup: "keep",
        pauseReason,
      });
      const adopted = createProcessSessionFixture({ id: kind, backgrounded: true });
      Object.assign(adopted, { agentId: "main", sessionKey: childSessionKey, notifyOnExit: true });
      await prepareAdoptedDurableProcessNotification(adopted);
      assert.equal(adopted.notifyOnExit, wakes, kind);
      assert.equal(adopted.resumesYieldedRun === true, wakes, kind);
      if (wakes) {
        const earlier = createProcessSessionFixture({ id: "earlier", backgrounded: true });
        Object.assign(earlier, {
          agentId: "main",
          sessionKey: childSessionKey,
          notifyOnExit: true,
          exited: true,
        });
        await markProcessAwaitedByYield(earlier, "earlier-wait");
        await prepareAdoptedDurableProcessNotification(earlier);
        assert.equal(earlier.notifyOnExit, true, "an earlier wait still owns its service");
        assert.equal(earlier.yieldWaiterRunId, "earlier-wait");
        settleNotifyOnExit(earlier);
        settleNotifyOnExit(adopted);
        adopted.resumesYieldedRun = false;
        adopted.exited = true;
        await prepareAdoptedDurableProcessNotification(adopted);
        assert.equal(adopted.resumesYieldedRun, false);
        assert.equal(adopted.yieldWaiterRunId, undefined);
        const unarmed = createProcessSessionFixture({ id: "unarmed", backgrounded: true });
        Object.assign(unarmed, {
          agentId: "main",
          sessionKey: childSessionKey,
          notifyOnExit: true,
          exited: true,
        });
        await prepareAdoptedDurableProcessNotification(unarmed);
        assert.equal(unarmed.notifyOnExit, true);
        assert.equal(unarmed.yieldWaiterRunId, `run-${kind}`);
        settleNotifyOnExit(unarmed);
      }
    }
  });
});
