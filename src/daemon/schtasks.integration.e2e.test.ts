import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findVitestResourceOwner } from "../../scripts/lib/vitest-resource-ownership.mts";
import { nativeSchtasksIntegrationEnabled } from "../../scripts/lib/vitest-worker-declarations.mts";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { installDoctorGatewayService } from "../commands/doctor-gateway-installation.js";
import { resolveDoctorUpdateAdmission } from "../commands/doctor-maintenance-admission.js";
import { readGatewayOwnerLease } from "../infra/gateway-owner-lease.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { defaultRuntime } from "../runtime.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withEnvAsync } from "../test-utils/env.js";
import { resolveGatewayWindowsTaskName } from "./constants.js";
import { execSchtasks } from "./schtasks-exec.js";
import {
  resolveStartupEntryPaths,
  resolveTaskLauncherScriptPath,
  resolveTaskScriptPath,
} from "./schtasks-layout.js";
import { readWindowsProcessSnapshot } from "./schtasks-process-snapshot.js";
import { probeScheduledTaskExists } from "./schtasks-state-probe.js";
import { writeTaskXmlTempFile } from "./schtasks-xml.js";
import {
  assertUnattendedLeastPrivilegeTask,
  canBindLoopbackPort,
  DIAGNOSTIC_TEXT_LIMIT,
  readFailureDiagnosticSnapshot,
  readProcessPriorities,
  readRelatedProcessDiagnostics,
  readTaskDefinitionSnapshot,
  readTaskPrincipal,
  readTaskXml,
  resolveDiagnosticReplacements,
  sanitizeDiagnosticText,
  sanitizeTaskXml,
  waitForCompletedScheduledTaskRun,
  waitForRuntimeStatus,
  writeFailureDiagnostics,
  type ExternalStopObservation,
  type FailureDiagnosticSnapshot,
  type ScheduledTaskPrincipal,
} from "./schtasks.integration-observation.test-support.js";
import * as proof from "./schtasks.integration.test-helpers.js";
import {
  buildGatewayTaskSupervisorProgramArguments,
  createGatewayTaskSupervisorProbe,
  expectCleanHostedGatewayStopEvents,
  expectGatewayTaskSupervisorProcessAlive,
  expectPlannedGatewayRestartEvents,
  expectScheduledTaskProbeOrigin,
  isProcessAlive,
  proveHostedGatewayRestart,
  proveStartupFallbackGatewayControl,
  stopGatewayTaskWithPowerShell,
  waitForGatewayTaskSupervisorExit,
  waitForGatewayTaskSupervisorProcesses,
  waitForProcessExit,
  writeGatewayTaskSupervisorProbe,
} from "./schtasks.task-supervisor.native-test-support.js";
import { auditGatewayServiceConfig } from "./service-audit.js";
import type { GatewayServiceEnv } from "./service-types.js";
import { resolveGatewayService } from "./service.js";

const WAIT_INTERVAL_MS = 200;
const WAIT_TIMEOUT_MS = 30_000;
const TASK_STATE_READY = 3;
const TASK_STATE_RUNNING = 4;

async function sleep(delayMs = WAIT_INTERVAL_MS): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not reserve a loopback port for the Scheduled Task probe");
  }
  const port = (address as AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

async function waitForLoopbackPortRelease(port: number): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await canBindLoopbackPort(port)) {
      return;
    }
    await sleep();
  }
  throw new Error(`Timed out waiting for Scheduled Task loopback port ${port} to be reusable`);
}

async function clearActivePid(activePidPath: string, pid: number): Promise<void> {
  const activePid = Number.parseInt(await fs.readFile(activePidPath, "utf8").catch(() => ""), 10);
  if (activePid === pid) {
    await fs.rm(activePidPath, { force: true });
  }
}

async function forceKillActiveProcess(params: {
  activePidPath: string;
  eventsPath: string;
  probePath: string;
}): Promise<void> {
  await sleep();
  let activePidText: string;
  try {
    activePidText = await fs.readFile(params.activePidPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  const activePid = Number.parseInt(activePidText.trim(), 10);
  if (!Number.isSafeInteger(activePid) || activePid <= 1) {
    throw new Error(`Invalid Scheduled Task active process id: ${activePidText.trim() || "empty"}`);
  }
  if (!isProcessAlive(activePid)) {
    await fs.rm(params.activePidPath, { force: true });
    return;
  }
  const normalizedProbePath = params.probePath.replaceAll("/", "\\").toLowerCase();
  const normalizedEventsPath = params.eventsPath.replaceAll("/", "\\").toLowerCase();
  const snapshot = readWindowsProcessSnapshot();
  if (!snapshot) {
    throw new Error("Could not verify Scheduled Task probe ownership during cleanup");
  }
  const activeProcess = snapshot.find((entry) => entry.ProcessId === activePid);
  const commandLine = (activeProcess?.CommandLine ?? "").replaceAll("/", "\\").toLowerCase();
  if (!commandLine.includes(normalizedProbePath) || !commandLine.includes(normalizedEventsPath)) {
    throw new Error(
      `Refused to kill reused or unverifiable Scheduled Task process id ${activePid}`,
    );
  }
  try {
    process.kill(activePid, "SIGKILL");
  } catch {}
  await waitForProcessExit(activePid);
  await fs.rm(params.activePidPath, { force: true });
}

async function cleanupNativeTask(params: {
  externalStop?: ExternalStopObservation;
  activePidPath: string;
  eventsPath: string;
  preserveEvidence: boolean;
  probePath: string;
  rootDir: string;
  scriptPath: string;
  serviceOutput: string;
  stateDir: string;
  taskName: string;
}): Promise<void> {
  const cleanupErrors: unknown[] = [];
  const replacements = resolveDiagnosticReplacements({
    rootDir: params.rootDir,
    stateDir: params.stateDir,
  });
  const snapshotParams = {
    eventsPath: params.eventsPath,
    probePath: params.probePath,
    replacements,
    scriptPath: params.scriptPath,
    taskName: params.taskName,
  };
  let preCleanup: FailureDiagnosticSnapshot | null = null;
  let preCleanupError: string | null = null;
  if (params.preserveEvidence) {
    try {
      preCleanup = await readFailureDiagnosticSnapshot(snapshotParams);
    } catch (error) {
      preCleanupError = error instanceof Error ? error.message : String(error);
    }
  }
  const endResult = await execSchtasks(["/End", "/TN", params.taskName]).catch((error: unknown) => {
    cleanupErrors.push(error);
    return null;
  });
  if (params.preserveEvidence) {
    let postEnd: FailureDiagnosticSnapshot | null = null;
    let postEndError: string | null = null;
    try {
      postEnd = await readFailureDiagnosticSnapshot(snapshotParams);
    } catch (error) {
      postEndError = error instanceof Error ? error.message : String(error);
    }
    try {
      await writeFailureDiagnostics({
        externalStop: params.externalStop,
        cleanupEnd: endResult,
        postEnd,
        postEndError,
        preCleanup,
        preCleanupError,
        replacements,
        rootDir: params.rootDir,
        serviceOutput: params.serviceOutput,
      });
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  try {
    await forceKillActiveProcess({
      activePidPath: params.activePidPath,
      eventsPath: params.eventsPath,
      probePath: params.probePath,
    });
  } catch (error) {
    cleanupErrors.push(error);
  }
  const deletion = await execSchtasks(["/Delete", "/F", "/TN", params.taskName]).catch(
    (error: unknown) => {
      cleanupErrors.push(error);
      return null;
    },
  );
  const taskExists = probeScheduledTaskExists(params.taskName);
  if (taskExists === null) {
    cleanupErrors.push(new Error(`Could not verify Scheduled Task cleanup for ${params.taskName}`));
  } else if (taskExists) {
    const detail = deletion ? (deletion.stderr || deletion.stdout).trim() : "";
    cleanupErrors.push(
      new Error(
        `Scheduled Task cleanup left ${params.taskName} registered${detail ? `: ${detail}` : ""}`,
      ),
    );
  }
  const remaining = readRelatedProcessDiagnostics([
    params.scriptPath,
    params.probePath,
    params.eventsPath,
  ]);
  if (!remaining.ok || remaining.truncated) {
    cleanupErrors.push(new Error("Could not verify Scheduled Task process cleanup"));
  } else if (remaining.processes.length > 0) {
    cleanupErrors.push(new Error("Scheduled Task cleanup left related processes alive"));
  }
  try {
    // Service guards observe config in this test process. Native child exit does
    // not close that parent-held database; release only this fixture before unlink.
    const databasePath = resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: params.stateDir });
    const cachedStateHandleClosed = await closeOpenClawStateDatabaseByPathAsync(databasePath);
    console.log(`[windows-schtasks-cleanup] ${JSON.stringify({ cachedStateHandleClosed })}`);
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "Native Scheduled Task resource cleanup failed");
  }
  if (params.preserveEvidence) {
    return;
  }
  // Stop at the first filesystem failure so remaining fixture evidence survives.
  for (const cleanupPath of [params.stateDir, params.rootDir]) {
    await fs.rm(cleanupPath, { recursive: true, force: true });
  }
}

function resolveTestId(): string {
  const configured = process.env.CI_WINDOWS_SCHTASKS_TEST_ID?.trim();
  if (!configured) {
    return randomUUID().slice(0, 8);
  }
  if (!/^[a-z0-9-]{1,48}$/u.test(configured)) {
    throw new Error("CI_WINDOWS_SCHTASKS_TEST_ID must use lowercase letters, digits, or -");
  }
  return configured;
}

async function createIntegrationRoot(
  configuredRoot: string | undefined,
  id: string,
): Promise<string> {
  if (!configuredRoot) {
    return fs.mkdtemp(path.join(os.tmpdir(), `openclaw-schtasks-int-${id}-`));
  }
  const rootDir = path.resolve(configuredRoot);
  try {
    // Cleanup may only remove a directory this exact run created.
    await fs.mkdir(rootDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`CI_WINDOWS_SCHTASKS_ROOT must not already exist: ${rootDir}`, {
        cause: error,
      });
    }
    throw error;
  }
  return rootDir;
}

describe("schtasks Windows integration fixture isolation", () => {
  it("refuses to reuse or delete an existing configured root", async () => {
    const existingRoot = path.join(os.tmpdir(), `openclaw-schtasks-existing-${randomUUID()}`);
    await fs.mkdir(existingRoot);
    try {
      await expect(createIntegrationRoot(existingRoot, "existing")).rejects.toThrow(
        "CI_WINDOWS_SCHTASKS_ROOT must not already exist",
      );
      await fs.access(existingRoot);
    } finally {
      await fs.rm(existingRoot, { recursive: true, force: true });
    }
  });

  it("redacts task identities without rewriting placeholders", () => {
    expect(
      sanitizeDiagnosticText("openclaw user on host-user", [
        ["openclaw", "<product>"],
        ["user", "<task-user>"],
      ]),
    ).toBe("<product> <task-user> on host-<task-user>");
    expect(
      sanitizeTaskXml("<Task><Author>private</Author><UserId>S-1-5-21</UserId></Task>", [
        ["user", "<task-user>"],
      ]),
    ).toBe("<Task><Author><task-user></Author><UserId><task-user></UserId></Task>");
    expect(
      sanitizeTaskXml("<Task><Author>private</Author><UserId>S-1-5-21</UserId></Task>", [
        ["openclaw", "<product>"],
      ]),
    ).toBe("<Task><Author><task-user></Author><UserId><task-user></UserId></Task>");
  });
});

const nativeEntrypoints = nativeSchtasksIntegrationEnabled
  ? (await import("./schtasks-native-entrypoints.test-support.js")).schtasksNativeEntrypoints
  : undefined;
const installedInput = process.env.CI_WINDOWS_SCHTASKS_INSTALLED_INPUT?.trim();
const installedCell = process.env.CI_WINDOWS_SCHTASKS_INSTALLED_CELL;
const installedFixture = installedInput
  ? await import("./schtasks.installed-package.test-support.js")
  : undefined;

describe.runIf(nativeSchtasksIntegrationEnabled)("schtasks Windows integration", () => {
  let nativeLifetime: ReturnType<typeof createFixtureLifetime> | undefined;
  afterEach(() => nativeLifetime?.cleanup());

  async function runNativeLifecycle(
    moduleUrls: { taskSupervisor: URL; hostedStop: URL; startupFallback: URL },
    lifetime: ReturnType<typeof createFixtureLifetime>,
  ): Promise<void> {
    const id = resolveTestId();
    const configuredRoot = process.env.CI_WINDOWS_SCHTASKS_ROOT?.trim();
    const rootDir = await createIntegrationRoot(configuredRoot, id);
    const accountHome = os.userInfo().homedir;
    const profile = `schtasks-int-${id}`;
    const stateDir = path.join(accountHome, `.openclaw-${profile}`);
    const activePidPath = path.join(rootDir, "active-pid.txt");
    const eventsPath = path.join(rootDir, "runs.txt");
    const probe = createGatewayTaskSupervisorProbe(rootDir);
    const gatewayPort = await reserveLoopbackPort();
    const taskName = resolveGatewayWindowsTaskName(profile);
    const stdout = new PassThrough();
    let serviceOutput = "";
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      if (serviceOutput.length < DIAGNOSTIC_TEXT_LIMIT) {
        serviceOutput = `${serviceOutput}${chunk}`.slice(0, DIAGNOSTIC_TEXT_LIMIT);
      }
    });
    const env: GatewayServiceEnv = {
      ...process.env,
      APPDATA: path.join(rootDir, "appdata"),
      HOME: accountHome,
      USERPROFILE: accountHome,
      OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
      OPENCLAW_GATEWAY_PORT: String(gatewayPort),
      OPENCLAW_HOME: undefined,
      OPENCLAW_PROFILE: profile,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_TASK_SCRIPT: undefined,
      OPENCLAW_TASK_SCRIPT_NAME: undefined,
      OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER: "1",
      OPENCLAW_WINDOWS_TASK_NAME: undefined,
    };
    const scriptPath = resolveTaskScriptPath(env);
    const launcherPath = resolveTaskLauncherScriptPath(env, scriptPath);

    await writeGatewayTaskSupervisorProbe({
      activePidPath,
      eventsPath,
      moduleUrls,
      probe,
      stateDir,
    });

    let testFailed = false;
    let testError: unknown;
    let externalStop: ExternalStopObservation | undefined;
    const lifecyclePids: number[] = [];
    let installedPrincipal: ScheduledTaskPrincipal | null = null;
    let pendingProof: { path: string; content: string } | undefined;
    const programArguments = buildGatewayTaskSupervisorProgramArguments({
      activePidPath,
      eventsPath,
      gatewayPort,
      probe,
    });
    const installedCommand = {
      programArguments,
      workingDirectory: rootDir,
      environment: {
        OPENCLAW_PROFILE: profile,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
        OPENCLAW_GATEWAY_PORT: String(gatewayPort),
        OPENCLAW_WINDOWS_TASK_NAME: taskName,
        OPENCLAW_SERVICE_KIND: "gateway",
        OPENCLAW_SERVICE_MARKER: "openclaw",
      },
    };
    try {
      await fs.mkdir(stateDir);
      await fs.writeFile(path.join(stateDir, "openclaw.json"), "{}\n");
      pendingProof = await withEnvAsync(env, async () => {
        const startupFallbackProof = await proof.proveNativeStartupFallbackLaunch({
          env,
          rootDir,
          runtimeModuleUrl: moduleUrls.startupFallback,
        });
        const defaultTaskBefore = await readTaskDefinitionSnapshot("OpenClaw Gateway");
        const service = resolveGatewayService();
        const readRuntime = () => service.readRuntime(env);
        const expectRunningProbe = (
          run: { pid: number; ppid: number },
          processes: { childPid: number; supervisorPid: number },
        ) => {
          for (const pid of [run.pid, processes.childPid]) {
            expect(isProcessAlive(pid), `Scheduled Task probe ${pid} did not remain alive`).toBe(
              true,
            );
          }
          expectGatewayTaskSupervisorProcessAlive(processes.supervisorPid, probe.probePath);
          expectScheduledTaskProbeOrigin({
            eventsPath,
            probePath: probe.probePath,
            run,
            scriptPath,
            readRelatedProcessDiagnostics,
          });
        };

        expect((await execSchtasks(["/Query", "/TN", taskName])).code).not.toBe(0);
        expect(path.relative(stateDir, scriptPath)).not.toMatch(/^\.\.(?:[\\/]|$)/u);
        expect(await canBindLoopbackPort(gatewayPort)).toBe(true);

        await service.install({
          env,
          stdout,
          ...installedCommand,
          description: `OpenClaw CI Scheduled Task integration ${id}`,
        });

        const failedProcesses = await waitForGatewayTaskSupervisorProcesses({
          probe,
          failedAttempt: true,
        });
        installedPrincipal = await waitForCompletedScheduledTaskRun(taskName, 23);
        await waitForGatewayTaskSupervisorExit(failedProcesses);

        expect((await execSchtasks(["/Query", "/TN", taskName])).code).toBe(0);
        const taskXml = await readTaskXml(taskName);
        if (!taskXml) {
          throw new Error(`Could not export Scheduled Task XML for ${taskName}`);
        }
        expect(taskXml).toContain("<UserId>");
        expect(taskXml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
        expect(taskXml).toContain("<Priority>4</Priority>");
        assertUnattendedLeastPrivilegeTask({
          taskXml,
          principal: installedPrincipal,
          scriptPath,
        });
        for (const startupEntryPath of resolveStartupEntryPaths(env)) {
          await expect(fs.access(startupEntryPath)).rejects.toThrow();
        }
        const command = await service.readCommand(env);
        expect(command?.programArguments).toEqual(programArguments);
        expect(command?.environment?.OPENCLAW_GATEWAY_PORT).toBe(String(gatewayPort));
        expect(command?.environment?.OPENCLAW_SERVICE_KIND).toBe("gateway");
        expect(command?.environment?.OPENCLAW_WINDOWS_TASK_NAME).toBe(taskName);
        // An executed exit 23 need not trigger Scheduler retry. Request recovery only
        // after failure cleanup; IgnoreNew prevents overlap if Scheduler also retries.
        const recoveryMutations: string[] = [];
        await service.start({
          env,
          stdout,
          onMutation: (mutation) => recoveryMutations.push(mutation.mode),
        });
        expect(recoveryMutations).toEqual(["schtasks-start"]);
        const recoveredRun = await proof.waitForExactProbeRun(eventsPath, 1);
        const recoveredPid = recoveredRun.pid;
        const recoveredProcesses = await waitForGatewayTaskSupervisorProcesses({ probe });
        expect(recoveredPid).not.toBe(failedProcesses.childPid);
        expect(recoveredProcesses.supervisorPid).not.toBe(failedProcesses.supervisorPid);
        lifecyclePids.push(recoveredPid);
        const externalStops = [];
        let externalRun = recoveredRun;
        let externalProcesses = recoveredProcesses;
        for (const [stopIndex, method] of ["schtasks /End", "Stop-ScheduledTask"].entries()) {
          if (stopIndex > 0) {
            await service.start({ env, stdout });
            const nextRun = await proof.waitForExactProbeRun(eventsPath, 2);
            const nextProcesses = await waitForGatewayTaskSupervisorProcesses({ probe });
            expect(nextRun.pid).not.toBe(externalRun.pid);
            expect(nextProcesses.supervisorPid).not.toBe(externalProcesses.supervisorPid);
            externalRun = nextRun;
            externalProcesses = nextProcesses;
            lifecyclePids.push(nextRun.pid);
          }
          expectRunningProbe(externalRun, externalProcesses);
          expect(await canBindLoopbackPort(gatewayPort)).toBe(false);
          await waitForRuntimeStatus(readRuntime, "running", externalRun.pid);
          expect(readTaskPrincipal(taskName).taskState).toBe(TASK_STATE_RUNNING);
          const processCapture = readRelatedProcessDiagnostics([
            probe.probePath,
            eventsPath,
            scriptPath,
          ]);
          expect(processCapture.ok).toBe(true);
          expect(processCapture.truncated).toBe(false);
          expect(processCapture.processes.map((entry) => entry.ProcessId)).toEqual(
            expect.arrayContaining([externalRun.pid, externalProcesses.supervisorPid]),
          );
          const ownedPids = Array.from(
            new Set([
              externalRun.pid,
              externalProcesses.childPid,
              externalProcesses.supervisorPid,
              ...processCapture.ownedPids,
            ]),
          );
          externalStop = {
            method,
            gatewayPid: externalRun.pid,
            ...externalProcesses,
            ownedPids,
            before: processCapture,
          };
          // External Scheduler stop must own extinction; service.stop() also kills
          // listeners and would conceal a surviving hidden launcher process tree.
          if (method === "schtasks /End") {
            const stopped = await execSchtasks(["/End", "/TN", taskName]);
            expect(stopped.code, stopped.stderr || stopped.stdout).toBe(0);
          } else {
            stopGatewayTaskWithPowerShell(taskName);
          }
          try {
            await Promise.all(ownedPids.map((pid) => waitForProcessExit(pid)));
          } catch (error) {
            externalStop.failure = {
              capturedAt: new Date().toISOString(),
              // Include the original PIDs even if an orphan lost its matching ancestor.
              processCapture: readRelatedProcessDiagnostics([], ownedPids),
              signalProbes: ownedPids.map((pid) => {
                try {
                  process.kill(pid, 0);
                  return { pid, error: null };
                } catch (probeError) {
                  return { pid, error: String(probeError) };
                }
              }),
            };
            throw error;
          }
          await waitForLoopbackPortRelease(gatewayPort);
          await waitForRuntimeStatus(readRuntime, "stopped");
          const stoppedTask = readTaskPrincipal(taskName);
          expect(stoppedTask.taskState).toBe(TASK_STATE_READY);
          await clearActivePid(activePidPath, externalRun.pid);
          expect((await execSchtasks(["/Query", "/TN", taskName])).code).toBe(0);
          externalStops.push({
            method,
            gatewayPid: externalRun.pid,
            ...externalProcesses,
            pids: ownedPids,
            taskState: stoppedTask.taskState,
            lastTaskResult: stoppedTask.lastTaskResult,
            portReleaseRebind: true,
          });
        }

        const ownerlessState = readGatewayOwnerLease({ env, current: true })?.state ?? "absent";
        expect(["absent", "dead"]).toContain(ownerlessState);
        const doctorAdmission = resolveDoctorUpdateAdmission(env);
        const ownerlessStopMutations: string[] = [];
        // Doctor's SQLite admission must remain usable while a Ready Task holds state exclusion.
        await service.stop({
          env,
          stdout,
          assertCurrent: doctorAdmission.assertCurrent,
          onMutation: (mutation) => ownerlessStopMutations.push(mutation.mode),
        });
        expect(ownerlessStopMutations).toEqual([]);
        doctorAdmission.assertCurrent();

        const startMutations: string[] = [];
        await service.start({
          env,
          stdout,
          assertCurrent: doctorAdmission.assertCurrent,
          onMutation: (mutation) => startMutations.push(mutation.mode),
        });
        expect(startMutations).toEqual(["schtasks-start"]);
        const startedRun = await proof.waitForExactProbeRun(eventsPath, 3);
        const startedPid = startedRun.pid;
        const startedProcesses = await waitForGatewayTaskSupervisorProcesses({ probe });
        expectRunningProbe(startedRun, startedProcesses);
        expect(await canBindLoopbackPort(gatewayPort)).toBe(false);
        await waitForRuntimeStatus(readRuntime, "running", startedPid);
        expect(readTaskPrincipal(taskName).taskState).toBe(TASK_STATE_RUNNING);
        await service.start({ env, stdout });
        await proof.waitForExactProbeRun(eventsPath, 3);

        const restartMutations: string[] = [];
        const restartResult = await service.restart({
          env,
          stdout,
          onMutation: (mutation) => restartMutations.push(mutation.mode),
        });
        expect(restartResult).toMatchObject({
          outcome: "completed",
          taskSettlement: {
            status: "settled",
            taskName,
            lastRunResult: expect.stringMatching(/^-?\d+$/u),
            ended: expect.any(Boolean),
          },
        });
        expect(restartMutations).toEqual(["schtasks-end", "schtasks-restart"]);
        const restartedRun = await proof.waitForExactProbeRun(eventsPath, 4);
        const restartedPid = restartedRun.pid;
        const restartedProcesses = await waitForGatewayTaskSupervisorProcesses({ probe });
        lifecyclePids.push(startedPid, restartedPid);
        expectRunningProbe(restartedRun, restartedProcesses);
        await waitForProcessExit(startedPid);
        await waitForGatewayTaskSupervisorExit(startedProcesses);
        await clearActivePid(activePidPath, startedPid);
        expect(await canBindLoopbackPort(gatewayPort)).toBe(false);
        await waitForRuntimeStatus(readRuntime, "running", restartedPid);
        expect(readTaskPrincipal(taskName).taskState).toBe(TASK_STATE_RUNNING);

        const hostedRestart = await proveHostedGatewayRestart({
          canBindLoopbackPort,
          eventsPath,
          expectedRunCount: 5,
          gatewayPort,
          previousGatewayPid: restartedPid,
          previousProcesses: restartedProcesses,
          probe,
          waitForExactProbeRun: proof.waitForExactProbeRun,
        });
        const hostedRestartPid = hostedRestart.gatewayPid;
        const hostedRestartProcesses = hostedRestart.processes;
        lifecyclePids.push(hostedRestartPid);
        await waitForRuntimeStatus(readRuntime, "running", hostedRestartPid);
        expect(readTaskPrincipal(taskName).taskState).toBe(TASK_STATE_RUNNING);

        // Keep the generated failure policy enabled. A successful hosted exit
        // must settle through the supervisor, without external /End or task edits.
        expect(taskXml).toContain("<Interval>PT1M</Interval>");
        // Exported XML can omit Enabled=true; inspect the registered task's effective value.
        expect(readTaskPrincipal(taskName).enabled).toBe(true);
        const response = await fetch("http://127.0.0.1:" + gatewayPort + "/approved-stop", {
          method: "POST",
          signal: AbortSignal.timeout(WAIT_TIMEOUT_MS),
        });
        expect(response.status).toBe(200);
        const scheduled = await response.json();
        expect(scheduled).toEqual({ outcome: "scheduled", nativeCompleted: false });
        await waitForProcessExit(hostedRestartPid);
        await waitForGatewayTaskSupervisorExit(hostedRestartProcesses);
        await clearActivePid(activePidPath, hostedRestartPid);
        await waitForLoopbackPortRelease(gatewayPort);
        await waitForRuntimeStatus(readRuntime, "stopped");
        const stoppedPrincipal = await waitForCompletedScheduledTaskRun(taskName, 0);
        expect(stoppedPrincipal.enabled).toBe(true);
        const hostedEvents = (await fs.readFile(eventsPath + ".hosted-stop", "utf8"))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                phase: string;
                pid: number;
                code?: number;
                roots?: number;
                active?: number;
                queued?: number;
                keys?: string[];
              },
          );
        const restartEvents = hostedEvents.filter((event) => event.pid === restartedPid);
        expectPlannedGatewayRestartEvents(restartEvents);
        const gatewayEvents = hostedEvents.filter((event) => event.pid === hostedRestartPid);
        expectCleanHostedGatewayStopEvents(gatewayEvents);
        const supervisorEvents = hostedEvents.filter(
          (event) => event.pid === hostedRestartProcesses.supervisorPid,
        );
        expect(supervisorEvents.filter((event) => event.phase !== "bounded-environment")).toEqual([
          expect.objectContaining({ phase: "supervisor-joined", code: 0 }),
          expect.objectContaining({ phase: "process-exit", code: 0 }),
        ]);
        for (const event of hostedEvents.filter(
          (candidate) => candidate.phase === "bounded-environment",
        )) {
          expect(event.keys?.length).toBeGreaterThan(0);
          expect(event.keys).toContain("OPENCLAW_WINDOWS_TASK_NAME");
          expect(
            event.keys?.some((key) =>
              /TOKEN|SECRET|PASSWORD|CREDENTIAL|(^|_)(KEY|KEYS)$|ACTIONS_|GITHUB_|AZURE_|AWS_/u.test(
                key,
              ),
            ),
          ).toBe(false);
        }
        const runEventsBefore = await fs.readFile(eventsPath, "utf8");
        const observationStartedAt = Date.now();
        // PT1M is a behavior under test, not a timeout workaround. Preserve the
        // suite's existing 240s and the workflow step's 5m caps.
        do {
          await sleep(1_000);
          expect(await fs.readFile(eventsPath, "utf8")).toBe(runEventsBefore);
        } while (Date.now() - observationStartedAt < 65_000);
        expect(readTaskPrincipal(taskName)).toEqual(stoppedPrincipal);
        expect(await readTaskXml(taskName)).toBe(taskXml);
        expect(await canBindLoopbackPort(gatewayPort)).toBe(true);
        const remaining = readRelatedProcessDiagnostics([probe.probePath, eventsPath, scriptPath]);
        expect(remaining.ok).toBe(true);
        expect(remaining.processes).toEqual([]);
        const hostedStopProof = {
          boundary: "HTTP approved SystemAgent operation + root/queue + runGatewayLoop",
          response: scheduled,
          gatewayPid: hostedRestartPid,
          ...hostedRestartProcesses,
          events: hostedEvents,
          taskState: stoppedPrincipal.taskState,
          lastTaskResult: stoppedPrincipal.lastTaskResult,
          definitionSha256: createHash("sha256").update(taskXml).digest("hex"),
          definition: sanitizeTaskXml(
            taskXml,
            resolveDiagnosticReplacements({ rootDir, stateDir }),
          ),
          definitionUnchanged: true,
          taskEnabled: stoppedPrincipal.enabled,
          restartInterval: "PT1M",
          noRestartObservedMs: Date.now() - observationStartedAt,
        };
        const hostedRestartProof = {
          response: hostedRestart.response,
          previousGatewayPid: restartedPid,
          gatewayPid: hostedRestartPid,
          previousChildPid: restartedProcesses.childPid,
          childPid: hostedRestartProcesses.childPid,
          supervisorPid: hostedRestartProcesses.supervisorPid,
          supervisorPreserved:
            hostedRestartProcesses.supervisorPid === restartedProcesses.supervisorPid,
          portRecovered: hostedRestart.portRecovered,
          events: restartEvents,
        };

        const releasedXmlPath = await writeTaskXmlTempFile(
          taskXml.replace("<Priority>4</Priority>", "<Priority>7</Priority>"),
        );
        try {
          const released = await execSchtasks([
            "/Create",
            "/F",
            "/TN",
            taskName,
            "/XML",
            releasedXmlPath,
          ]);
          expect(released.code, released.stderr || released.stdout).toBe(0);
        } finally {
          await fs.rm(path.dirname(releasedXmlPath), { recursive: true, force: true });
        }
        const releasedXml = await readTaskXml(taskName);
        expect(releasedXml).not.toContain("<Priority>4</Priority>");
        const releasedCommand = await service.readCommand(env);
        if (!releasedCommand) {
          throw new Error(`Could not read the released Scheduled Task ${taskName}`);
        }
        const releasedAudit = await auditGatewayServiceConfig({
          env,
          command: releasedCommand,
          platform: "win32",
        });
        expect(releasedAudit.definitionDrift).toContainEqual(
          expect.objectContaining({ kind: "outdated", key: "Settings.Priority", expected: "4" }),
        );
        await installDoctorGatewayService({
          service,
          command: releasedCommand,
          runtime: defaultRuntime,
          repair: { kind: "config" },
          args: {
            env,
            stdout,
            ...installedCommand,
            description: `OpenClaw CI Scheduled Task integration ${id}`,
          },
        });
        const repairedXml = (await readTaskXml(taskName)) ?? "";
        expect(repairedXml).toContain("<Priority>4</Priority>");
        for (const block of [
          /<Triggers>[\s\S]*<\/Triggers>/u,
          /<Principals>[\s\S]*<\/Principals>/u,
          /<Actions[\s\S]*<\/Actions>/u,
        ]) {
          expect(repairedXml.match(block)?.[0]).toBe(taskXml.match(block)?.[0]);
        }
        expect(await service.readCommand(env)).toEqual(command);
        const repairedRun = await proof.waitForExactProbeRun(eventsPath, 6);
        const repairedProcesses = await waitForGatewayTaskSupervisorProcesses({ probe });
        lifecyclePids.push(repairedRun.pid);
        expectRunningProbe(repairedRun, repairedProcesses);
        expect(readTaskPrincipal(taskName)).toMatchObject({
          logonType: installedPrincipal?.logonType,
          runLevel: installedPrincipal?.runLevel,
          taskState: TASK_STATE_RUNNING,
        });
        const priorityPids = [
          repairedProcesses.supervisorPid,
          repairedRun.pid,
          repairedProcesses.childPid,
        ];
        const priorities = readProcessPriorities(priorityPids);
        console.log(`Scheduled Task priority proof: ${JSON.stringify(priorities)}`);
        expect(priorities).toEqual(
          priorityPids.map((pid) => ({ pid, cpu: "Normal", io: 2, memory: 5 })),
        );
        const repairedEnd = await execSchtasks(["/End", "/TN", taskName]);
        expect(repairedEnd.code, repairedEnd.stderr || repairedEnd.stdout).toBe(0);
        await Promise.all(priorityPids.map((pid) => waitForProcessExit(pid)));
        await clearActivePid(activePidPath, repairedRun.pid);
        await waitForLoopbackPortRelease(gatewayPort);
        await waitForRuntimeStatus(readRuntime, "stopped");

        await service.uninstall({ env, stdout });
        expect((await execSchtasks(["/Query", "/TN", taskName])).code).not.toBe(0);
        await expect(fs.access(scriptPath)).rejects.toThrow();
        await expect(fs.access(launcherPath)).rejects.toThrow();
        expect(await canBindLoopbackPort(gatewayPort)).toBe(true);
        expect(await readTaskDefinitionSnapshot("OpenClaw Gateway")).toEqual(defaultTaskBefore);

        // Startup-folder recovery launches the same persisted Gateway command outside
        // Task Scheduler. Prove control resolves the inner child, then extinguishes its tree.
        const startupFallbackControlProof = await proveStartupFallbackGatewayControl({
          activePidPath,
          clearActivePid,
          command: installedCommand,
          env,
          eventsPath,
          expectedRunCount: 7,
          gatewayPort,
          probe,
          waitForExactProbeRun: proof.waitForExactProbeRun,
          waitForLoopbackPortRelease,
        });
        lifecyclePids.push(startupFallbackControlProof.gatewayPid);
        const proofPath = process.env.CI_WINDOWS_SCHTASKS_PROOF_PATH?.trim();
        if (proofPath) {
          const proofHead = process.env.CI_WINDOWS_SCHTASKS_HEAD?.trim();
          if (!proofHead || !/^[0-9a-f]{40}$/u.test(proofHead)) {
            throw new Error(
              "CI_WINDOWS_SCHTASKS_HEAD must identify the exact 40-character checkout SHA",
            );
          }
          return {
            path: proofPath,
            content: `${JSON.stringify(
              {
                result: "pass",
                head: proofHead,
                profile,
                taskName,
                lifecycle: [
                  "install",
                  "failed-run",
                  "recovery-start",
                  "schtasks-end",
                  "external-stop-recovery-start",
                  "powershell-stop-scheduled-task",
                  "doctor-admission-ownerless-stop",
                  "start",
                  "restart",
                  "hosted-restart",
                  "hosted-stop",
                  "doctor-priority-repair",
                  "uninstall",
                  "startup-fallback-control",
                ],
                failedRun: {
                  taskState: installedPrincipal?.taskState,
                  lastTaskResult: installedPrincipal?.lastTaskResult,
                  ...failedProcesses,
                },
                pids: lifecyclePids,
                externalStops,
                doctorAdmissionSettlement: {
                  ownerState: ownerlessState,
                  taskState: TASK_STATE_READY,
                  stopMutations: ownerlessStopMutations,
                  gatewayPid: startedPid,
                },
                gatewayPort,
                portReleaseRebind: true,
                startupFallback: false,
                startupFallbackProof: {
                  ...startupFallbackProof,
                  supervisedControl: startupFallbackControlProof,
                },
                hostedStop: hostedStopProof,
                hostedRestart: hostedRestartProof,
                defaultTaskUnchanged: true,
                taskXml: {
                  s4u: true,
                  bootAndLogonTriggers: true,
                  directCmdLauncher: true,
                  leastPrivilege: true,
                  logonType: installedPrincipal?.logonType,
                  runLevel: installedPrincipal?.runLevel,
                },
              },
              null,
              2,
            )}\n`,
          };
        }
        return undefined;
      });
    } catch (error) {
      testFailed = true;
      testError = error;
    }

    try {
      await lifetime.verifyCleanup(() =>
        cleanupNativeTask({
          externalStop,
          activePidPath,
          eventsPath,
          preserveEvidence: testFailed,
          probePath: probe.probePath,
          rootDir,
          scriptPath,
          serviceOutput,
          stateDir,
          taskName,
        }),
      );
    } catch (cleanupError) {
      throw new AggregateError(
        testFailed ? [testError, cleanupError] : [cleanupError],
        "Native Scheduled Task cleanup failed",
        { cause: cleanupError },
      );
    }
    if (testFailed) {
      throw testError;
    }
    // A passing lifecycle alone is not a completed proof: cleanup must also succeed.
    if (pendingProof) {
      await fs.mkdir(path.dirname(pendingProof.path), { recursive: true });
      await fs.writeFile(pendingProof.path, pendingProof.content, "utf8");
    }
  }

  it(
    "isolates and completes the native Scheduled Task lifecycle",
    ({ signal }) => {
      if (!nativeEntrypoints) {
        throw new Error(
          "Native Scheduled Task integration requires compiled subprocess entrypoints",
        );
      }
      const moduleUrls = {
        taskSupervisor: resolveRuntimeWorkerUrl(nativeEntrypoints.taskSupervisor),
        hostedStop: resolveRuntimeWorkerUrl(nativeEntrypoints.hostedStop),
        startupFallback: resolveRuntimeWorkerUrl(nativeEntrypoints.startupFallback),
      };
      if (Object.values(moduleUrls).some((url) => !url.pathname.endsWith(".js"))) {
        throw new Error("Run native Scheduled Task integration through scripts/run-vitest.mjs");
      }
      const generationOwner = findVitestResourceOwner(
        fileURLToPath(new URL(".", moduleUrls.taskSupervisor)),
      );
      if (!generationOwner) {
        throw new Error("Native Scheduled Task compiled generation has no resource owner");
      }
      const lifetime = createFixtureLifetime(generationOwner.root);
      nativeLifetime = lifetime;
      return lifetime.run(async () =>
        installedInput
          ? (
              await import("./schtasks.installed.integration.test-support.js")
            ).runInstalledLifecycle(
              installedInput,
              lifetime,
              {
                cleanupNativeTask,
                reserveLoopbackPort,
                readTaskDefinitionSnapshot,
                waitForLoopbackPortRelease,
                canBindLoopbackPort,
              },
              signal,
            )
          : runNativeLifecycle(moduleUrls, lifetime),
      );
    },
    installedFixture?.resolveInstalledCellBodyTimeoutMs(installedCell) ?? 240_000,
  );
});
