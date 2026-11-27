import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import type * as PluginLifecycleClient from "../cli/plugins-lifecycle-client.js";
import { resolvePluginBatchReload } from "../cli/plugins-lifecycle-client.js";
import type * as InspectionOwner from "../cli/update-cli/update-command-post-activation-inspections.js";
import { runPostActivationInspections } from "../cli/update-cli/update-command-post-activation-inspections.js";
import type * as DoctorContributions from "../flows/doctor-health-contributions.js";
import { createGatewayReadyAnnouncer } from "../gateway/server-startup-readiness.js";
import { createPreparedReadinessFixture } from "../gateway/server/readiness.test-support.js";
import {
  announceGatewayInstallationReady,
  registerGatewayInstallationReplacementHandler,
} from "../gateway/stale-install.js";
import * as UpdateNotices from "../gateway/update-run-notice.runtime.js";
import * as watcherModule from "../gateway/update-run-watcher.js";
import { createGatewayUpdateLifecycle } from "../infra/update-check-lifecycle.js";
import type * as UpdateInstallStatus from "../infra/update-install-status.js";
import { UPDATE_RUN_TEXT_LIMIT } from "../infra/update-run-limits.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import { getUpdateRunAsync, getUpdateRunStatusAsync } from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { createUpdateRunAsync, recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import * as updateWrites from "../infra/update-run-write.async.js";
import type * as ProcessExec from "../process/exec.js";
import type { SpawnResult } from "../process/exec.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { AsyncWorkScope, getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { VERSION } from "../version.js";
import { announceReady } from "./gateway-trial.js";
import * as trialModule from "./gateway-trial.js";
import * as trialStore from "./store.js";
import {
  type UpdateLock,
  createTrialPending,
  readTrial,
  readUpdateLock,
  resolvePrefix,
  writeTrial,
  type Trial,
} from "./store.js";

const postReadyWarning = vi.hoisted(() => vi.fn());
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...original,
    createSubsystemLogger: (name: string) => {
      const logger = original.createSubsystemLogger(name);
      return name === "gateway/update-run" ? { ...logger, warn: postReadyWarning } : logger;
    },
  };
});

const notices = vi.hoisted(() => [] as Array<{ runId: string; kind: string; status: string }>);
const backgroundWork = vi.hoisted(() => {
  const jobs: Promise<void>[] = [];
  return jobs;
});
vi.mock("../gateway/update-run-notice.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof UpdateNotices>()),
  createUpdateRunNotifier:
    async () => async (run: { runId: string; status: string }, kind: string) => {
      notices.push({ runId: run.runId, kind, status: run.status });
      return { delivered: true, owned: true };
    },
}));

vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ProcessExec>()),
  runCommandWithTimeout: vi.fn(async () => ({
    stdout: JSON.stringify({
      status: "ok",
      changed: false,
      sync: { changed: false, switchedToBundled: [], switchedToNpm: [], warnings: [], errors: [] },
      npm: { changed: false, outcomes: [] },
      integrityDrifts: [],
    }),
    stderr: "",
    code: 0,
    signal: null,
    killed: false,
    termination: "exit" as const,
  })),
}));
vi.mock("../cli/plugins-lifecycle-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginLifecycleClient>()),
  resolvePluginBatchReload: vi.fn(async () => undefined),
}));
vi.mock("../infra/update-install-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof UpdateInstallStatus>()),
  resolveStartupInstallStatus: vi.fn(async () => ({ status: { installKind: "package" } })),
}));
vi.mock(
  "../cli/update-cli/update-command-post-activation-inspections.js",
  async (importOriginal) => ({
    ...(await importOriginal<typeof InspectionOwner>()),
    runPostActivationInspections: vi.fn<typeof InspectionOwner.runPostActivationInspections>(
      async ({ result }) => result,
    ),
  }),
);
vi.mock("../flows/doctor-health-contributions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof DoctorContributions>()),
  resolvePostActivationInspectionCheckIds: async () => ["core/doctor/secrets"],
}));
vi.mock("../gateway/update-run-watcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof watcherModule>()),
  wakeUpdateRunWatcher: (_runId?: string, advisoryWork?: () => Promise<void>) => {
    if (advisoryWork) {
      backgroundWork.push(trackAsyncWork(advisoryWork));
    }
    return true;
  },
}));

const directories: string[] = [];
beforeEach(() => {
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
});
afterEach(async () => {
  await Promise.all(backgroundWork.splice(0));
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
  notices.length = 0;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const dir of directories.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function useState(prefix: string) {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  directories.push(state);
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  return state;
}

// These records model another process's custody, not a native handle held by this test.
async function seedPreparationLock(input: Omit<UpdateLock, "startedAt"> & { startedAt?: number }) {
  const file = path.join(resolvePrefix(), "releases", ".update.lock");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ startedAt: Date.now(), ...input }));
}

async function seedDeadPreparationLock(runId: string) {
  const owner = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  await once(owner, "exit");
  expect(owner.pid).toBeTypeOf("number");
  await seedPreparationLock({ runId, pid: owner.pid!, deadlineMs: 60_000 });
}

async function bootReady(waitForMaintenance = true): Promise<void> {
  const dispose = registerGatewayInstallationReplacementHandler(() => {});
  const ready = vi.spyOn(trialModule, "announceReady");
  try {
    await announceGatewayInstallationReady(createPreparedReadinessFixture());
    await vi.dynamicImportSettled();
    await ready.mock.results.at(-1)?.value;
    await vi.dynamicImportSettled();
    if (waitForMaintenance) {
      await Promise.all(backgroundWork);
    }
    await announceGatewayInstallationReady(createPreparedReadinessFixture());
  } finally {
    dispose();
    ready.mockRestore();
  }
}

it.each([undefined, "offline", "pending", "trial", "restoring"] as const)(
  "maintains plugins once after a no-history ready boot, deferring active trials (%s)",
  async (phase) => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-boot-plugins-"));
    directories.push(state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
    const targets = [{ pluginId: "outdated", installHash: "1".repeat(64) }];
    const reload = vi.fn(async () => ({
      operationId: "boot-plugin-reload",
      generation: 2,
      pluginIds: ["outdated"],
      warnings: ["Plugin replacement waited for retained work to finish."],
    }));
    if (!phase) {
      vi.mocked(resolvePluginBatchReload).mockResolvedValueOnce(reload);
    }
    if (phase === "offline") {
      vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
        stdout: "",
        stderr: "getaddrinfo ENOTFOUND registry.npmjs.org",
        code: 1,
        signal: null,
        killed: false,
        termination: "exit",
      });
    } else if (phase) {
      await writeTrial({
        v: 2,
        runId: "pending-update",
        phase,
        target: "releases/new/openclaw",
        previous: "releases/old/openclaw",
        version: VERSION,
        attempts: 0,
        createdAt: Date.now(),
      });
    } else {
      vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
        stdout: JSON.stringify({
          status: "ok",
          changed: true,
          sync: {
            changed: false,
            switchedToBundled: [],
            switchedToNpm: [],
            warnings: [],
            errors: [],
          },
          npm: {
            changed: true,
            outcomes: [{ pluginId: "outdated", status: "updated", message: "1.0.0 -> 2.0.0" }],
          },
          integrityDrifts: [],
          reloadTargets: targets,
        }),
        stderr: "",
        code: 0,
        signal: null,
        killed: false,
        termination: "exit",
      });
    }
    await bootReady();
    if (phase && phase !== "offline") {
      expect(runCommandWithTimeout).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } else {
      expect(runCommandWithTimeout).toHaveBeenCalledOnce();
      const argv = vi.mocked(runCommandWithTimeout).mock.calls[0]![0];
      expect(argv).toEqual(expect.arrayContaining(["update", "plugins", "--json"]));
      expect(argv).not.toContain("--accept-capabilities");
      expect(await readTrial()).toBeNull();
      expect(await getUpdateRunStatusAsync()).toEqual({});
      if (!phase) {
        expect(reload).toHaveBeenCalledExactlyOnceWith(targets);
        expect(postReadyWarning).toHaveBeenCalledExactlyOnceWith(
          "Plugin replacement waited for retained work to finish.",
        );
      }
    }
    expect(runPostActivationInspections).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  },
);

it.each([false, true])(
  "runs trial maintenance once even after a failed result notice (noticeFails=%s)",
  async (noticeFails) => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-boot-trial-"));
    directories.push(state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "control-ui" });
    await recordUpdateRunStepAsync(run.runId, { step: "notice:ack", status: "completed" });
    if (noticeFails) {
      vi.spyOn(UpdateNotices, "createUpdateRunNotifier").mockRejectedValueOnce(
        new Error("notice preparation failed"),
      );
    }
    await writeTrial({
      v: 2,
      runId: run.runId,
      phase: "committed",
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
      attempts: 1,
      createdAt: Date.now(),
      acceptCapabilities: true,
      outcome: { status: "succeeded", at: Date.now() },
    });
    await bootReady();
    expect(runCommandWithTimeout).toHaveBeenCalledOnce();
    expect(vi.mocked(runCommandWithTimeout).mock.calls[0]![0]).toContain("--accept-capabilities");
    expect(runPostActivationInspections).toHaveBeenCalledOnce();
    const finished = await getUpdateRunAsync(run.runId);
    expect(finished?.status).toBe("succeeded");
    expect(notices).toEqual(
      noticeFails ? [] : [{ runId: run.runId, kind: "finished", status: "succeeded" }],
    );

    // A later ordinary boot must neither reuse that consent nor rewrite the settled result.
    await bootReady();
    expect(runCommandWithTimeout).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runCommandWithTimeout).mock.calls[1]![0]).not.toContain(
      "--accept-capabilities",
    );
    expect(await getUpdateRunAsync(run.runId)).toEqual(finished);
    expect(notices).toHaveLength(noticeFails ? 0 : 1);
  },
);

it("lets a launcher child exit naturally while its IPC peer remains connected", async ({
  signal,
}) => {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `import ${JSON.stringify(new URL("./gateway-trial.ts", import.meta.url).href)};
       process.send("loaded");`,
    ],
    {
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCLAW_")),
        ),
        NODE_OPTIONS: "",
        OPENCLAW_LAUNCHER_IPC: "1",
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  // The test deadline bounds the real IPC assertion without racing the module import.
  const exited = once(child, "exit");
  try {
    const [message] = await withinTest(once(child, "message"), signal);
    expect(message).toBe("loaded");
    expect(await withinTest(exited, signal), stderr).toEqual([0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill("SIGKILL");
      await stopped;
    }
  }
}, 15_000);

it.each(["succeeded", "rolled-back"] as const)(
  "settles a %s trial at ready without letting its expired preparation lock win",
  async (status) => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-trial-"));
    directories.push(state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
    const options = { env: process.env };
    openOpenClawStateDatabase(options);
    const releaseAdmission: NonNullable<UpdateRunRecord["origin"]["releaseAdmission"]> = {
      owner: "candidate",
      candidateVersion: VERSION,
      verdict: "admit",
      warnings: [{ code: "configured-plugin-path-unavailable", message: "Plugin path is absent" }],
    };
    const run = await createUpdateRunAsync(
      { trigger: "cli", origin: { releaseAdmission } },
      options,
    );
    const trial: Trial = {
      v: 2,
      runId: run.runId,
      phase: status === "succeeded" ? "committed" : "rolled-back",
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
      attempts: 1,
      createdAt: Date.now(),
      outcome: {
        status,
        reason: status === "rolled-back" ? "new build failed to start" : undefined,
        stderrTail:
          status === "rolled-back"
            ? "failed with token sk-abcdefghijklmnopqrstuvwxyz123456"
            : undefined,
        at: Date.now(),
      },
    };
    await writeTrial(trial);
    await seedDeadPreparationLock(run.runId);
    const work = new AsyncWorkScope();
    await work.run(() => announceReady(null));
    await Promise.all(backgroundWork);
    await work.drain();
    const finished = await getUpdateRunAsync(run.runId, options);
    expect(finished).toMatchObject({
      status: status === "succeeded" ? "succeeded" : "failed",
      phase: "finished",
      origin: { releaseAdmission },
    });
    if (status === "succeeded") {
      expect(finished).toMatchObject({
        after: { version: VERSION },
        verification: {
          runningVersion: VERSION,
          booted: true,
          serviceRunning: true,
          coreReady: true,
          versionMatch: true,
        },
      });
    } else {
      expect(finished?.reason).toBe(`new build failed to start; v${VERSION} is still running`);
      expect(finished?.verification).toMatchObject({
        runningVersion: VERSION,
        booted: true,
        serviceRunning: true,
        coreReady: true,
        rollbackOutcome: { status: "succeeded", reason: "new build failed to start" },
      });
      expect(finished?.steps.some((step) => step.step === "outcome")).toBe(false);
      const startup = finished?.steps.find((step) => step.step === "diagnostic:startup");
      expect(startup).toMatchObject({ status: "completed" });
      expect(startup?.detail).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
      expect(startup?.detail).toContain("failed with token");
      expect(startup?.stderrTail).toContain("failed with token");
      expect(runCommandWithTimeout).not.toHaveBeenCalled();
      expect(resolvePluginBatchReload).not.toHaveBeenCalled();
    }
    expect(await readTrial(resolvePrefix())).toMatchObject({ reported: true });
    await announceReady(null);
    expect((await getUpdateRunAsync(run.runId, options))?.finishedAtMs).toBe(
      finished?.finishedAtMs,
    );
  },
);

it.each(["acknowledgement", "disconnect"] as const)(
  "sends core readiness before startup finish, then settles after delayed launcher %s",
  async (event) => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-trial-ipc-"));
    directories.push(state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "1");
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    const trial = await createTrialPending({
      runId: run.runId,
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
    });
    await writeTrial({ ...trial, phase: "trial" });
    const connected = Object.getOwnPropertyDescriptor(process, "connected");
    const send = Object.getOwnPropertyDescriptor(process, "send");
    const sent = Promise.withResolvers<void>();
    const dispose = registerGatewayInstallationReplacementHandler(() => {});
    const fallbackReads: Array<Promise<Trial | null>> = [];
    const readCurrentTrial = trialStore.readTrial;
    vi.spyOn(trialStore, "readTrial").mockImplementation((...args) => {
      const read = readCurrentTrial(...args);
      fallbackReads.push(read);
      return read;
    });
    Object.defineProperty(process, "connected", { configurable: true, value: true });
    Object.defineProperty(process, "send", {
      configurable: true,
      value: vi.fn((message: { type: string }) => {
        if (message.type === "openclaw.ready") {
          sent.resolve();
        }
        return true;
      }),
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const ready = createGatewayReadyAnnouncer({
        getReadiness: createPreparedReadinessFixture(),
        log: { info: vi.fn() },
        startupTrace: { mark: vi.fn(), detail: vi.fn(), measure: async (_name, fn) => fn() },
        isChatSendAvailable: () => true,
        areSidecarsReady: () => true,
      })();
      await awaitGateBeforeSettlement(
        sent.promise,
        ready,
        "The launcher did not receive readiness before startup finish",
      );
      await vi.advanceTimersByTimeAsync(3_000);
      vi.useRealTimers();
      await Promise.all(fallbackReads);
      const committed: Trial = {
        ...trial,
        phase: "committed",
        outcome: { status: "succeeded", at: Date.now() },
      };
      await writeTrial(committed);
      if (event === "acknowledgement") {
        process.emit("message", { type: "openclaw.trial", trial: committed });
      } else {
        process.emit("disconnect");
      }
      await ready;
      await Promise.all(backgroundWork);
      expect(await getUpdateRunAsync(run.runId)).toMatchObject({
        phase: "finished",
        status: "succeeded",
      });
      expect(await readTrial()).toMatchObject({ reported: true });
    } finally {
      dispose();
      vi.useRealTimers();
      for (const [key, descriptor] of [
        ["connected", connected],
        ["send", send],
      ] as const) {
        if (descriptor) {
          Object.defineProperty(process, key, descriptor);
        } else {
          Reflect.deleteProperty(process, key);
        }
      }
    }
  },
);

it.each(["pending", "trial", "restoring"] as const)(
  "leaves a %s trial running when its preparation lock expires",
  async (phase) => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-trial-"));
    directories.push(state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    await writeTrial({
      v: 2,
      runId: run.runId,
      phase,
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
      attempts: 1,
      createdAt: Date.now(),
    });
    await seedDeadPreparationLock(run.runId);
    await announceReady(null);
    expect(await getUpdateRunAsync(run.runId)).toMatchObject({ status: "running" });
    expect(await readTrial()).toMatchObject({ runId: run.runId, phase });
  },
);

it.each([true, false])(
  "sends the outcome to a requester that received the start notice (acknowledged=%s)",
  async (acknowledged) => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-trial-"));
    directories.push(state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    const options = { env: process.env };
    openOpenClawStateDatabase(options);
    const run = await createUpdateRunAsync(
      { trigger: "chat", origin: { sessionKey: "agent:main:telegram:dm:1" } },
      options,
    );
    if (acknowledged) {
      await recordUpdateRunStepAsync(
        run.runId,
        { step: "notice:ack", status: "completed", endedAtMs: Date.now() },
        options,
      );
    }
    await writeTrial({
      v: 2,
      runId: run.runId,
      phase: "rolled-back",
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
      attempts: 2,
      createdAt: Date.now(),
      outcome: { status: "rolled-back", reason: "new build failed to start", at: Date.now() },
    });
    await bootReady();
    expect(notices).toEqual(
      acknowledged ? [{ runId: run.runId, kind: "finished", status: "failed" }] : [],
    );
  },
);

it.each(["dead", "reused-pid", "same-pid", "own-live", "live"] as const)(
  "settles interrupted preparation at Gateway start without taking a live lock (%s)",
  async (ownerState) => {
    await useState("openclaw-trial-");
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
    const options = { env: process.env };
    openOpenClawStateDatabase(options);
    const run = await createUpdateRunAsync(
      { trigger: ownerState === "live" ? "cli" : "control-ui" },
      options,
    );
    await recordUpdateRunStepAsync(
      run.runId,
      { step: "prepare:install", status: "in_progress", startedAtMs: Date.now() },
      options,
    );
    const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    await once(owner, "spawn");
    try {
      if (ownerState === "dead") {
        const exited = once(owner, "exit");
        owner.kill("SIGKILL");
        await exited;
      }
      await seedPreparationLock({
        runId: run.runId,
        pid: ["reused-pid", "same-pid", "own-live"].includes(ownerState) ? process.pid : owner.pid!,
        deadlineMs: ownerState === "same-pid" ? Number.MAX_SAFE_INTEGER : 60_000,
        starttime:
          ownerState === "reused-pid" ? getFileLockProcessStartTime(process.pid)! + 1 : undefined,
        startedAt:
          ownerState === "same-pid" ? Date.now() - process.uptime() * 1000 - 1000 : Date.now(),
      });

      await announceReady(null);

      if (ownerState !== "dead" && ownerState !== "reused-pid") {
        // This Gateway's own update in progress (or a live CLI) keeps running and keeps its lock.
        expect(await getUpdateRunAsync(run.runId, options)).toMatchObject({ status: "running" });
        expect(await readUpdateLock()).toMatchObject({
          runId: run.runId,
          pid: ownerState === "live" ? owner.pid : process.pid,
        });
      } else {
        expect(await getUpdateRunAsync(run.runId, options)).toMatchObject({
          status: "failed",
          phase: "finished",
          reason: "interrupted",
        });
        expect(await readUpdateLock()).toBeNull();
      }
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) {
        const exited = once(owner, "exit");
        owner.kill("SIGKILL");
        await exited;
      }
    }
  },
);

it("preserves a new preparer while settling a previously observed dead run", async () => {
  await useState("openclaw-trial-");
  openOpenClawStateDatabase({ env: process.env });
  const stale = await createUpdateRunAsync({ trigger: "cli" });
  const successor = await createUpdateRunAsync({ trigger: "cli" });
  await seedDeadPreparationLock(stale.runId);
  const finish = updateWrites.finishUpdateRunAsync;
  vi.spyOn(updateWrites, "finishUpdateRunAsync").mockImplementation(async (runId, ...args) => {
    const result = await finish(runId, ...args);
    if (runId === stale.runId) {
      // Another process publishes custody while the Gateway joins the old row's settlement.
      await seedPreparationLock({ runId: successor.runId, pid: process.pid, deadlineMs: 60_000 });
    }
    return result;
  });
  await announceReady(null);
  expect(await getUpdateRunAsync(stale.runId)).toMatchObject({
    status: "failed",
    reason: "interrupted",
  });
  expect(await getUpdateRunAsync(successor.runId)).toMatchObject({ status: "running" });
  expect(await readUpdateLock()).toMatchObject({
    runId: successor.runId,
    pid: process.pid,
    dead: false,
  });
});

it.each(["warning", "error"] as const)(
  "keeps a committed update successful while background inspections report %s",
  async (finding) => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-trial-advice-"));
    directories.push(state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    const options = { env: process.env };
    openOpenClawStateDatabase(options);
    const run = await createUpdateRunAsync({ trigger: "control-ui" }, options);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    vi.mocked(runPostActivationInspections).mockImplementationOnce(async ({ result }) => {
      entered.resolve();
      await gate.promise;
      if (finding === "error") {
        throw new Error("inspection process could not start");
      }
      return {
        ...result,
        steps: [
          {
            name: "post-activation doctor inspections",
            command: "doctor --lint",
            cwd: state,
            durationMs: 1,
            exitCode: 1,
            advisory: { kind: "recoverable-maintenance", message: "Review plaintext secrets." },
            warnings: ["Plaintext secret found."],
            doctorLintFindings: [
              {
                checkId: "core/doctor/secrets",
                severity: "warning",
                message: "Plaintext secret found.",
              },
            ],
          },
        ],
      };
    });
    const trial: Trial = {
      v: 2,
      runId: run.runId,
      phase: "committed",
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
      attempts: 1,
      createdAt: Date.now(),
      outcome: { status: "succeeded", at: Date.now() },
    };
    await writeTrial(trial);
    const work = new AsyncWorkScope();
    try {
      await work.run(() => bootReady(false));
      await entered.promise;
      const committed = await getUpdateRunAsync(run.runId, options);
      expect(committed?.status).toBe("succeeded");
      expect(committed?.steps).not.toContainEqual(
        expect.objectContaining({ step: "post-activation doctor inspections" }),
      );
      expect(await readTrial()).toMatchObject({ reported: true });
    } finally {
      gate.resolve();
      await Promise.all(backgroundWork);
      await work.drain();
    }
    const inspected = await getUpdateRunAsync(run.runId, options);
    expect(inspected?.status).toBe("succeeded");
    expect(inspected?.steps).toContainEqual(
      expect.objectContaining({
        step: "post-activation doctor inspections",
        status: "completed",
      }),
    );
    if (finding === "warning") {
      expect(inspected?.steps).toContainEqual(
        expect.objectContaining({
          step: expect.stringContaining("warning:"),
          detail: "Plaintext secret found.",
        }),
      );
      const receipt = inspected?.steps.find(
        ({ step }) => step === "finalize:doctor-lint:post-activation doctor inspections",
      );
      expect(receipt?.status).toBe("completed");
      expect(JSON.parse(receipt!.detail!)).toMatchObject({
        exitCode: 1,
        counts: { error: 0, warning: 1, info: 0 },
      });
    }
    if (finding === "error") {
      expect(inspected?.steps).toContainEqual(
        expect.objectContaining({
          step: "warning:post-activation doctor inspections",
          detail: expect.stringContaining("openclaw doctor --lint --all"),
        }),
      );
    }
  },
);

it.each([
  [undefined, 0],
  [true, 0],
  [false, 0],
  [undefined, 2000],
  [false, 2000],
] as const)(
  "settles at ready and retains plugin retry guidance (consent=%s, diagnostic chars=%i)",
  async (acceptCapabilities, diagnosticChars) => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-trial-plugins-"));
    directories.push(state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    const diagnosticSuffix = diagnosticChars ? `\n${"x".repeat(diagnosticChars)}` : "";
    const options = { env: process.env };
    openOpenClawStateDatabase(options);
    const run = await createUpdateRunAsync({ trigger: "control-ui" }, options);
    await recordUpdateRunStepAsync(run.runId, { step: "notice:ack", status: "completed" });
    const entered = Promise.withResolvers<void>();
    const command = Promise.withResolvers<SpawnResult>();
    const targets = [
      { pluginId: "updated", installHash: "1".repeat(64) },
      { pluginId: "restored", installHash: "2".repeat(64) },
    ];
    const reload = vi.fn(async () => ({
      operationId: "plugin-maintenance-reload",
      generation: 2,
      pluginIds: ["updated", "restored"],
      restartRequired: false,
      warnings: ["Plugin replacement waited for retained work to finish."],
    }));
    vi.mocked(resolvePluginBatchReload).mockResolvedValueOnce(reload);
    if (acceptCapabilities === false) {
      reload.mockRejectedValueOnce(
        new Error(`Plugin updated changed after the installation batch.${diagnosticSuffix}`),
      );
    }
    vi.mocked(runCommandWithTimeout).mockImplementationOnce(async () => {
      entered.resolve();
      return await command.promise;
    });
    const trial: Trial = {
      v: 2,
      runId: run.runId,
      phase: "committed",
      reported: acceptCapabilities === undefined,
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
      attempts: 1,
      createdAt: Date.now(),
      ...(acceptCapabilities === undefined ? {} : { acceptCapabilities }),
      outcome: { status: "succeeded", at: Date.now() },
    };
    const failed = acceptCapabilities === undefined;
    const result = {
      status: failed ? "warning" : "ok",
      changed: true,
      sync: {
        changed: true,
        switchedToBundled: ["bundled"],
        switchedToNpm: ["restored"],
        warnings: [],
        errors: [],
      },
      npm: {
        changed: true,
        outcomes: [
          { pluginId: "updated", status: "error", message: "Repaired by convergence." },
          { pluginId: "updated", status: "updated", message: "Updated." },
          { pluginId: "unchanged", status: "skipped", message: "Already current." },
          ...(failed
            ? [
                {
                  pluginId: "broken",
                  status: "error",
                  message: `broken: package download failed${diagnosticSuffix}`,
                },
              ]
            : []),
        ],
      },
      integrityDrifts: [],
      warnings: failed
        ? [
            {
              pluginId: "broken",
              reason: "download-failed",
              message: "Warning diagnostic text.",
              guidance: ["Review the plugin download failure before retrying."],
            },
          ]
        : [],
      reloadTargets: targets,
    };
    await writeTrial(trial);
    const work = new AsyncWorkScope();
    try {
      await work.run(() => bootReady(false));
      await entered.promise;
      const committed = await getUpdateRunAsync(run.runId, options);
      expect(committed).toMatchObject({
        status: "succeeded",
        phase: "finished",
        finishedAtMs: expect.any(Number),
        verification: { coreReady: true, serviceRunning: true, versionMatch: true },
      });
      expect(committed?.steps).not.toContainEqual(
        expect.objectContaining({ step: "plugins", status: "in_progress" }),
      );
      expect(await readTrial()).toMatchObject({ phase: "committed" });
      expect((await readTrial())?.reported).toBe(true);
      expect(notices).toEqual([{ runId: run.runId, kind: "finished", status: "succeeded" }]);
      expect(runPostActivationInspections).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
      const [argv, commandOptions] = vi.mocked(runCommandWithTimeout).mock.calls[0]!;
      expect(argv).toEqual(expect.arrayContaining(["update", "plugins", "--json"]));
      expect(argv.includes("--accept-capabilities")).toBe(acceptCapabilities === true);
      expect(commandOptions).toMatchObject({ timeoutMs: 10 * 60_000, killProcessTree: true });
      await createTrialPending({
        runId: "next-run",
        target: "releases/next/openclaw",
        previous: trial.target,
        version: VERSION,
      });
    } finally {
      command.resolve({
        stdout: `Plugin maintenance finished.\n${JSON.stringify(result)}`,
        stderr: "",
        code: 0,
        signal: null,
        killed: false,
        termination: "exit",
      });
      await Promise.all(backgroundWork);
      await work.drain();
    }
    const maintained = await getUpdateRunAsync(run.runId, options);
    expect(maintained).toMatchObject({
      status: "succeeded",
      phase: "finished",
      finishedAtMs: expect.any(Number),
    });
    expect(maintained?.steps).toContainEqual(
      expect.objectContaining({
        step: "plugins",
        status: acceptCapabilities ? "completed" : "failed",
      }),
    );
    expect(reload).toHaveBeenCalledExactlyOnceWith(targets);
    expect(runPostActivationInspections).toHaveBeenCalledOnce();
    expect(notices).toEqual([{ runId: run.runId, kind: "finished", status: "succeeded" }]);
    expect(await readTrial()).toMatchObject({ runId: "next-run", phase: "pending" });
    const summary = renderUpdateRunSummary(maintained!);
    if (failed) {
      const pluginStep = maintained?.steps.find(({ step }) => step === "plugins");
      expect(pluginStep?.detail).toContain("broken: package download failed");
      expect(pluginStep?.detail).toContain("openclaw plugins update broken");
      expect(summary).toContain("Failed step: plugins.");
      expect(summary).toContain("openclaw plugins update broken");
    } else if (!acceptCapabilities) {
      const pluginStep = maintained?.steps.find(({ step }) => step === "plugins");
      expect(pluginStep?.detail).toContain("changed after the installation batch");
      expect(pluginStep?.detail).toContain("openclaw plugins reload updated restored");
      expect(summary).toContain("openclaw plugins reload updated restored");
    } else {
      expect(summary).not.toContain("Failed step:");
      expect(maintained?.steps.find(({ step }) => step === "plugins")?.detail).toContain(
        "Plugin replacement waited for retained work to finish.",
      );
      expect(maintained?.origin.nextAction).toBeUndefined();
      expect(summary).not.toContain("openclaw plugins reload");
    }
    expect(summary).not.toContain("Warning diagnostic text.");
    if (diagnosticChars > 0) {
      const detail = maintained?.steps.find(({ step }) => step === "plugins")?.detail;
      const retry =
        acceptCapabilities === false
          ? "Run `openclaw plugins reload updated restored` to retry activation."
          : "Run `openclaw plugins update broken` to retry.";
      expect(detail?.length).toBeLessThanOrEqual(UPDATE_RUN_TEXT_LIMIT);
      expect(detail?.endsWith(retry)).toBe(true);
      expect(summary).toContain(retry);
    }
  },
);

it("records core completion before aborting pending plugin work", async ({ signal }) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-trial-stop-"));
  directories.push(state);
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  const actualWatcher = await vi.importActual<typeof watcherModule>(
    "../gateway/update-run-watcher.js",
  );
  vi.spyOn(watcherModule, "wakeUpdateRunWatcher").mockImplementation(
    actualWatcher.wakeUpdateRunWatcher,
  );
  const entered = Promise.withResolvers<AbortSignal>();
  const interrupted = Promise.withResolvers<void>();
  vi.mocked(runCommandWithTimeout).mockImplementationOnce(async () => {
    const maintenanceSignal = getAsyncWorkSignal();
    if (!maintenanceSignal) {
      throw new Error("Plugin maintenance is missing its Gateway watcher scope");
    }
    const pendingCommand = Promise.withResolvers<SpawnResult>();
    maintenanceSignal.addEventListener(
      "abort",
      () => {
        interrupted.resolve();
        pendingCommand.reject(maintenanceSignal.reason);
      },
      { once: true },
    );
    entered.resolve(maintenanceSignal);
    return await pendingCommand.promise;
  });
  const lifecycle = createGatewayUpdateLifecycle(createTestGatewayScheduler());
  const watcher = actualWatcher.startUpdateRunWatcher({
    lifecycle,
    broadcast: vi.fn(),
    log: { warn: vi.fn() },
  });
  openOpenClawStateDatabase({ env: process.env });
  const run = await createUpdateRunAsync({ trigger: "control-ui" });
  try {
    await writeTrial({
      v: 2,
      runId: run.runId,
      phase: "committed",
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
      attempts: 1,
      createdAt: Date.now(),
      outcome: { status: "succeeded", at: Date.now() },
    });
    await bootReady(false);
    const maintenanceSignal = await withinTest(entered.promise, signal);
    expect(maintenanceSignal.aborted).toBe(false);
    const committed = await getUpdateRunAsync(run.runId);
    expect(committed).toMatchObject({
      status: "succeeded",
      phase: "finished",
      finishedAtMs: expect.any(Number),
    });
    await withinTest(watcher.stop(), signal);
    await withinTest(interrupted.promise, signal);
    expect(maintenanceSignal.aborted).toBe(true);
    expect(runPostActivationInspections).not.toHaveBeenCalled();
    const finished = await getUpdateRunAsync(run.runId);
    expect(finished?.status).toBe("succeeded");
    expect(finished?.finishedAtMs).toBe(committed?.finishedAtMs);
  } finally {
    await watcher.stop();
    await lifecycle.stop();
  }
});
