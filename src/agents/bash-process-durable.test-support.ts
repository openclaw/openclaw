import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, it } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { isMainThread } from "node:worker_threads";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import { GatewayConnectionWork } from "../gateway/server-connection-work.js";
import { prepareGatewayRunShutdown } from "../gateway/server-run-shutdown.js";
import { withExecRequestTurn } from "../infra/exec-request-context.js";
import { enqueueSystemEvent, peekSystemEventEntries } from "../infra/system-events.js";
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
import { beginSessionEffect } from "../sessions/session-controller.lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createAgentDatabaseInspectionRefusal,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import { withAgentDatabasePreparationContext } from "../state/agent-database-preparation-context.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createDurableProcessStore } from "./bash-durable-process-store.js";
import { stopSessionExecProcesses } from "./bash-process-control.js";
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
  createProcessSession,
  hasExecYieldWake,
  listExecSessionsForCancellation,
  markBackgrounded,
  markProcessAwaitedByYield,
  retireExecYieldWake,
  settleNotifyOnExit,
  processSessionInstanceId,
  type ProcessSession,
  setExitWakeRecorder,
  waitForExecSession,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { systemdDurableSupervisor } from "./bash-process-systemd.js";
import { hasExitWake } from "./bash-tools.exec-output.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { createProcessTool } from "./bash-tools.process.js";
import { createAgentRunRestartAbortError } from "./run-termination.js";
import { resolveOwnSpillFile } from "./sessions/tools/private-temp-file.js";
import {
  describeReadyEndedSubagentCommands,
  stopEndedSubagentProcesses,
} from "./subagents/registry/subagent-registry-execution-cleanup.js";
import { subagentRuns } from "./subagents/registry/subagent-registry-memory.js";
import { seedSubagentRunForReadTest } from "./subagents/registry/subagent-registry.test-helpers.js";

assert.equal(isMainThread, true, "Durable exec requires the host SQLite writer broker");
after(shutdownProcessSupervisor);
const sessionKey = "agent:main:durable-proof";
const sessionId = "durable-session";

function retiredOutputKey(id: string): string | undefined {
  const process = getFinishedSession(id) ?? getSession(id);
  return process && `exec:${processSessionInstanceId(process)}`;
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
} else if (args.includes('stop') || args.includes('reset-failed')) {
  if (read()?.unit === args.at(-1)) save(null);
}
else if (args.includes('show')) {
  const current = read();
  const value = current?.unit === args.at(-1) ? current : null;
  if (value && value.finalOutput) {
    fs.appendFileSync(value.properties.StandardOutput.slice(7), value.finalOutput);
    delete value.finalOutput;
    save(value);
  }
  if (!value) { console.log('LoadState=not-found'); process.exitCode = 4; }
  else console.log('LoadState=loaded\\nActiveState=active\\nSubState=' +
    (value.state === 'running' ? 'running' : 'exited') + '\\nMainPID=' +
    (value.state === 'running' ? '4321' : '0') + '\\nExecMainCode=1\\nExecMainStatus=' +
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
) {
  const tool = createExecTool({
    host: "gateway",
    security: "full",
    ask: "off",
    bypassHostApprovalFloors: true,
    agentId: "main",
    sessionKey,
    sessionId,
    scopeKey: sessionKey,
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

for (const assignment of ["before-exit", "after-exit"] as const) {
  void it(`reports a restored finished follow-up without trying to cancel it (${assignment})`, async () => {
    await scenario(async (state, managerFile) => {
      const taskRunId = "restored-terminal-followup";
      const records = createDurableProcessStore();
      const findRecord = async (id: string) => (await records.list()).find((row) => row.id === id);
      await initializeDurableProcesses();
      const { id } = await launch(state, false, undefined, undefined, "printf worker");
      let source = getSession(id)!;
      if (assignment === "before-exit") {
        await source.durable!.setTaskRunId!(taskRunId);
        await disposeDurableProcesses();
        resetProcessRegistryForTests();
        seedSubagentRunForReadTest({
          runId: taskRunId,
          childAgentId: "main",
          childSessionKey: sessionKey,
          childSessionIdentity: { sessionId },
          spawnMode: "session",
          pauseReason: "sessions_yield",
        });
        try {
          await initializeDurableProcesses();
          source = getSession(id)!;
          await source.durable!.observe();
          assert.equal(source.startedByTaskRunId, taskRunId);
          assert.equal(source.cancellationRequested, undefined);
        } finally {
          subagentRuns.clear();
        }
      }
      const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
      await fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited", exitCode: 7 }));
      const observed = source.durable!.observe();
      if (assignment === "after-exit") {
        await Promise.all([observed, source.durable!.setTaskRunId!(taskRunId)]);
      } else {
        await observed;
      }
      await waitForExecSession(source);
      const written = await findRecord(id);
      assert.equal(written?.result?.exitCode, 7);
      assert.equal(written?.startedByTaskRunId, taskRunId);
      assert.equal(source.terminalStatus, "completed");
      await disposeDurableProcesses();
      resetProcessRegistryForTests();

      seedSubagentRunForReadTest({
        runId: taskRunId,
        childAgentId: "main",
        childSessionKey: sessionKey,
        childSessionIdentity: { sessionId },
        spawnMode: "session",
        endedAt: Date.now(),
        outcome: { status: "ok" },
      });
      try {
        const restoreStartedAt = performance.now();
        await initializeDurableProcesses();
        const restoreMs = performance.now() - restoreStartedAt;
        const adopted = getSession(id) ?? getFinishedSession(id);
        assert.ok(adopted && adopted !== source);
        const immediateNotice = describeReadyEndedSubagentCommands(subagentRuns.get(taskRunId));
        console.log(
          "STARTUP_TERMINAL_RESTORE",
          JSON.stringify({
            records: 1,
            terminalRecords: 1,
            restoreMs: Number(restoreMs.toFixed(2)),
            hadResultAtInitialization: adopted.exited,
            hadTaskAtInitialization: adopted.startedByTaskRunId === taskRunId,
            reportAtInitialization: Boolean(immediateNotice),
          }),
        );
        assert.match(immediateNotice ?? "", /- Durable background \(code 7\)/);
        stopEndedSubagentProcesses({ runIds: [taskRunId] });
        await adopted.durable!.observe();
        await waitForExecSession(adopted);
        await adopted.durable!.drain();

        const restored = await findRecord(id);
        assert.deepEqual(restored?.result, written?.result);
        assert.equal(restored?.cancellationRequested, undefined);
        assert.equal(adopted.cancellationRequested, undefined);
        assert.equal(adopted.terminalStatus, source.terminalStatus);
        assert.equal(adopted.exitCode, 7);
        assert.match(adopted.aggregated, /worker ready/);
        assert.equal(restored?.startedByTaskRunId, taskRunId, "saved terminal task link");
        assert.equal(adopted.startedByTaskRunId, taskRunId, "restored terminal task link");
        const notice = describeReadyEndedSubagentCommands(subagentRuns.get(taskRunId));
        assert.match(notice ?? "", /- Durable background \(code 7\)/);
        await createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey }).execute(
          "remove-finished-task",
          { action: "remove", sessionId: id },
        );
        await adopted.durable!.setTaskRunId!("late-after-remove");
        await adopted.durable!.drain();
        assert.equal(await findRecord(id), undefined);
      } finally {
        subagentRuns.clear();
      }
    });
  });
}

for (const mode of ["restart", "task end", "follow-up restart"]) {
  void it(`preserves a natural exit and stops only owned descendants (${mode})`, async (t) => {
    await scenario(async (state, managerFile) => {
      const runId = "offline-exit";
      await initializeDurableProcesses();
      const { id } = await launch(state, false);
      await getSession(id)!.durable!.setTaskRunId!(runId);
      if (mode !== "task end") {
        await disposeDurableProcesses();
        resetProcessRegistryForTests();
      }
      const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
      await fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited", exitCode: 7 }));
      seedSubagentRunForReadTest({
        runId,
        childSessionKey: sessionKey,
        childAgentId: "main",
        childSessionIdentity: { sessionId },
        spawnMode: mode === "follow-up restart" ? "session" : "run",
        endedAt: Date.now(),
        outcome: { status: "ok" },
      });
      using child = mode === "follow-up restart" ? undefined : spawn("sleep", ["60"]);
      if (child) {
        await once(child, "spawn");
        const read = systemdDurableSupervisor.read.bind(systemdDurableSupervisor);
        t.mock.method(systemdDurableSupervisor, "read", async (unit: string) => {
          const status = await read(unit);
          return status.state === "exited"
            ? { ...status, survivors: [{ pid: child.pid! }] }
            : status;
        });
      }
      const closed = child && once(child, "close", { signal: AbortSignal.timeout(10_000) });
      try {
        if (mode !== "task end") {
          await initializeDurableProcesses();
        } else {
          stopEndedSubagentProcesses({ runIds: [runId] });
        }
        if (mode === "follow-up restart") {
          const owner = subagentRuns.get(runId)!;
          subagentRuns.delete(runId);
          seedSubagentRunForReadTest({
            runId: "unrelated",
            childSessionKey: sessionKey,
            childAgentId: "main",
            spawnMode: "run",
            endedAt: Date.now(),
            outcome: { status: "ok" },
          });
          assert.equal(
            describeReadyEndedSubagentCommands(subagentRuns.get("unrelated")),
            undefined,
          );
          subagentRuns.set(runId, owner);
          const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
          await tool.execute("refresh", { action: "list" });
        }
        const command = getSession(id) ?? getFinishedSession(id)!;
        await waitForExecSession(command);
        const [record] = await createDurableProcessStore().list();
        assert.partialDeepStrictEqual(record?.result, { reason: "exit", exitCode: 7 });
        assert.equal(record?.cancellationRequested, undefined);
        assert.equal(command.cancellationRequested, undefined);
        assert.equal(record?.startedByTaskRunId, runId);
        const notice = describeReadyEndedSubagentCommands(subagentRuns.get(runId));
        assert.match(notice ?? "", /code 7/);
        await closed;
      } finally {
        subagentRuns.clear();
      }
    });
  });
}

void it("reports a previously polled exit neutrally while draining a running command", async (t) => {
  await scenario(async (state, managerFile) => {
    const taskRunId = "restored-task-with-mixed-results";
    const store = createDurableProcessStore();
    await initializeDurableProcesses();
    const { id: endedId } = await launch(state, false, undefined, "Saved exit", "printf worker");
    const ended = getSession(endedId)!;
    await ended.durable!.setTaskRunId!(taskRunId);
    const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
    await fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited", exitCode: 7 }));
    await ended.durable!.observe();
    await waitForExecSession(ended);
    const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
    acknowledgeInternalToolResult(
      await tool.execute("read", { action: "poll", sessionId: endedId }),
    );
    assert.equal(ended.terminalPollObserved, true);
    const saved = (await store.list()).find((record) => record.id === endedId);
    assert.equal(saved?.result?.exitCode, 7);
    assert.ok(saved?.endedAt);
    const { id: runningId } = await launch(state, false, undefined, "Running command", "sleep 60");
    await getSession(runningId)!.durable!.setTaskRunId!(taskRunId);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await store.upsert({ ...saved, notifyOnExit: true, notificationSettled: false });
    seedSubagentRunForReadTest({
      runId: taskRunId,
      childSessionKey: sessionKey,
      childAgentId: "main",
      childSessionIdentity: { sessionId },
      spawnMode: "run",
      endedAt: Math.max(saved.endedAt + 1, Date.now()),
      outcome: { status: "ok" },
    });
    const task = subagentRuns.get(taskRunId);
    assert.ok(task);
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
    const snapshot = (session: ProcessSession) => ({
      notice: describeReadyEndedSubagentCommands(task),
      exitCode: session.exitCode,
      finalizing: session.finalizing,
      requestCancelled: Boolean(session.requestCancelled),
      cancellationRequested: Boolean(session.cancellationRequested),
      wakeCount: peekSystemEventEntries(sessionKey).length,
    });
    try {
      let adopted: ProcessSession;
      let before: ReturnType<typeof snapshot>;
      try {
        const failedRead = createDeferredCore();
        t.mock.method(
          systemdDurableSupervisor,
          "read",
          async () => {
            failedRead.resolve();
            throw new Error("Service status temporarily unavailable");
          },
          { times: 1 },
        );
        await withAgentDatabasePreparationContext(() => preparation, initializeDurableProcesses);
        await waiting.promise;
        const result = getFinishedSession(endedId);
        assert.ok(result?.exited && result.finalizing);
        adopted = result;
        const running = getSession(runningId) ?? getFinishedSession(runningId);
        assert.ok(running);
        await failedRead.promise;
        assert.equal(running.cancellationRequested, undefined);
        await tool.execute("refresh", { action: "list" });
        assert.equal(running.cancellationRequested, true);
        await waitForExecSession(running);
        assert.equal(running.exitReason, "manual-cancel");
        before = snapshot(adopted);
      } finally {
        ready.resolve();
      }
      await waitForExecSession(adopted);
      const settled = snapshot(adopted);
      assert.equal(before.finalizing, true);
      assert.equal(settled.finalizing, false);
      for (const result of [before, settled]) {
        assert.doesNotMatch(result.notice ?? "", /never received/);
        assert.match(result.notice ?? "", /- Durable background \(code 7\)/);
        assert.equal(result.exitCode, 7);
        assert.equal(result.requestCancelled, false);
        assert.equal(result.cancellationRequested, false);
        assert.equal(result.wakeCount, 0);
      }
      assert.match(adopted.aggregated, /worker ready/);
    } finally {
      ready.resolve();
      subagentRuns.clear();
    }
  });
});

void it("restores a saved exit before service-manager cleanup settles", async (t) => {
  await scenario(async (state, managerFile) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, false, undefined, undefined, "printf worker");
    const source = getSession(id)!;
    await source.durable!.setTaskRunId!("held-cleanup-task");
    const manager: ManagerRecord = JSON.parse(await fs.readFile(managerFile, "utf8"));
    await fs.writeFile(managerFile, JSON.stringify({ ...manager, state: "exited", exitCode: 7 }));
    await source.durable!.observe();
    await waitForExecSession(source);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const cleanup = systemdDurableSupervisor.cleanup.bind(systemdDurableSupervisor);
    const hold = t.mock.method(
      systemdDurableSupervisor,
      "cleanup",
      async (...args: Parameters<typeof cleanup>) => {
        entered.resolve();
        await release.promise;
        return cleanup(...args);
      },
    );
    const startup = initializeDurableProcesses();
    try {
      await entered.promise;
      const returned = await Promise.race([startup.then(() => true), delay(750, false)]);
      const result = getFinishedSession(id);
      assert.ok(result?.exited && result.finalizing);
      assert.equal(result.exitCode, 7);
      assert.match(result.aggregated, /worker ready/);
      assert.equal(result.startedByTaskRunId, "held-cleanup-task");
      assert.equal(returned, true, "saved exit must not wait for service-manager cleanup");
    } finally {
      release.resolve();
      await startup;
      const restored = getFinishedSession(id);
      if (restored) {
        await waitForExecSession(restored);
      }
      hold.mock.restore();
    }
  });
});

void it("keeps a running durable process removed across restart", async () => {
  await scenario(async (state) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, false);
    const session = getSession(id)!;
    const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
    const removed = await tool.execute("remove", { action: "remove", sessionId: id });
    assert.partialDeepStrictEqual(removed.details, { cancellationRequested: true });
    await waitForExecSession(session);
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
      const reAdopted = getFinishedSession(id);
      assert.ok(reAdopted);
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
        const retained = listExecSessionsForCancellation().find(
          (candidate) => candidate.id === session.id,
        );
        assert.ok(retained?.exited && retained.finalizing);
        adopted = retained;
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
      const output = await readRetiredOutput(`exec:${processSessionInstanceId(adopted)}`);
      assert.match(output!, /memory/);
      assert.deepEqual(await store.list(), []);
      await assert.rejects(fs.access(record.logPath), { code: "ENOENT" });
    } finally {
      clock.mock.restore();
      suspended!.release("fixture complete");
    }
  });
});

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
      const stop = async (session: ProcessSession, action: "kill" | "remove") => {
        const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
        const result = await tool.execute(action, { action, sessionId: session.id });
        assert.partialDeepStrictEqual(result.details, { cancellationRequested: true });
        await waitForExecSession(session);
      };
      await initializeDurableProcesses();
      await waitForExecSession(await ordinary("sleep 0.2; printf finished"));
      await stop(await ordinary("sleep 30"), "remove");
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
      await stop(crashed, "kill");
      await stop(stopped, "kill");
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
            ? /was stopped when the Gateway restarted unexpectedly/
            : /It may still be running, but its result will not wake this conversation/,
        );
        assert.match(await notice(stopped), /was stopped when the Gateway shut down/);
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
        const { consumeSelectedSystemEventEntries } = await import("../infra/system-events.js");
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
