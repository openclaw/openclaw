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
import { runWithAgentToolExecutionContext } from "../../packages/agent-core/src/tool-execution-context.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import { GatewayConnectionWork } from "../gateway/server-connection-work.js";
import { prepareGatewayRunShutdown } from "../gateway/server-run-shutdown.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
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
import { forgetReleasedProcesses } from "../process/supervisor/released-processes.js";
import type { SecretEgressProxyHandle } from "../secrets/egress-proxy/proxy-server.js";
import {
  clearSecretEgressProxy,
  publishSecretEgressProxy,
} from "../secrets/egress-proxy/registry.js";
import { chatRef } from "../sessions/chat-ref.js";
import { readPendingOwed } from "../sessions/owed.js";
import { beginSessionEffect } from "../sessions/session-controller.lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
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
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { createOperationalRunInstanceRef } from "./admitted-run-context.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { createDurableProcessStore } from "./bash-durable-process-store.js";
import {
  captureExecRequestCancellation,
  stopSessionExecProcesses,
  stopTaskExecProcesses,
  listServicesWithoutRequester,
  stopRestoredExecServices,
} from "./bash-process-control.js";
import { prepareAdoptedDurableProcessNotification } from "./bash-process-durable-notify.js";
import {
  disposeDurableProcesses,
  initializeDurableProcesses,
  startDurableExecProcess,
} from "./bash-process-durable.js";
import { launchdDurableSupervisor } from "./bash-process-launchd.js";
import {
  readBackgroundProcessActivity,
  readBackgroundProcesses,
  stopBackgroundProcess,
} from "./bash-process-observation.js";
import { listActiveProcessSessionReferences } from "./bash-process-references.js";
import {
  getSession,
  getFinishedSession,
  getActiveBackgroundExecSessionCount,
  createProcessSession,
  hasExecYieldWake,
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
import { readChildCompletionFindings } from "./subagents/announce/subagent-announce-output.js";
import { subagentRuns } from "./subagents/registry/subagent-registry-memory.js";
import { seedSubagentRunForReadTest } from "./subagents/registry/subagent-registry.test-helpers.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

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
  notifyOnExit: boolean | "report",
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
    notifyOnExit: Boolean(notifyOnExit),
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
      replyOnExit: notifyOnExit === "report",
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
      const storePath = session.notifySessionTarget?.storePath;
      assert.ok(storePath);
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
        // The wake itself waits for results that finish close together; the saved row is the promise.
        const owed = await readPendingOwed({
          id: `exec:${processSessionInstanceId(session)}`,
          to: chatRef({ agentId: "main", sessionKey, storePath }),
          kind: "exec",
          text: "",
        });
        assert.match(owed?.text ?? "", /Exec completed/);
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

for (const [name, stops, cancelled] of [
  ["doesn't report a status check that fails because the Gateway stops", true, true],
  ["reports a status check that fails while the Gateway runs", false, false],
  ["reports a status check that fails by itself just as the Gateway stops", true, false],
] as const) {
  void it(name, async (t) => {
    await scenario(async (state) => {
      const connection = new GatewayConnectionWork();
      const log = state.path("exec-warnings.log");
      setLoggerOverride({ level: "warn", consoleLevel: "silent", file: log });
      let now = Math.floor(performance.now());
      t.mock.method(performance, "now", () => now);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      try {
        await initializeDurableProcesses({ observationSignal: connection.signal });
        const { id } = await launch(state, false);
        const checked = createDeferredCore();
        const held = createDeferredCore<{ state: "missing" }>();
        t.mock.method(systemdDurableSupervisor, "read", () => {
          checked.resolve();
          return held.promise;
        });
        now += 1000;
        t.mock.timers.tick(1000);
        await checked.promise;
        if (!cancelled) {
          held.reject(new Error("status check failed"));
        }
        if (stops) {
          connection.beginClose(createAgentRunRestartAbortError());
        }
        await assert.rejects(getSession(id)!.durable!.drain(), {
          name: stops ? "AbortError" : "Error",
        });
        held.resolve({ state: "missing" });
        await nextTurn();
        await flushLogger();
        const warnings = await fs.readFile(log, "utf8").catch(() => "");
        assert.equal(
          warnings.includes("durable process observation or persistence failed"),
          !cancelled,
        );
        assert.equal(getSession(id)?.exited, false);
      } finally {
        t.mock.timers.reset();
        t.mock.restoreAll();
        setLoggerOverride(null);
      }
    });
  });
}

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
      const restoredName = variant === "legacy" ? "Durable background" : expected;
      assert.equal(name(), restoredName);
      const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
      const listed = await tool.execute("list", { action: "list" });
      assert.partialDeepStrictEqual(listed.details, {
        sessions: [{ sessionId: id, name: restoredName }],
      });
      assert.ok(JSON.stringify(listed.content).includes(restoredName));
      assert.equal(
        listActiveProcessSessionReferences({ scopeKey: sessionKey })[0]?.name,
        restoredName,
      );
    });
  });
}

void it("stops a service after a restart only for the person who started it", async () => {
  await scenario(async (state) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, true);
    const store = createDurableProcessStore();
    const [record] = await store.list();
    assert.ok(record);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await store.upsert({
      ...record,
      operatorSource: {
        kind: "gateway",
        snapshot: {
          profileId: "removed-person",
          openclawIdPrincipal: {
            kind: "owner",
            peerKey: `iroh:${"aa".repeat(32)}`,
            authority: {
              v: 2,
              clawId: "synthetic-claw",
              generation: "synthetic-generation",
              grantId: "synthetic-grant",
            },
          },
          scopes: ["operator.admin"],
          assignedRole: null,
          githubLogin: null,
          grant: null,
          aliasBindingIds: [],
          authPolicy: {
            generation: "",
            grantGeneration: "synthetic",
            role: "operator",
            authMethod: "trusted-proxy",
          },
          controlUiAdmin: true,
          localOperator: false,
          sourceIngress: "control-ui",
        },
      },
    });
    await initializeDurableProcesses();
    const stop = (profileId: string) =>
      stopRestoredExecServices(
        (source) => source.kind === "gateway" && source.snapshot.profileId === profileId,
      );
    await stop("someone-else");
    assert.equal(getSession(id)?.exited, false);
    await stop("removed-person");
    assert.equal(getFinishedSession(id)?.exitReason, "manual-cancel");
  });
});

for (const source of ["legacy", "unavailable"] as const) {
  void it(`names a running service with an unprovable saved origin (${source})`, async () => {
    await scenario(async (state) => {
      await initializeDurableProcesses();
      await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey,
          operatorAuthority: createTestOperatorAuthority({
            profileId: "local",
            scopes: ["operator.write"],
            localOwner: true,
          }),
        },
        () => launch(state, false),
      );
      const store = createDurableProcessStore();
      const restart = async () => {
        await disposeDurableProcesses();
        resetProcessRegistryForTests();
      };
      await restart();
      await initializeDurableProcesses();
      assert.deepEqual(await listServicesWithoutRequester(), []);
      const [record] = await store.list();
      assert.ok(record);
      await restart();
      await store.upsert({
        ...record,
        operatorSource:
          source === "legacy" ? undefined : { kind: "unavailable", reason: "no-source" },
      });
      await initializeDurableProcesses();
      assert.deepEqual(await listServicesWithoutRequester(), [record.unitName]);
      assert.equal(getSession(record.id)?.exited, false);
      await getSession(record.id)!.durable!.cancel();
      await waitForExecSession(getSession(record.id) ?? getFinishedSession(record.id)!);
      assert.deepEqual(await listServicesWithoutRequester(), []);
    });
  });
}

void it("knows who started a service that reports nothing when it ends", async () => {
  await scenario(async (state) => {
    await initializeDurableProcesses();
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "removed-person",
      scopes: ["operator.write"],
      recoverySnapshot: {
        profileId: "removed-person",
        scopes: ["operator.write"],
        assignedRole: null,
        githubLogin: null,
        grant: null,
        aliasBindingIds: [],
        authPolicy: {
          generation: "",
          grantGeneration: "synthetic",
          role: "operator",
          authMethod: "trusted-proxy",
        },
        controlUiAdmin: false,
        localOperator: false,
        sourceIngress: "control-ui",
      },
    });
    const { id } = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey, operatorAuthority },
      () => launch(state, false),
    );
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await initializeDurableProcesses();
    assert.equal(getSession(id)?.exited, false);
    await stopRestoredExecServices(
      (source) => source.kind === "gateway" && source.snapshot.profileId === "removed-person",
    );
    assert.equal(getFinishedSession(id)?.exitReason, "manual-cancel");
  });
});

void it("stops a service that is restored after its person was removed", async () => {
  await scenario(async (state) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, true);
    const store = createDurableProcessStore();
    const [record] = await store.list();
    assert.ok(record);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await store.upsert({
      ...record,
      operatorSource: {
        kind: "gateway",
        snapshot: {
          profileId: "removed-person",
          openclawIdPrincipal: {
            kind: "owner",
            peerKey: `iroh:${"aa".repeat(32)}`,
            authority: {
              v: 2,
              clawId: "synthetic-claw",
              generation: "synthetic-generation",
              grantId: "synthetic-grant",
            },
          },
          scopes: ["operator.admin"],
          assignedRole: null,
          githubLogin: null,
          grant: null,
          aliasBindingIds: [],
          authPolicy: {
            generation: "",
            grantGeneration: "synthetic",
            role: "operator",
            authMethod: "trusted-proxy",
          },
          controlUiAdmin: true,
          localOperator: false,
          sourceIngress: "control-ui",
        },
      },
    });
    // The Gateway accepts changes to members before it has restored every service.
    const stopping = stopRestoredExecServices(
      (source) => source.kind === "gateway" && source.snapshot.profileId === "removed-person",
    );
    await initializeDurableProcesses();
    await stopping;
    assert.equal(getFinishedSession(id)?.exitReason, "manual-cancel");
  });
});

void it("re-adopts persisted work with scoped list/log/poll/kill and restart admission", async () => {
  await scenario(async (state, managerFile) => {
    await initializeDurableProcesses();
    const delivery = normalizeSessionDeliveryState({
      context: { channel: "telegram", to: "123", accountId: "work", threadId: "42" },
    });
    writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), sessionKey, {
      sessionId,
      updatedAt: Date.now(),
      delivery,
    });
    const runId = "private-parent";
    registerAgentRunContext(runId, {
      agentId: "main",
      sessionKey,
      sessionEventDelivery: false,
      privateParentCompletion: true,
    });
    const { id } = await withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey,
        operationalRunInstance: createOperationalRunInstanceRef(runId),
        receiptAuthority: () => true,
      },
      () => launch(state, "report"),
    );
    clearAgentRunContext(runId);
    const store = createDurableProcessStore();
    const [record] = await store.list();
    assert.equal(record?.id, id);
    assert.equal(record.execDelivery?.visibility, "parent");
    assert.match(record.execDelivery?.reportRoute ?? "", /123.*work.*42/);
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
    assert.deepEqual(getSession(id)?.execDelivery, record.execDelivery);
    assert.equal(
      readBackgroundProcessActivity({ scopeKeys: [sessionKey], agentId: "main" }).waiting,
      true,
    );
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

void it("still waits for a yielded command's result after a restart", async () => {
  await scenario(async (state) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, true);
    const waiting = (chatAnswered = false) =>
      readBackgroundProcessActivity({ scopeKeys: [sessionKey], agentId: "main", chatAnswered })
        .waiting;
    assert.equal(waiting(), false, "a command that merely keeps running is not awaited");
    await markProcessAwaitedByYield(getSession(id)!, "yielded-run");
    assert.equal(waiting(), true);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await initializeDurableProcesses();
    assert.equal(waiting(), true);
    assert.equal(waiting(true), false, "a later answer ends the wait after a restart too");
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

for (const [cleanup, cleared] of [
  ["kill", false],
  ["reset", false],
  ["task", false],
  ["reset", true],
  ["kill", true],
] as const) {
  void it(
    "keeps a restored durable child under " +
      cleanup +
      " cleanup" +
      (cleared ? " after clearing its launcher" : ""),
    { skip: process.platform !== "linux" },
    async (t) => {
      await scenario(async (state) => {
        const task =
          cleanup === "task"
            ? {
                runId: "recovered-child-task",
                childSessionKey: "agent:main:subagent:recovered-child",
                childSessionIdentity: { sessionId, lifecycleRevision: "revision" },
                childAgentId: "main",
                spawnMode: "run" as const,
              }
            : undefined;
        if (task) {
          seedSubagentRunForReadTest(task);
          t.after(() => subagentRuns.clear());
        }
        const key = task?.childSessionKey ?? sessionKey;
        if (cleared) {
          setRuntimeConfigSnapshot({
            tools: { exec: { cleanupMs: 60_000 } },
            agents: { entries: { main: { tools: { exec: { cleanupMs: 120_000 } } } } },
          });
        }
        await initializeDurableProcesses();
        const { id } = await launch(state, false, undefined, undefined, "printf worker", task);
        const session = getSession(id)!;
        if (task) {
          await session.durable!.setTaskRunId?.(task.runId);
        }
        using child = spawn("cat", { stdio: ["pipe", "ignore", "ignore"] });
        const closed = once(child, "close");
        await once(child, "spawn");
        const pid = child.pid;
        assert.ok(pid);
        let holdRead = false;
        const readStarted = createDeferredCore();
        const releaseRead = createDeferredCore();
        t.mock.method(systemdDurableSupervisor, "read", async () => {
          if (holdRead) {
            readStarted.resolve();
            await releaseRead.promise;
          }
          return {
            state: "exited" as const,
            reason: "exit" as const,
            exitCode: 7,
            exitSignal: null,
            result: "success",
            survivors: [{ pid, command: "cat" }],
          };
        });
        t.mock.method(
          systemdDurableSupervisor,
          "cleanup",
          async () => child.exitCode !== null || child.signalCode !== null,
        );
        const survivors = () =>
          readBackgroundProcesses({ scopeKeys: [key], agentId: "main" }).processes.filter(
            (process) => process.processId !== id && process.status === "running",
          );
        try {
          await session.durable!.observe();
          await waitForExecSession(session);
          const store = createDurableProcessStore();
          const [record] = await store.list();
          assert.equal(record?.result?.exitCode, 7);
          if (task) {
            assert.equal(record?.startedByTaskRunId, task.runId);
          }
          assert.equal(survivors().length, 1);
          if (cleared) {
            const tool = createProcessTool({ agentId: "main", sessionKey: key, scopeKey: key });
            await tool.execute("clear", { action: "clear", sessionId: id });
            await session.durable!.drain();
            assert.equal(getFinishedSession(id), undefined);
            assert.equal((await store.list())[0]?.cleanupMs, 0);
          }
          await disposeDurableProcesses();
          await forgetReleasedProcesses(key);
          resetProcessRegistryForTests();
          holdRead = cleanup === "reset";
          await initializeDurableProcesses();
          const restored = getSession(id);
          if (holdRead) {
            assert.ok(restored);
            const observing = restored.durable!.observe();
            await readStarted.promise;
            const tool = createProcessTool({ agentId: "main", sessionKey: key, scopeKey: key });
            if (cleared) {
              assert.deepEqual(
                readBackgroundProcesses({ scopeKeys: [key], agentId: "main" }).processes,
                [],
                "a cleared launcher must remain hidden while survivor discovery is pending",
              );
              const listed = await tool.execute("list", { action: "list" });
              assert.deepEqual(listed.details, { status: "completed", sessions: [] });
            }
            const polling = cleared
              ? tool.execute("poll-cleared", { action: "poll", sessionId: id })
              : undefined;
            const resetStarted = createDeferredCore();
            const resetting = stopSessionExecProcesses([key], () => resetStarted.resolve());
            await resetStarted.promise;
            releaseRead.resolve();
            const [, , polled] = await Promise.all([observing, resetting, polling]);
            if (cleared) {
              assert.match(JSON.stringify(polled), /no longer tracked/);
            }
          } else {
            if (restored) {
              await restored.durable!.observe();
              await waitForExecSession(restored);
            }
            const [survivor] = survivors();
            assert.ok(survivor, "the live child must be tracked after restoring its finished root");
            const survivorSession = getSession(survivor.processId)!;
            assert.equal(survivorSession.pid, pid);
            await nextTurn();
            assert.equal(isPidDefinitelyDead(pid), false);
            if (task) {
              seedSubagentRunForReadTest({
                ...task,
                endedAt: Date.now(),
                outcome: { status: "ok" },
              });
              await stopTaskExecProcesses(
                (process) => process.startedByTaskRunId === task.runId,
                () => {},
              );
            } else {
              const tool = createProcessTool({ agentId: "main", sessionKey: key, scopeKey: key });
              await tool.execute("kill", { action: "kill", sessionId: survivor.processId });
              await closed;
              await waitForExecSession(survivorSession);
              const confirmed = await tool.execute("confirm", {
                action: "poll",
                sessionId: survivor.processId,
              });
              assert.partialDeepStrictEqual(confirmed.details, {
                status: "completed",
                exitReason: "manual-cancel",
              });
              if (cleared) {
                assert.equal(getFinishedSession(survivor.processId)?.cleanupMs, 120_000);
              }
            }
          }
          assert.ok(isPidDefinitelyDead(pid), "Recovered child survived " + cleanup + " cleanup");
          await closed;
          if (cleared) {
            assert.equal(getFinishedSession(id), undefined);
          } else {
            const [saved] = await store.list();
            assert.deepEqual(saved?.result, record?.result);
            assert.equal(saved?.endedAt, record?.endedAt);
          }
        } finally {
          releaseRead.resolve();
          await Promise.all(
            survivors().map(async (row) => {
              await getSession(row.processId)?.adopted?.stop();
            }),
          );
          child.kill();
          await closed;
        }
      });
    },
  );
}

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

void it(
  "ends a refused stop unconfirmed and lets Stop try again after a restart",
  { timeout: 20_000 },
  async (t) => {
    await scenario(async (state) => {
      await initializeDurableProcesses();
      const { id } = await launch(state, false);
      const scope = { agentId: "main", scopeKeys: [sessionKey] };
      await getSession(id)!.durable!.observe();
      assert.ok(getSession(id)!.pid);
      const refused = t.mock.method(systemdDurableSupervisor, "stop", async () => {
        throw new Error("user manager unreachable");
      });
      await assert.rejects(
        stopSessionExecProcesses([sessionKey], () => {}),
        /still draining$/,
      );
      refused.mock.restore();
      const stoppable = { status: "running", canStop: true };
      assert.partialDeepStrictEqual(readBackgroundProcesses(scope).processes[0], stoppable);

      await disposeDurableProcesses();
      resetProcessRegistryForTests();
      await initializeDurableProcesses();
      const [row] = readBackgroundProcesses(scope).processes;
      assert.partialDeepStrictEqual(row, stoppable);

      assert.deepEqual(stopBackgroundProcess(scope, row!), { requested: true });
      await waitForExecSession(getSession(id)!);
      assert.equal(readBackgroundProcesses(scope).processes[0]?.status, "killed");
    });
  },
);

void it("returns only output no acknowledged poll returned on the first poll after restart", async () => {
  await scenario(async (state) => {
    await initializeDurableProcesses();
    const { id } = await launch(state, false);
    const tool = createProcessTool({ agentId: "main", sessionKey, scopeKey: sessionKey });
    const poll = (callId: string) => {
      const args = { action: "poll", sessionId: id };
      const toolCall = { type: "toolCall" as const, id: callId, name: "process", arguments: args };
      const assistantMessage = makeAgentAssistantMessage({
        content: [toolCall],
        stopReason: "toolUse",
      });
      return runWithAgentToolExecutionContext({ toolCall, assistantMessage }, () =>
        tool.execute(callId, args),
      );
    };
    assert.match(JSON.stringify((await poll("unacknowledged")).content), /worker ready/);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    const [record] = await createDurableProcessStore().list();
    assert.equal(record?.readOffset, undefined);
    await initializeDurableProcesses();
    const acknowledged = await poll("acknowledged");
    assert.match(JSON.stringify(acknowledged.content), /worker ready/);
    acknowledgeInternalToolResult(acknowledged);
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await fs.appendFile(record!.logPath, "x".repeat(19_000) + "y".repeat(988) + "\nwhile down\n");
    await withEnvAsync({ OPENCLAW_BASH_PENDING_MAX_OUTPUT_CHARS: "1000" }, () =>
      initializeDurableProcesses(),
    );
    const restored = await poll("restored");
    assert.doesNotMatch(
      JSON.stringify(restored.content),
      /x{2}/,
      "restored poll must retain only the configured pending tail",
    );
    assert.match(JSON.stringify(restored.content), /y{988}\\nwhile down/);
    assert.doesNotMatch(JSON.stringify(restored.content), /worker ready/);
    const log = await tool.execute("log", { action: "log", sessionId: id });
    assert.match(JSON.stringify(log.content), /worker ready\\nx{19000}y{988}\\nwhile down/);
    acknowledgeInternalToolResult(restored);
    await fs.appendFile(record!.logPath, "direct only\n");
    const direct = await tool.execute("direct", { action: "poll", sessionId: id });
    assert.match(JSON.stringify(direct.content), /direct only/);
    await fs.appendFile(record!.logPath, "after direct\n");
    acknowledgeInternalToolResult(await poll("after-direct"));
    await disposeDurableProcesses();
    resetProcessRegistryForTests();
    await initializeDurableProcesses();
    const replayed = JSON.stringify((await poll("replayed")).content);
    assert.match(replayed, /direct only\\nafter direct/);
    assert.doesNotMatch(replayed, /while down/);
  });
});

void it("records a downtime exit as one display-only session result", async (t) => {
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
      for (const unavailable of [false, true]) {
        await disposeDurableProcesses();
        resetProcessRegistryForTests();
        if (unavailable) {
          const refuse = async () => {
            throw new Error("status unavailable during retained-result recovery");
          };
          t.mock.method(systemdDurableSupervisor, "read", refuse);
        }
        await initializeDurableProcesses();
        const reAdopted = getSession(id)!;
        await tool.execute("retained-list", { action: "list" });
        const retained = await tool.execute("retained", { action: "poll", sessionId: id });
        await waitForExecSession(reAdopted);
        assert.equal(getFinishedSession(id)?.exitCode, 7);
        assert.match(JSON.stringify(retained), /worker final output/);
        assert.equal(peekSystemEventEntries(sessionKey).length, 0);
        assert.equal(await readRetiredOutput(outputKey), output);
      }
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
      const unobserved = (
        id: string,
        key: string,
        facts?: Pick<ProcessSession, "sandboxContainerName" | "mcpTask">,
      ) => {
        const session = createProcessSession({
          id,
          command: "sleep 30",
          agentId: "main",
          sessionKey: key,
          ...facts,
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
        if (id === "sandboxed-waiter") {
          session.execDelivery = { visibility: "parent", reportRoute: "original" };
        }
        markBackgrounded(session);
        return session;
      };
      const sandboxed = unobserved("sandboxed-waiter", sessionKey, {
        sandboxContainerName: "sandbox-container",
      });
      await delay(5);
      const mcpJob = unobserved("mcp-waiter", sessionKey, {
        mcpTask: true,
      });
      unobserved("incognito-waiter", "agent:main:dashboard:incognito-waiter");
      setExitWakeRecorder(undefined);
      await stop(crashed);
      await stop(stopped);
      await disposeDurableProcesses();
      const records = await store.list();
      assert.partialDeepStrictEqual(
        records.toSorted((a, b) => a.startedAt - b.startedAt),
        [
          { id: crashed.id, kind: "ordinary", sessionKey, command: "Background exec" },
          { id: stopped.id, kind: "ordinary", sessionKey, command: "Background exec" },
          { id: sandboxed.id, kind: "ordinary", sandboxed: true, sessionKey },
          { id: mcpJob.id, kind: "ordinary", mcpTask: true, sessionKey },
        ],
      );
      assert.equal(records.length, 4);
      assert.ok(records.every((record) => !("restartTraceparent" in record)));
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
        const savedNotices = async () =>
          JSON.stringify(
            await listSessionPendingInputs({ agentId: "main", sessionKey, sessionId }),
          );
        for (let i = 0; i < 1_000 && !(await savedNotices()).includes('"mcpTask":true'); i++) {
          await delay(10);
        }
        assert.match(await savedNotices(), /MCP job .* may have finished it/);
        assert.match(await savedNotices(), /"mcpTask":true/);
        assert.match(await savedNotices(), /"visibility":"parent"/);
        assert.doesNotMatch(await savedNotices(), /"reportRoute"/);
        for (let i = 0; i < 1_000 && getFinishedSession(mcpJob.id); i++) {
          await delay(10);
        }
        assert.equal(getFinishedSession(mcpJob.id), undefined);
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
        restrictsTraffic: false,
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
