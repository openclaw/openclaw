import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  GatewayProtocolRequestError,
  retainGatewayResponsePayload,
} from "../../packages/gateway-client/src/protocol-request.js";
import { PLUGIN_CAPABILITY_CONSENT_REQUIRED } from "../../packages/gateway-protocol/src/capability-consent-error-details.js";
import {
  awaitGateBeforeSettlement,
  nextEventLoopTurn,
  withinTest,
} from "../../test/helpers/promise.js";
import type * as PluginLifecycleClient from "../cli/plugins-lifecycle-client.js";
import { resolvePluginBatchReload } from "../cli/plugins-lifecycle-client.js";
import { collectPluginReloadTargets } from "../cli/update-cli/update-command-plugin-records.js";
import { createPostCorePluginUpdateResult } from "../cli/update-cli/update-command-plugins-internals.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import {
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { GATEWAY_SERVICE_SELECTOR_ENV_KEYS } from "../daemon/constants.js";
import * as daemonService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import {
  createGatewayReadyAnnouncer,
  logGatewayReady,
} from "../gateway/server-startup-readiness.js";
import { createReadinessChecker } from "../gateway/server/readiness.js";
import { createPreparedReadinessFixture } from "../gateway/server/readiness.test-support.js";
import {
  checkGatewayInstallationReplacement,
  registerGatewayInstallationReplacementHandler,
} from "../gateway/stale-install.js";
import * as UpdateNotices from "../gateway/update-run-notice.runtime.js";
import * as watcherModule from "../gateway/update-run-watcher.js";
import * as windowsBoot from "../gateway/windows-boot-plugin-command.js";
import * as resourceProfile from "../infra/gateway-resource-profile.js";
import * as hostMemory from "../infra/host-memory.js";
import * as rootModule from "../infra/openclaw-root.js";
import { PACKAGE_RELEASE_MIN_AGE_MS } from "../infra/package-release-retention.js";
import { createGatewayUpdateLifecycle } from "../infra/update-check-lifecycle.js";
import type * as UpdateInstallStatus from "../infra/update-install-status.js";
import { recordUpdateRunOwedStep } from "../infra/update-run-ledger.js";
import { UPDATE_RUN_TEXT_LIMIT } from "../infra/update-run-limits.js";
import {
  createPluginMaintenanceRetry,
  renderUpdateRunSummary,
} from "../infra/update-run-notice.js";
import { owesAutomaticPluginRetry, selectUpdateOwedSteps } from "../infra/update-run-owed-step.js";
import {
  getUpdateRunAsync,
  getUpdateRunStatusAsync,
  listUpdateRunsAsync,
} from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { readUpdateRunStatusWithOwedSteps } from "../infra/update-run-status.js";
import { updateRunWarningMessages } from "../infra/update-run-step.js";
import { recordUpdateRestartFence, settleTrialHistory } from "../infra/update-run-trial.js";
import * as writes from "../infra/update-run-write.async.js";
import { hashStableJson } from "../plugins/installed-plugin-index-hash.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import type * as ProcessExec from "../process/exec.js";
import type { SpawnResult } from "../process/exec.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { tryBeginGatewayRootWorkAdmission } from "../process/gateway-work-admission.js";
import { AsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { VERSION } from "../version.js";
import { announceReady } from "./gateway-trial.js";
import * as trialStore from "./store.js";
import {
  allocateStaging,
  createTrialPending,
  publishStaging,
  readTrial,
  readUpdateLock,
  resolvePrefix,
  switchLink,
  writeTrial,
  type Trial,
  type UpdateLock,
} from "./store.js";

const notices = vi.hoisted(() => [] as Array<{ runId: string; kind: string; status: string }>);
const backgroundWork = vi.hoisted(() => [] as Promise<void>[]);
const maintenanceWarning = vi.hoisted(() => vi.fn<(message: string) => void>());
const installGatewayTerminalCli = vi.hoisted(() =>
  vi.fn<typeof import("../daemon/terminal-cli.js").installGatewayTerminalCli>(async () => {}),
);

// mock-isolation: Readiness fixtures must not publish host launchers or change host PATH.
vi.mock("../daemon/terminal-cli.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/terminal-cli.js")>()),
  installGatewayTerminalCli,
}));

// mock-isolation: Boot maintenance must not initialize the Git checkout preparation path.
vi.mock("./prepare-git.js", () => {
  throw new Error("Gateway readiness loaded Git release preparation");
});
// mock-isolation: Package preparation is independent and must stay out of boot maintenance too.
vi.mock("./prepare-package.js", () => {
  throw new Error("Gateway readiness loaded package release preparation");
});

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "gateway/update-run" ? { ...logger, warn: maintenanceWarning } : logger;
    },
  };
});
// mock-isolation: The real notifier imports runtime state asynchronously and races the isolated watcher test; this mock only records emissions.
vi.mock("../gateway/update-run-notice.runtime.js", () => ({
  notifyUpdateRunPhase: async (run: { runId: string; phase: string; status: string }) => {
    notices.push({ runId: run.runId, kind: run.phase, status: run.status });
  },
}));

vi.mock("../gateway/windows-boot-plugin-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof windowsBoot>()),
  runWindowsBootPluginCommand: vi.fn<typeof windowsBoot.runWindowsBootPluginCommand>((...args) =>
    runCommandWithTimeout(...args),
  ),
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
vi.mock("../gateway/update-run-watcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof watcherModule>();
  return {
    ...actual,
    wakeUpdateRunWatcher: (runId?: string, advisoryWork?: () => Promise<void>) => {
      if (advisoryWork) {
        // The real watcher always owns an update lifecycle before it admits maintenance.
        if (!mockWatcherLifecycle) {
          mockWatcherLifecycle = createGatewayUpdateLifecycle(createTestGatewayScheduler());
        }
        backgroundWork.push(trackAsyncWork(advisoryWork));
      } else {
        actual.wakeUpdateRunWatcher(runId);
      }
      return true;
    },
  };
});

const bootPlugins = process.platform === "win32" ? "plugins-on-boot" : "plugins";
const directories: string[] = [];
let mockWatcherLifecycle: ReturnType<typeof createGatewayUpdateLifecycle> | undefined;

async function useState(prefix: string) {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  directories.push(state);
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  return state;
}

function trialFor(runId: string, phase: Trial["phase"]): Trial {
  return {
    v: 2,
    runId,
    phase,
    target: "releases/new/openclaw",
    previous: "releases/old/openclaw",
    version: VERSION,
    attempts: 1,
    createdAt: Date.now(),
  };
}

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

beforeEach(() => {
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
  vi.spyOn(daemonService, "resolveGatewayService").mockReturnValue(createMockGatewayService());
});
afterEach(async () => {
  try {
    await Promise.all(backgroundWork.splice(0));
  } finally {
    const lifecycle = mockWatcherLifecycle;
    mockWatcherLifecycle = undefined;
    if (lifecycle) {
      await lifecycle.stop();
      await lifecycle.scheduler.stop();
    }
  }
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

async function bootReady(getReadiness = createPreparedReadinessFixture()): Promise<void> {
  const dispose = registerGatewayInstallationReplacementHandler(() => {});
  await logGatewayReady({
    getReadiness,
    log: { info: vi.fn() },
  }).finally(dispose);
}

it.skipIf(process.platform === "win32").each(["checkout", "release"] as const)(
  "attaches a stuck installer Git wrapper at committed readiness from a %s, outside the service PATH",
  async (previous) => {
    const state = await fs.realpath(await useState("openclaw-wrapper-readiness-"));
    const home = path.join(state, "home");
    const checkout = path.join(home, "checkout");
    const bin = path.join(home, ".local", "bin");
    const wrapper = path.join(bin, "openclaw");
    await fs.mkdir(bin, { recursive: true });
    const original = `#!/usr/bin/env bash\nset -euo pipefail\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(checkout, "dist", "entry.js"))} "$@"\n`;
    await fs.writeFile(wrapper, original, { mode: 0o755 });
    let previousRoot = checkout;
    if (previous === "release") {
      const git = (...args: string[]) =>
        spawnSync("git", ["-C", checkout, ...args], { encoding: "utf8" });
      await fs.mkdir(checkout);
      expect(git("init", "-q").status).toBe(0);
      expect(
        git(
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "fixture",
        ).status,
      ).toBe(0);
      previousRoot = path.join(state, "old-release");
      expect(git("worktree", "add", "-q", "--detach", previousRoot).status).toBe(0);
      const actual = await vi.importActual<typeof ProcessExec>("../process/exec.js");
      vi.mocked(runCommandWithTimeout).mockImplementationOnce(actual.runCommandWithTimeout);
    }
    const servicePath = [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", servicePath);
    const run = await writes.createUpdateRunAsync({ trigger: "cli" });
    const prefix = resolvePrefix();
    // Committed readiness writes the real launcher, which runs the selected release's entry.
    await fs.mkdir(path.join(prefix, "openclaw", "dist"), { recursive: true });
    await fs.writeFile(
      path.join(prefix, "openclaw", "dist", "entry.js"),
      'console.log("selected release", ...process.argv.slice(2));\n',
    );
    await writeTrial({
      ...trialFor(run.runId, "committed"),
      previous: path.relative(prefix, previousRoot),
      outcome: { status: "succeeded", at: Date.now() },
    });

    await announceReady(null);

    const contents = await fs.readFile(wrapper, "utf8");
    expect(contents).toContain(path.join(prefix, "openclaw-launcher.mjs"));
    const child = spawn("/bin/bash", [wrapper, "--version"], {
      env: { ...process.env, PATH: servicePath },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    expect((await once(child, "close"))[0]).toBe(0);
    expect(output).toBe("selected release --version\n");
    await announceReady(null);
    expect(await fs.readFile(wrapper, "utf8")).toBe(contents);
  },
);

it.each([undefined, "offline", "pending", "trial", "restoring"] as const)(
  "converges plugins on a ready boot without update history, deferring active trials (%s)",
  async (phase) => {
    await useState("openclaw-boot-plugins-");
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
    }
    await bootReady();
    await Promise.all(backgroundWork);
    if (phase && phase !== "offline") {
      expect(runCommandWithTimeout).not.toHaveBeenCalled();
    } else {
      expect(runCommandWithTimeout).toHaveBeenCalledOnce();
      expect(vi.mocked(runCommandWithTimeout).mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining(["update", bootPlugins, "--json"]),
      );
      expect(await readTrial()).toBeNull();
      expect(await getUpdateRunStatusAsync()).toEqual({});
    }
    expect(notices).toEqual([]);
    if (phase === "offline") {
      expect(maintenanceWarning).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("getaddrinfo ENOTFOUND registry.npmjs.org"),
      );
    } else {
      expect(maintenanceWarning).not.toHaveBeenCalled();
    }
  },
);

it.each(["timestamps", "gitCommit", "npmSelector", "clawhubSelector"] as const)(
  "reloads a boot-maintained plugin only when its artifact changes (%s)",
  async (change) => {
    const state = await useState("openclaw-boot-plugin-identity-");
    const source =
      change === "npmSelector"
        ? {
            source: "npm" as const,
            spec: "@example/plugin@1.0.0",
            resolvedSpec: "@example/plugin@1.0.0",
          }
        : change === "clawhubSelector"
          ? {
              source: "clawhub" as const,
              spec: "clawhub:@example/plugin@1.0.0",
              clawhubPackage: "@example/plugin",
            }
          : {
              source: "git" as const,
              spec: "git+https://example.com/example.git",
              gitCommit: "a".repeat(40),
            };
    const previous = {
      ...source,
      installPath: path.join(state, "plugins", "example"),
      version: "1.0.0",
      resolvedAt: "2026-11-27T00:00:00.000Z",
      installedAt: "2026-11-27T00:00:00.000Z",
      acceptedSurfaceAt: "2026-11-27T00:00:00.000Z",
    };
    const current = {
      ...previous,
      ...(change === "gitCommit" ? { gitCommit: "b".repeat(40) } : {}),
      ...(change === "npmSelector" ? { spec: "@example/plugin" } : {}),
      ...(change === "clawhubSelector" ? { spec: "clawhub:@example/plugin" } : {}),
      resolvedAt: "2026-11-29T00:00:00.000Z",
      installedAt: "2026-11-29T00:00:00.000Z",
      acceptedSurfaceAt: "2026-11-29T00:00:00.000Z",
    };
    const reload = vi.fn(async () => ({
      operationId: "plugin-maintenance-reload",
      generation: 2,
      pluginIds: ["example"],
      restartRequired: false,
    }));
    vi.mocked(resolvePluginBatchReload).mockResolvedValueOnce(reload);
    vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
      stdout: JSON.stringify(
        createPostCorePluginUpdateResult({
          status: "ok",
          changed: true,
          reloadTargets: collectPluginReloadTargets({ example: previous }, { example: current }),
        }),
      ),
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });

    await bootReady();
    await Promise.all(backgroundWork);

    expect(runCommandWithTimeout).toHaveBeenCalledOnce();
    expect(maintenanceWarning).not.toHaveBeenCalled();
    if (change === "gitCommit") {
      expect(reload).toHaveBeenCalledExactlyOnceWith([
        { pluginId: "example", installHash: hashStableJson(current) },
      ]);
    } else {
      expect(reload).not.toHaveBeenCalled();
    }
  },
);

it.each(["queued", "queued after a load warning", "uncertain", "partial"] as const)(
  "settles plugin activation without reinstalling (%s)",
  async (outcome) => {
    await useState("openclaw-boot-plugin-retry-");
    const prior = await writes.createUpdateRunAsync({ trigger: "cli" });
    await writes.finishUpdateRunAsync(prior.runId, { status: "succeeded" });
    await writes.recordUpdateRunStepAsync(prior.runId, { step: "plugins", status: "failed" });
    const run = await writes.createUpdateRunAsync({ trigger: "cli" });
    if (outcome === "queued after a load warning") {
      await writes.recordUpdateRunStepAsync(run.runId, {
        step: "plugins",
        status: "failed",
        failureFacts: [createPluginMaintenanceRetry("load", ["other-plugin"]).fact],
      });
    }
    await writes.finishUpdateRunAsync(run.runId, {
      status: "succeeded",
      after: { version: VERSION },
    });
    const queued = outcome.startsWith("queued");
    const targets = [{ pluginId: "example", installHash: "1".repeat(64) }];
    vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
      stdout: JSON.stringify(
        createPostCorePluginUpdateResult({ status: "ok", changed: true, reloadTargets: targets }),
      ),
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });
    const refusal = new GatewayProtocolRequestError({
      code: "UNAVAILABLE",
      message: "Admitted plugin work did not settle",
      details: { retryActivation: true, runtime: { phase: "drain", committed: false } },
    });
    if (outcome !== "uncertain") {
      retainGatewayResponsePayload(refusal, undefined);
    }
    const reload = vi.fn(async () => ({
      operationId: "reload",
      generation: 2,
      pluginIds: outcome === "partial" ? ["other"] : ["example"],
    }));
    if (outcome !== "partial") {
      reload.mockRejectedValueOnce(refusal);
    }
    vi.mocked(resolvePluginBatchReload).mockResolvedValueOnce(reload);

    if (queued) {
      const registry = createEmptyPluginRegistry();
      registry.plugins.push(
        ...["example", "other-plugin"].map((id) =>
          createPluginRecord({ id, status: "error", activated: true, enabled: true }),
        ),
      );
      setActivePluginRegistry(registry, "queued", "default");
      onTestFinished(resetPluginRuntimeStateForTest);
    }

    await bootReady();
    await Promise.all(backgroundWork);

    const finished = await getUpdateRunAsync(run.runId);
    expect(finished).toMatchObject({
      status: "succeeded",
      steps: expect.arrayContaining([
        expect.objectContaining({
          step: "plugins",
          status: ["queued", "partial"].includes(outcome) ? "completed" : "failed",
          ...(outcome === "queued"
            ? { detail: expect.stringContaining("example replacement waits for running turns") }
            : {}),
        }),
      ]),
    });
    expect(selectUpdateOwedSteps(await listUpdateRunsAsync({ limit: 2 }))).toEqual([
      expect.objectContaining({
        id: "plugin-convergence",
        runId: outcome === "uncertain" ? run.runId : prior.runId,
      }),
    ]);
    expect(runCommandWithTimeout).toHaveBeenCalledOnce();
    expect(reload.mock.calls).toEqual([[targets]]);
    expect(notices).toEqual([]);
  },
);

it.each([false, true])(
  "reports plugin repair advisories when history is absent or settled (settled=%s)",
  async (settled) => {
    await useState("openclaw-boot-plugin-advice-");
    openOpenClawStateDatabase({ env: process.env });
    let before: UpdateRunRecord | undefined;
    if (settled) {
      const run = await writes.createUpdateRunAsync({ trigger: "cli" });
      await writes.recordUpdateRunStepAsync(run.runId, {
        step: "plugins",
        status: "completed",
        detail: "previously recorded plugin result",
      });
      before = await writes.finishUpdateRunAsync(run.runId, {
        status: "succeeded",
        after: { version: VERSION },
      });
    }
    const message =
      "Plugin finalization deferred because config changed. Run `openclaw plugins doctor` or `openclaw doctor --fix` to finish plugin repair.";
    vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
      stdout: JSON.stringify(
        createPostCorePluginUpdateResult({
          status: "warning",
          warnings: [
            {
              reason: "plugin-config-conflict",
              message,
              guidance: ["openclaw plugins doctor", "openclaw doctor --fix"],
            },
          ],
        }),
      ),
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });

    await bootReady();
    await Promise.all(backgroundWork);

    expect(maintenanceWarning).toHaveBeenCalledExactlyOnceWith(message);
    expect(await listUpdateRunsAsync()).toEqual(before ? [before] : []);
    expect(notices).toEqual([]);
  },
);

it.each(["no history", "pending plugin step"])(
  "reports consent advice once with %s",
  async (history) => {
    await useState("openclaw-boot-plugin-consent-");
    const run =
      history === "pending plugin step"
        ? await writes.createUpdateRunAsync({ trigger: "cli" })
        : undefined;
    if (run) {
      await writes.recordUpdateRunStepAsync(run.runId, {
        step: "plugins",
        status: "pending",
        detail: "Waiting for plugin maintenance.",
      });
      await writes.finishUpdateRunAsync(run.runId, {
        status: "succeeded",
        after: { version: VERSION },
      });
    }
    vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
      stdout: JSON.stringify(
        createPostCorePluginUpdateResult({
          status: "error",
          npm: {
            changed: false,
            outcomes: [
              {
                pluginId: "linear",
                status: "error",
                code: PLUGIN_CAPABILITY_CONSENT_REQUIRED,
                message: "Plugin linear requires capability consent.",
              },
            ],
          },
        }),
      ),
      stderr: "",
      code: 1,
      signal: null,
      killed: false,
      termination: "exit",
    });

    await bootReady();
    await Promise.all(backgroundWork);

    const advice =
      "linear wants new permissions. Stop the Gateway, run `openclaw plugins update linear` to review and approve, then start the Gateway again, even if the update fails.";
    if (!run) {
      expect(maintenanceWarning).toHaveBeenCalledExactlyOnceWith(advice);
      return;
    }
    const saved = await getUpdateRunAsync(run.runId);
    expect(saved?.status).toBe("succeeded");
    const plugins = saved?.steps.find((step) => step.step === "plugins");
    expect(plugins?.status).toBe("failed");
    expect(plugins?.failureFacts?.map((fact) => fact.message)).toEqual([advice]);
    expect(plugins?.detail).toBeUndefined();
    expect(maintenanceWarning).not.toHaveBeenCalled();
  },
);

it.each([
  { serving: "a plugin that failed to load", status: "error", activated: true, failed: true },
  {
    serving: "a failed plugin that is not in use",
    status: "error",
    activated: false,
    failed: false,
  },
  { serving: "working plugins", status: "loaded", activated: true, failed: false },
] as const)("reports a successful update with $serving", async ({ status, activated, failed }) => {
  await useState("openclaw-boot-plugin-unloaded-");
  openOpenClawStateDatabase({ env: process.env });
  const run = await writes.createUpdateRunAsync({ trigger: "cli" });
  await writes.finishUpdateRunAsync(run.runId, {
    status: "succeeded",
    after: { version: VERSION },
  });
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(
    createPluginRecord({ id: "my-plugin", status, activated, enabled: activated }),
  );
  setActivePluginRegistry(registry, "unloaded", "default");
  onTestFinished(resetPluginRuntimeStateForTest);
  vi.mocked(runCommandWithTimeout).mockResolvedValue({
    stdout: JSON.stringify(createPostCorePluginUpdateResult({ status: "ok" })),
    stderr: "",
    code: 0,
    signal: null,
    killed: false,
    termination: "exit",
  });

  await bootReady();
  await Promise.all(backgroundWork);

  const updated = await getUpdateRunAsync(run.runId);
  expect(updated).toMatchObject({ status: "succeeded" });
  expect(updated?.steps).toContainEqual(
    expect.objectContaining({ step: "plugins", status: failed ? "failed" : "completed" }),
  );
  const summary = renderUpdateRunSummary(updated!);
  if (failed) {
    expect(updated?.steps.find(({ step }) => step === "plugins")?.detail).toContain(
      "Plugins not loaded: my-plugin.",
    );
    expect(summary).toContain(`⚠️ OpenClaw updated to ${VERSION}.`);
    expect(summary).toContain(
      "Run `openclaw plugins doctor` to see why my-plugin didn't load. After fixing it, restart the Gateway.",
    );
    expect(summary).not.toContain("openclaw plugins reload");
    expect(selectUpdateOwedSteps([updated!])).toEqual([]);
    expect(owesAutomaticPluginRetry([updated!], VERSION)).toBe(false);

    vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
      stdout: JSON.stringify(
        createPostCorePluginUpdateResult({
          status: "ok",
          changed: true,
          reloadTargets: [{ pluginId: "reloading-plugin", installHash: "1".repeat(64) }],
        }),
      ),
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });
    await bootReady();
    await Promise.all(backgroundWork);
    const unfinished = await getUpdateRunAsync(run.runId);
    expect(JSON.stringify(unfinished!.steps)).toContain("reloading-plugin");
    expect(owesAutomaticPluginRetry([unfinished!], VERSION)).toBe(true);

    await bootReady();
    await Promise.all(backgroundWork);
    const finishedUpdates = await getUpdateRunAsync(run.runId);
    expect(renderUpdateRunSummary(finishedUpdates!)).toContain("my-plugin didn't load");
    expect(owesAutomaticPluginRetry([finishedUpdates!], VERSION)).toBe(false);

    vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
      stdout: JSON.stringify(
        createPostCorePluginUpdateResult({
          status: "warning",
          npm: {
            changed: false,
            outcomes: [{ pluginId: "blocked-plugin", status: "error", message: "Needs consent." }],
          },
        }),
      ),
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });
    await bootReady();
    await Promise.all(backgroundWork);
    const blocked = await getUpdateRunAsync(run.runId);
    expect(JSON.stringify(blocked!.steps)).toContain("blocked-plugin");
    expect(owesAutomaticPluginRetry([blocked!], VERSION)).toBe(true);

    await bootReady();
    await Promise.all(backgroundWork);

    const current = await writes.createUpdateRunAsync({ trigger: "cli" });
    await writes.recordUpdateRunStepAsync(current.runId, { step: "plugins", status: "completed" });
    await writes.finishUpdateRunAsync(current.runId, {
      status: "skipped",
      reason: "already-current",
    });
    registry.plugins[0]!.status = "loaded";
    registry.plugins.push({ ...registry.plugins[0]!, id: "other-plugin", status: "error" });
    await bootReady();
    await Promise.all(backgroundWork);
    const partial = JSON.stringify((await getUpdateRunAsync(run.runId))!.steps);
    expect(partial).toContain("other-plugin");
    expect(partial).not.toContain("my-plugin");
    registry.plugins[1]!.status = "loaded";

    vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
      stdout: JSON.stringify(
        createPostCorePluginUpdateResult({
          status: "warning",
          warnings: [
            { reason: "plugin-config-conflict", message: "Config changed.", guidance: [] },
          ],
        }),
      ),
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });
    await bootReady();
    await Promise.all(backgroundWork);
    expect(renderUpdateRunSummary((await getUpdateRunAsync(run.runId))!)).not.toContain(
      "my-plugin",
    );

    await bootReady();
    await Promise.all(backgroundWork);

    const settled = await getUpdateRunAsync(run.runId);
    expect(renderUpdateRunSummary(settled!)).not.toMatch(/⚠️|my-plugin|other-plugin/);
    expect(selectUpdateOwedSteps([settled!])).toEqual([]);
    expect(JSON.stringify(settled!.steps)).not.toMatch(/my-plugin|other-plugin/);
  } else {
    expect(summary).not.toContain("my-plugin");
  }
});

it.each([true, false])(
  "names an unloaded plugin as the update finishes and retries only unfinished updates (settled=%s)",
  async (settled) => {
    await useState("openclaw-trial-plugin-unloaded-");
    openOpenClawStateDatabase({ env: process.env });
    const run = await writes.createUpdateRunAsync({ trigger: "cli" });
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(
      createPluginRecord({ id: "my-plugin", status: "error", activated: true, enabled: true }),
    );
    setActivePluginRegistry(registry, "unloaded", "default");
    onTestFinished(resetPluginRuntimeStateForTest);
    const command = Promise.withResolvers<SpawnResult>();
    vi.mocked(runCommandWithTimeout).mockImplementationOnce(() => command.promise);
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

    await bootReady();
    const finished = await getUpdateRunAsync(run.runId);
    command.resolve({
      stdout: JSON.stringify(
        createPostCorePluginUpdateResult(
          settled
            ? { status: "ok" }
            : {
                status: "warning",
                npm: {
                  changed: false,
                  outcomes: [
                    { pluginId: "late-plugin", status: "error", message: "Registry unavailable." },
                  ],
                },
              },
        ),
      ),
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });
    await Promise.all(backgroundWork);

    expect(finished).toMatchObject({ status: "succeeded" });
    expect(renderUpdateRunSummary(finished!)).toContain("my-plugin didn't load");
    expect(owesAutomaticPluginRetry([finished!], VERSION)).toBe(false);
    const maintained = await getUpdateRunAsync(run.runId);
    expect(renderUpdateRunSummary(maintained!)).toContain(settled ? "my-plugin" : "late-plugin");
    expect(owesAutomaticPluginRetry([maintained!], VERSION)).toBe(!settled);
  },
);

it.each(["load failure", "failed update", "waiting reload"] as const)(
  "records only real plugin debt on an already finished run (%s)",
  async (outcome) => {
    await useState("openclaw-boot-plugin-finished-run-");
    openOpenClawStateDatabase({ env: process.env });
    const run = await writes.createUpdateRunAsync({ trigger: "cli" });
    await writes.finishUpdateRunAsync(run.runId, {
      status: "succeeded",
      after: { version: VERSION },
    });
    const registry = createEmptyPluginRegistry();
    if (outcome === "load failure") {
      registry.plugins.push(
        createPluginRecord({ id: "my-plugin", status: "error", activated: true, enabled: true }),
      );
    }
    setActivePluginRegistry(registry, "unloaded", "default");
    onTestFinished(resetPluginRuntimeStateForTest);
    const targets = [{ pluginId: "example", installHash: "1".repeat(64) }];
    vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
      stdout: JSON.stringify(
        createPostCorePluginUpdateResult(
          outcome === "failed update"
            ? {
                status: "warning",
                npm: {
                  changed: false,
                  outcomes: [{ pluginId: "example", status: "error", message: "Not found." }],
                },
              }
            : { status: "ok", changed: true, reloadTargets: targets },
        ),
      ),
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });
    const refusal = new GatewayProtocolRequestError({
      code: "UNAVAILABLE",
      message: "Admitted plugin work did not settle",
      details: { retryActivation: true, runtime: { phase: "drain", committed: false } },
    });
    retainGatewayResponsePayload(refusal, undefined);
    const reload = vi.fn().mockRejectedValueOnce(refusal);
    vi.mocked(resolvePluginBatchReload).mockResolvedValueOnce(reload);
    await writeTrial({
      ...trialFor(run.runId, "committed"),
      version: VERSION,
      outcome: { status: "succeeded", at: Date.now() },
    });

    await bootReady();
    await Promise.all(backgroundWork);

    const failed = outcome === "failed update";
    expect(reload).toHaveBeenCalledTimes(failed ? 0 : 1);
    const finished = (await getUpdateRunAsync(run.runId))!;
    expect(renderUpdateRunSummary(finished).includes("my-plugin didn't load")).toBe(
      outcome === "load failure",
    );
    expect(selectUpdateOwedSteps([finished]).map(({ id }) => id)).toEqual(
      failed ? ["plugin-convergence"] : [],
    );
    expect(owesAutomaticPluginRetry([finished], VERSION)).toBe(failed);
    const retry = await writes.createUpdateRunAsync({
      trigger: "campaign",
      before: { version: VERSION },
      target: { version: VERSION },
    });
    await writes.finishUpdateRunAsync(retry.runId, { status: "failed", reason: "plugins" });
    expect(owesAutomaticPluginRetry(await listUpdateRunsAsync({ limit: 5 }), VERSION)).toBe(false);
  },
);

it("finishes a ready update when its plugin load warning cannot be saved", async () => {
  await useState("openclaw-boot-load-warning-lost-");
  openOpenClawStateDatabase({ env: process.env });
  const run = await writes.createUpdateRunAsync({ trigger: "cli" });
  await writeTrial({
    ...trialFor(run.runId, "committed"),
    outcome: { status: "succeeded", at: Date.now() },
  });
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(createPluginRecord({ id: "my-plugin", status: "error", activated: true }));
  setActivePluginRegistry(registry, "unsaved", "default");
  onTestFinished(resetPluginRuntimeStateForTest);
  vi.mocked(runCommandWithTimeout).mockResolvedValue({
    stdout: JSON.stringify(createPostCorePluginUpdateResult({ status: "ok" })),
    stderr: "",
    code: 0,
    signal: null,
    killed: false,
    termination: "exit",
  });
  const record = writes.recordUpdateRunStepAsync;
  let lost = 0;
  vi.spyOn(writes, "recordUpdateRunStepAsync").mockImplementation(async (runId, step, options) => {
    if (step.step === "plugins" && lost === 0) {
      lost += 1;
      throw new Error("state database is busy");
    }
    return record(runId, step, options);
  });

  await bootReady();
  expect(lost).toBe(1);
  const logged = maintenanceWarning.mock.calls.map(([message]) => message).join("\n");
  expect(logged).toContain("my-plugin: Run `openclaw plugins doctor`");
  expect(logged).toContain("state database is busy");
  expect(await getUpdateRunAsync(run.runId)).toMatchObject({
    status: "succeeded",
    phase: "finished",
  });
  await Promise.all(backgroundWork);
  const updated = await getUpdateRunAsync(run.runId);
  expect(updated?.steps).toContainEqual(
    expect.objectContaining({
      step: "plugins",
      status: "failed",
      detail: expect.stringContaining("Plugins not loaded: my-plugin."),
      failureFacts: [
        expect.objectContaining({ message: expect.stringContaining("openclaw plugins doctor") }),
      ],
    }),
  );
  expect(owesAutomaticPluginRetry([updated!], VERSION)).toBe(false);
});

it.each([
  "recordUpdateRunPhaseAsync",
  "recordUpdateRunVerificationAsync",
  "finishUpdateRunAsync",
] as const)("leaves a ready update unfinished until %s is saved", async (required) => {
  await useState("openclaw-boot-required-write-");
  openOpenClawStateDatabase({ env: process.env });
  const run = await writes.createUpdateRunAsync({ trigger: "cli" });
  await writeTrial({
    ...trialFor(run.runId, "committed"),
    outcome: { status: "succeeded", at: Date.now() },
  });
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(createPluginRecord({ id: "my-plugin", status: "error", activated: true }));
  setActivePluginRegistry(registry, "required", "default");
  onTestFinished(resetPluginRuntimeStateForTest);
  const write = vi.spyOn(writes, required).mockRejectedValueOnce(new Error("write was refused"));

  await expect(announceReady(null)).rejects.toThrow("write was refused");
  expect(write).toHaveBeenCalledOnce();
  expect(await getUpdateRunAsync(run.runId)).toMatchObject({
    status: "running",
    finishedAtMs: null,
  });
  await announceReady(null);
  expect(await getUpdateRunAsync(run.runId)).toMatchObject({
    status: "succeeded",
    phase: "finished",
  });
});

it("keeps an earlier plugin update failure until a retry confirms recovery", async () => {
  await useState("openclaw-trial-plugin-earlier-failure-");
  openOpenClawStateDatabase({ env: process.env });
  const run = await writes.createUpdateRunAsync({ trigger: "cli" });
  await writes.recordUpdateRunStepAsync(run.runId, {
    step: "plugins",
    status: "failed",
    endedAtMs: Date.now(),
    failureFacts: [createPluginMaintenanceRetry("update", ["earlier-plugin"]).fact],
    detail: "Registry unavailable.",
  });
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(
    createPluginRecord({ id: "my-plugin", status: "error", activated: true, enabled: true }),
  );
  setActivePluginRegistry(registry, "unloaded", "default");
  onTestFinished(resetPluginRuntimeStateForTest);
  const maintenance = (warnings: { reason: string; message: string }[]) => ({
    stdout: JSON.stringify(
      createPostCorePluginUpdateResult({
        status: warnings.length ? "warning" : "ok",
        warnings: warnings.map((warning) => ({ ...warning, guidance: [] })),
      }),
    ),
    stderr: "",
    code: 0,
    signal: null,
    killed: false,
    termination: "exit" as const,
  });
  const command = Promise.withResolvers<SpawnResult>();
  vi.mocked(runCommandWithTimeout).mockImplementationOnce(() => command.promise);
  await writeTrial({
    ...trialFor(run.runId, "committed"),
    version: VERSION,
    outcome: { status: "succeeded", at: Date.now() },
  });
  const summary = async () => renderUpdateRunSummary((await getUpdateRunAsync(run.runId))!);

  await bootReady();
  expect(await getUpdateRunAsync(run.runId)).toMatchObject({ status: "succeeded" });
  expect(await summary()).toContain("earlier-plugin");

  command.resolve(maintenance([{ reason: "plugin-config-conflict", message: "Deferred." }]));
  await Promise.all(backgroundWork);
  expect(await summary()).toContain("earlier-plugin");

  setActivePluginRegistry(createEmptyPluginRegistry(), "loaded", "default");
  vi.mocked(runCommandWithTimeout).mockResolvedValueOnce(maintenance([]));
  await bootReady();
  await Promise.all(backgroundWork);
  expect(await summary()).not.toContain("earlier-plugin");
});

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
      `import { captureGatewayInstallationTrial } from ${JSON.stringify(new URL("../gateway/stale-install.ts", import.meta.url).href)};
       await captureGatewayInstallationTrial(Object.assign(() => ({ ready: true }), { prepare: async () => ({}) }));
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

it.for([
  ["succeeded", undefined],
  ["rolled-back", undefined],
  ["rolled-back", false],
  ["rolled-back", true],
] as const)(
  "settles a %s activation run at readiness (already settled: %s)",
  async ([status, reported], { signal }) => {
    await useState("openclaw-trial-");
    const serviceCommand = {
      programArguments: [
        process.execPath,
        path.join(resolvePrefix(), "openclaw-launcher.mjs"),
        "gateway",
      ],
      environment: { OPENCLAW_PROFILE: "work" },
    };
    const publishesTerminal = process.platform === "win32" || process.platform === "linux";
    if (publishesTerminal) {
      vi.spyOn(daemonService, "resolveGatewayService").mockReturnValue(
        createMockGatewayService({ readCommand: vi.fn(async () => serviceCommand) }),
      );
    }
    const options = { env: process.env };
    openOpenClawStateDatabase(options);
    const releaseAdmission: NonNullable<UpdateRunRecord["origin"]["releaseAdmission"]> = {
      owner: "candidate",
      candidateVersion: VERSION,
      verdict: "admit",
      warnings: [{ code: "configured-plugin-path-unavailable", message: "Plugin path is absent" }],
    };
    const run = await writes.createUpdateRunAsync(
      { trigger: "cli", origin: { releaseAdmission } },
      options,
    );
    const trial: Trial = {
      ...trialFor(run.runId, status === "succeeded" ? "committed" : "rolled-back"),
      reported,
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
    const historical = reported === undefined ? undefined : await settleTrialHistory(trial);
    await seedDeadPreparationLock(run.runId);
    const work = new AsyncWorkScope();
    const terminalPending = publishesTerminal && status === "succeeded";
    const terminalStarted = Promise.withResolvers<void>();
    const terminalRelease = Promise.withResolvers<void>();
    if (terminalPending) {
      installGatewayTerminalCli.mockImplementationOnce(async () => {
        terminalStarted.resolve();
        await terminalRelease.promise;
      });
    }
    const getReadiness = createReadinessChecker({
      startedAt: Date.now(),
      channelManager: {
        getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }),
        getAutostartSuppression: () => null,
        isAmbientAutostartSuppressed: () => false,
      },
    });
    const ready = work.run(() => bootReady(getReadiness));
    try {
      if (terminalPending) {
        await withinTest(
          awaitGateBeforeSettlement(terminalStarted.promise, ready, "PATH setup was skipped"),
          signal,
        );
        await nextEventLoopTurn();
        expect(getReadiness()).toMatchObject({ ready: true, coreReady: true, failing: [] });
        expect(await readTrial()).toMatchObject({ reported: true });
        expect(await getUpdateRunAsync(run.runId, options)).toMatchObject({
          status: "succeeded",
          phase: "finished",
          verification: { coreReady: true },
        });
      } else {
        await withinTest(ready, signal);
      }
      expect(await readUpdateLock()).toBeNull();
    } finally {
      terminalRelease.resolve();
      await ready;
      await Promise.all(backgroundWork);
      await work.drain();
    }
    const finished = await getUpdateRunAsync(run.runId, options);
    if (historical) {
      expect(historical.verification.coreReady).toBeUndefined();
      expect(finished?.after).toEqual(historical.after);
      expect(finished?.finishedAtMs).toBe(historical.finishedAtMs);
      expect(finished?.reason).toBe(historical.reason);
    }
    expect(finished).toMatchObject({
      status: status === "succeeded" ? "succeeded" : "failed",
      phase: "finished",
      origin: { releaseAdmission },
    });
    if (status === "succeeded") {
      expect(finished?.steps.find((step) => step.step === "restarting")).toMatchObject({
        status: "completed",
      });
      expect(finished).toMatchObject({
        confirmedAtMs: trial.outcome?.at,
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
      expect(finished?.reason).toBe(
        historical?.reason ?? `new build failed to start; v${VERSION} is still running`,
      );
      expect(finished?.verification).toMatchObject({
        runningVersion: VERSION,
        booted: true,
        serviceRunning: true,
        coreReady: true,
        rollbackOutcome: { status: "succeeded", reason: "new build failed to start" },
      });
      expect(finished?.confirmedAtMs).toBeNull();
      expect(finished?.steps.some((step) => step.step === "outcome")).toBe(false);
      expect(finished?.steps.find((step) => step.step === "restarting")).toMatchObject({
        status: "failed",
      });
      const startup = finished?.steps.find((step) => step.step === "diagnostic:startup");
      expect(startup).toMatchObject({ status: "completed" });
      expect(startup?.detail).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
      expect(startup?.detail).toContain("failed with token");
      expect(startup?.stderrTail).toContain("failed with token");
    }
    expect(await readTrial(resolvePrefix())).toMatchObject({ reported: true });
    const terminalPublications = terminalPending ? 1 : 0;
    expect(installGatewayTerminalCli).toHaveBeenCalledTimes(terminalPublications);
    if (terminalPublications) {
      expect(installGatewayTerminalCli).toHaveBeenCalledWith({
        env: process.env,
        command: serviceCommand,
        warn: expect.any(Function),
        refreshOnly: process.platform !== "win32",
      });
    }
    await announceReady(null);
    expect(installGatewayTerminalCli).toHaveBeenCalledTimes(terminalPublications);
    expect((await getUpdateRunAsync(run.runId, options))?.finishedAtMs).toBe(
      finished?.finishedAtMs,
    );
  },
);

it("keeps the launcher's restart window when an earlier trial settles hours later", async () => {
  await useState("openclaw-trial-");
  const options = { env: process.env };
  openOpenClawStateDatabase(options);
  const run = await writes.createUpdateRunAsync({ trigger: "cli" }, options);
  const at = Date.now() - 2 * 60 * 60 * 1000;
  const settled = await settleTrialHistory({
    ...trialFor(run.runId, "committed"),
    outcome: { status: "succeeded", downtimeMs: 26_000, at },
  });
  expect(settled?.steps.find((step) => step.step === "restarting")).toMatchObject({
    status: "completed",
    startedAtMs: at - 26_000,
    endedAtMs: at,
  });
});

it("leaves an unmeasured restart start unknown", async () => {
  await useState("openclaw-trial-");
  const options = { env: process.env };
  openOpenClawStateDatabase(options);
  const run = await writes.createUpdateRunAsync({ trigger: "cli" }, options);
  await writes.recordUpdateRunPhaseAsync(run.runId, "activating", undefined, options);
  const at = Date.now() - 60_000;
  const settled = await settleTrialHistory({
    ...trialFor(run.runId, "committed"),
    outcome: { status: "succeeded", at },
  });
  const restarting = settled?.steps.find((step) => step.step === "restarting");
  expect(restarting?.endedAtMs).toBe(at);
  expect(restarting?.startedAtMs).toBeUndefined();
});

it("includes old Gateway shutdown in a locally prepared update's downtime", async () => {
  await useState("openclaw-trial-");
  openOpenClawStateDatabase({ env: process.env });
  const run = await writes.createUpdateRunAsync({ trigger: "cli" });
  await writes.recordUpdateRunPhaseAsync(run.runId, "activating");
  const trial = trialFor(run.runId, "pending");
  await writeTrial(trial);
  const fence = Date.now();
  await recordUpdateRestartFence(undefined, fence);
  await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(fence));
  const settled = await settleTrialHistory({
    ...trial,
    phase: "committed",
    outcome: { status: "succeeded", at: fence + 675_970, downtimeMs: 346_577 },
  });
  expect(settled?.downtimeMs).toBe(675_970);
  expect(settled?.steps.find((step) => step.step === "activating")?.endedAtMs).toBe(fence);
  expect(settled?.steps.find((step) => step.step === "restarting")?.startedAtMs).toBe(fence);
});

it("measures restart downtime from the Gateway fence when the launcher reports none", async () => {
  await useState("openclaw-trial-");
  const options = { env: process.env };
  openOpenClawStateDatabase(options);
  const run = await writes.createUpdateRunAsync({ trigger: "cli" }, options);
  const at = Date.now();
  await recordUpdateRestartFence(run.runId, at - 40_000);
  const settled = await settleTrialHistory({
    ...trialFor(run.runId, "committed"),
    outcome: { status: "succeeded", at },
  });
  expect(settled).toMatchObject({ status: "succeeded", downtimeMs: 40_000 });
  expect(settled?.steps.find((step) => step.step === "restarting")).toMatchObject({
    startedAtMs: at - 40_000,
    endedAtMs: at,
  });
});

it.each(["acknowledgement", "disconnect"] as const)(
  "sends core readiness before startup finish, then settles after delayed launcher %s",
  async (event) => {
    await useState("openclaw-trial-ipc-");
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "1");
    openOpenClawStateDatabase({ env: process.env });
    const run = await writes.createUpdateRunAsync({ trigger: "cli" });
    const trial = await createTrialPending({
      runId: run.runId,
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
    });
    await writeTrial({ ...trial, phase: "trial" });
    const connected = Object.getOwnPropertyDescriptor(process, "connected");
    const send = Object.getOwnPropertyDescriptor(process, "send");
    const existingDisconnectListeners = new Set(process.rawListeners("disconnect"));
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
        outcome: { status: "succeeded", downtimeMs: 26_000, at: Date.now() },
      };
      await writeTrial(committed);
      if (event === "acknowledgement") {
        process.emit("message", { type: "openclaw.trial", trial: committed });
      } else {
        const disconnectListeners = process
          .rawListeners("disconnect")
          .filter((listener) => !existingDisconnectListeners.has(listener));
        expect(disconnectListeners).toHaveLength(1);
        disconnectListeners[0]!.call(process);
      }
      await ready;
      await Promise.all(backgroundWork);
      const restartedAtMs = committed.outcome!.at - 26_000;
      expect(await getUpdateRunAsync(run.runId)).toMatchObject({
        phase: "finished",
        status: "succeeded",
        downtimeMs: 26_000,
        steps: expect.arrayContaining([
          expect.objectContaining({ step: "activating", endedAtMs: restartedAtMs }),
          expect.objectContaining({
            step: "restarting",
            status: "completed",
            startedAtMs: restartedAtMs,
          }),
        ]),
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
  "leaves a %s trial running after its preparer exits",
  async (phase) => {
    await useState("openclaw-trial-");
    openOpenClawStateDatabase({ env: process.env });
    const run = await writes.createUpdateRunAsync({ trigger: "cli" });
    await writeTrial(trialFor(run.runId, phase));
    await seedDeadPreparationLock(run.runId);
    expect(await readUpdateLock()).toMatchObject({ runId: run.runId, dead: true });
    await announceReady(null);
    expect(await getUpdateRunAsync(run.runId)).toMatchObject({ status: "running" });
    expect(await readTrial()).toMatchObject({ runId: run.runId, phase });
  },
);

it.for([{ overlap: true }, { overlap: false }])(
  "runs boot plugin maintenance across a readiness retry (overlap: $overlap)",
  async ({ overlap }, { signal }) => {
    await useState("openclaw-trial-notice-");
    openOpenClawStateDatabase({ env: process.env });
    const run = await writes.createUpdateRunAsync({ trigger: "control-ui" });
    await writes.recordUpdateRunStepAsync(run.runId, {
      step: "notice:ack",
      status: "completed",
    });
    const wake = watcherModule.wakeUpdateRunWatcher;
    let failWake = true;
    vi.spyOn(watcherModule, "wakeUpdateRunWatcher").mockImplementation((runId, advisoryWork) => {
      if (failWake && !advisoryWork) {
        failWake = false;
        throw new Error("watcher wake failed");
      }
      return wake(runId, advisoryWork);
    });
    await writeTrial({
      ...trialFor(run.runId, "committed"),
      outcome: { status: "succeeded", at: Date.now() },
    });
    const command = vi.mocked(runCommandWithTimeout);
    const result = command.getMockImplementation()!;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    command.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return result(...args);
    });
    const dispose = registerGatewayInstallationReplacementHandler(() => {});
    try {
      await logGatewayReady({
        getReadiness: createPreparedReadinessFixture(),
        log: { info: vi.fn() },
      });
      await withinTest(entered.promise, signal);
      if (!overlap) {
        release.resolve();
        await Promise.all(backgroundWork);
      }
      const earlierWork = backgroundWork.length;
      await checkGatewayInstallationReplacement();
      await withinTest(Promise.all(backgroundWork.slice(earlierWork)), signal);
      expect(command.mock.calls.length).toBe(overlap ? 1 : 2);
    } finally {
      release.resolve();
      await Promise.all(backgroundWork);
      dispose();
    }
    expect(await getUpdateRunAsync(run.runId)).toMatchObject({
      status: "succeeded",
      steps: expect.arrayContaining([
        expect.objectContaining({ step: "plugins", status: "completed" }),
      ]),
    });
  },
);

it.each([true, false])(
  "sends the outcome to a requester that received the start notice (acknowledged=%s)",
  async (acknowledged) => {
    const state = await useState("openclaw-trial-");
    const options = { env: process.env };
    openOpenClawStateDatabase(options);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: "update-session",
      storePath: path.join(state, "agents", "main", "sessions", "sessions.json"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const actual = await vi.importActual<typeof UpdateNotices>(
      "../gateway/update-run-notice.runtime.js",
    );
    const notify = vi
      .spyOn(UpdateNotices, "notifyUpdateRunPhase")
      .mockImplementation(actual.notifyUpdateRunPhase);
    const run = await writes.createUpdateRunAsync(
      { trigger: "chat", origin: { sessionKey: target.sessionKey } },
      options,
    );
    if (acknowledged) {
      await writes.recordUpdateRunStepAsync(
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
    const scheduler = createTestGatewayScheduler();
    const lifecycle = createGatewayUpdateLifecycle(scheduler);
    const settled = Promise.withResolvers<void>();
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    const watcher = watcherModule.startUpdateRunWatcher({
      lifecycle,
      broadcast: (_event, payload) => {
        if ((payload as { status?: string }).status === "failed") {
          settled.resolve();
        }
      },
      log: { warn: vi.fn() },
    });
    try {
      await announceReady(null);
      await settled.promise;
      await vi.dynamicImportSettled();
      if (acknowledged) {
        await vi.waitFor(() => expect(notify).toHaveBeenCalled());
        await notify.mock.results[0]!.value;
        expect((await getUpdateRunAsync(run.runId))?.verification.noticeDelivered).toBe(true);
        const attempts = notify.mock.calls.length;
        watcherModule.wakeUpdateRunWatcher(run.runId);
        await vi.waitFor(() => expect(notify.mock.calls.length).toBeGreaterThan(attempts));
        await notify.mock.results[attempts]!.value;
      }
    } finally {
      await watcher.stop();
      await lifecycle.stop();
      await scheduler.stop();
      clearRuntimeConfigSnapshot();
    }
    const messages = (await loadTranscriptEvents(target)).filter(
      (event) => asOptionalRecord(event)?.type === "message",
    );
    expect(messages).toMatchObject(
      acknowledged
        ? [
            {
              message: {
                role: "assistant",
                content: [{ type: "text", text: expect.stringContaining("The update failed") }],
              },
            },
          ]
        : [],
    );
    if (acknowledged) {
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ runId: run.runId, phase: "finished", status: "failed" }),
      );
    } else {
      expect(notify).not.toHaveBeenCalled();
    }
  },
);

it.each(["dead", "reused-pid", "same-pid", "own-live", "live"] as const)(
  "settles interrupted preparation at Gateway start without taking a live lock (%s)",
  async (ownerState) => {
    await useState("openclaw-trial-");
    const options = { env: process.env };
    openOpenClawStateDatabase(options);
    const run = await writes.createUpdateRunAsync(
      { trigger: ownerState === "live" ? "cli" : "control-ui" },
      options,
    );
    await writes.recordUpdateRunStepAsync(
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
  const stale = await writes.createUpdateRunAsync({ trigger: "cli" });
  const successor = await writes.createUpdateRunAsync({ trigger: "cli" });
  await seedDeadPreparationLock(stale.runId);
  const finish = writes.finishUpdateRunAsync;
  vi.spyOn(writes, "finishUpdateRunAsync").mockImplementation(async (runId, ...args) => {
    const result = await finish(runId, ...args);
    if (runId === stale.runId) {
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

it.each([undefined, true, false])(
  "settles at ready and reports boot plugin maintenance without inherited consent (%s)",
  async (acceptCapabilities) => {
    await useState("openclaw-trial-plugins-");
    const options = { env: process.env };
    openOpenClawStateDatabase(options);
    const run = await writes.createUpdateRunAsync({ trigger: "control-ui" }, options);
    await writes.recordUpdateRunStepAsync(run.runId, {
      step: "notice:ack",
      status: "completed",
    });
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
    const spoofedAdvice = "Run `openclaw plugins update --all` to retry.";
    const longDiagnostic = `\n${spoofedAdvice}\n${"x".repeat(2_000)}`;
    if (acceptCapabilities === false) {
      reload.mockRejectedValueOnce(
        new Error(`Plugin updated changed after the installation batch.${longDiagnostic}`),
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
    const failed = acceptCapabilities === true;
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
                  message: `Plugin "broken" requires capability consent. Re-run the same "openclaw plugins update" command with --accept-capabilities.${longDiagnostic}`,
                },
              ]
            : []),
        ],
      },
      integrityDrifts: [],
      reloadTargets: targets,
    };
    await writeTrial(trial);
    const work = new AsyncWorkScope();
    try {
      await work.run(bootReady);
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
      expect(reload).not.toHaveBeenCalled();
      const [argv, commandOptions] = vi.mocked(runCommandWithTimeout).mock.calls[0]!;
      expect(argv).toEqual(expect.arrayContaining(["update", bootPlugins, "--json"]));
      expect(argv).not.toContain("--accept-capabilities");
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
        status: acceptCapabilities === undefined ? "completed" : "failed",
      }),
    );
    expect(reload).toHaveBeenCalledExactlyOnceWith(targets);
    expect(await readTrial()).toMatchObject({ runId: "next-run", phase: "pending" });
    const summary = renderUpdateRunSummary(maintained!);
    const pluginStep = maintained?.steps.find(({ step }) => step === "plugins");
    if (failed) {
      expect(pluginStep?.detail).toContain('Plugin "broken" requires capability consent.');
      expect(pluginStep?.detail).toContain("command with --accept-capabilities");
      expect(summary).toContain("Plugin maintenance didn't finish.");
      expect(summary).toContain("run `openclaw plugins update broken` to retry");
    } else if (acceptCapabilities === false) {
      expect(pluginStep?.detail).toContain("changed after the installation batch");
      expect(summary).toContain(
        "Run `openclaw plugins reload updated restored` to retry activation.",
      );
    } else {
      expect(summary).not.toContain("Failed step:");
      expect(maintained?.steps.find(({ step }) => step === "plugins")?.detail).toContain(
        "Plugin replacement waited for retained work to finish.",
      );
      expect(maintained?.origin.nextAction).toBeUndefined();
      expect(summary).not.toContain("openclaw plugins reload");
    }
    if (acceptCapabilities !== undefined) {
      expect(pluginStep?.detail?.length).toBe(UPDATE_RUN_TEXT_LIMIT);
      expect(pluginStep?.detail).toContain(spoofedAdvice);
      expect(summary).not.toContain(spoofedAdvice);
      expect(summary).not.toContain("x".repeat(80));
    }
    await fs.rm(path.join(resolvePrefix(), "releases", ".trial"));
    vi.mocked(runCommandWithTimeout).mockRejectedValueOnce(new Error("offline on a later boot"));
    await bootReady();
    await Promise.all(backgroundWork);
    expect(await getUpdateRunAsync(run.runId, options)).toEqual(maintained);
  },
);

it("settles a lean boot trial while a turn defers plugin maintenance", async ({ signal }) => {
  await useState("openclaw-lean-boot-");
  vi.spyOn(resourceProfile, "getResourceProfile").mockReturnValue("lean");
  vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  const actualWatcher = await vi.importActual<typeof watcherModule>(
    "../gateway/update-run-watcher.js",
  );
  const admitted = vi.fn((maintenance: () => Promise<void>) => maintenance());
  const completed = Promise.withResolvers<void>();
  vi.spyOn(watcherModule, "wakeUpdateRunWatcher").mockImplementation((runId, maintenance) =>
    actualWatcher.wakeUpdateRunWatcher(
      runId,
      maintenance && (() => admitted(maintenance).finally(completed.resolve)),
    ),
  );
  const clock = createGatewaySchedulerClock();
  const scheduler = createTestGatewayScheduler(clock.clock);
  const lifecycle = createGatewayUpdateLifecycle(scheduler);
  const watcher = actualWatcher.startUpdateRunWatcher({
    lifecycle,
    broadcast: vi.fn(),
    log: { warn: vi.fn() },
  });
  const turn = tryBeginGatewayRootWorkAdmission("test:first-turn");
  try {
    expect(turn).not.toBeNull();
    openOpenClawStateDatabase({ env: process.env });
    const run = await writes.createUpdateRunAsync({ trigger: "control-ui" });
    await writeTrial({
      ...trialFor(run.runId, "committed"),
      outcome: { status: "succeeded", at: Date.now() },
    });
    await bootReady();
    expect(await getUpdateRunAsync(run.runId)).toMatchObject({
      status: "succeeded",
      phase: "finished",
    });
    await clock.advanceBy(2_000);
    expect(admitted).not.toHaveBeenCalled();
    turn!.release();
    await clock.advanceBy(1_000);
    expect(admitted).toHaveBeenCalledOnce();
    await withinTest(completed.promise, signal);
    expect(runCommandWithTimeout).toHaveBeenCalledOnce();
    expect(vi.mocked(runCommandWithTimeout).mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining(["update", bootPlugins, "--json"]),
    );
  } finally {
    turn?.release();
    await watcher.stop();
    await lifecycle.stop();
    await scheduler.stop();
  }
});

it("finishes a ready update before plugin work can be aborted", async ({ signal }) => {
  const state = await useState("openclaw-trial-stop-");
  const release = path.join(state, "release");
  await fs.mkdir(release);
  const installer = `if (process.platform === "win32") process.stdin.destroy();
require("node:fs").writeFileSync("maintenance-ready", "ready");
setInterval(() => {}, 60_000);`;
  await fs.writeFile(
    path.join(release, "openclaw.mjs"),
    `import { spawn } from "node:child_process";
if (process.platform === "win32") process.stdin.resume();
spawn(process.execPath, ["-e", ${JSON.stringify(installer)}], { stdio: "inherit" });`,
  );
  const actualExec = await vi.importActual<typeof ProcessExec>("../process/exec.js");
  const actualWatcher = await vi.importActual<typeof watcherModule>(
    "../gateway/update-run-watcher.js",
  );
  vi.spyOn(rootModule, "resolveOpenClawPackageRoot").mockResolvedValue(release);
  vi.spyOn(watcherModule, "wakeUpdateRunWatcher").mockImplementation(
    actualWatcher.wakeUpdateRunWatcher,
  );
  vi.mocked(runCommandWithTimeout).mockImplementationOnce(actualExec.runCommandWithTimeout);
  const nativeBoot = await vi.importActual<typeof windowsBoot>(
    "../gateway/windows-boot-plugin-command.js",
  );
  vi.mocked(windowsBoot.runWindowsBootPluginCommand).mockImplementationOnce(
    nativeBoot.runWindowsBootPluginCommand,
  );
  const lifecycle = createGatewayUpdateLifecycle(createTestGatewayScheduler());
  const watcher = actualWatcher.startUpdateRunWatcher({
    lifecycle,
    broadcast: vi.fn(),
    log: { warn: vi.fn() },
  });
  openOpenClawStateDatabase({ env: process.env });
  const run = await writes.createUpdateRunAsync({ trigger: "control-ui" });
  const ready = fs.watch(release, { signal })[Symbol.asyncIterator]();
  const entered = (async () => {
    for (;;) {
      const event = await ready.next();
      if (event.done || event.value.filename === "maintenance-ready") {
        return event;
      }
    }
  })();
  try {
    await fs.utimes(path.join(release, "openclaw.mjs"), new Date(1000), new Date(1000));
    await writeTrial({
      ...trialFor(run.runId, "committed"),
      outcome: { status: "succeeded", at: Date.now() },
    });
    await bootReady();
    expect((await withinTest(entered, signal)).value?.filename).toBe("maintenance-ready");
    const committed = await getUpdateRunAsync(run.runId);
    expect(committed).toMatchObject({
      status: "succeeded",
      phase: "finished",
      finishedAtMs: expect.any(Number),
    });
    await withinTest(watcher.stop(), signal);
    const command =
      process.platform === "win32"
        ? windowsBoot.runWindowsBootPluginCommand
        : runCommandWithTimeout;
    expect(await vi.mocked(command).mock.results.at(-1)?.value).toMatchObject({
      termination: "signal",
    });
    const finished = await getUpdateRunAsync(run.runId);
    expect(finished?.status).toBe("succeeded");
    expect(finished?.finishedAtMs).toBe(committed?.finishedAtMs);
  } finally {
    await ready.return?.();
    await watcher.stop();
    await lifecycle.stop();
  }
});

it("collects obsolete paths after ready but keeps same-version selected and trial paths", async () => {
  const state = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-ready-retention-")),
  );
  directories.push(state);
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  const prefix = resolvePrefix();
  const manifest = JSON.stringify({ name: "openclaw", version: VERSION });
  await fs.mkdir(path.join(prefix, "releases"), { recursive: true });
  const publish = async (id: string) => {
    const staging = await allocateStaging({ id }, prefix);
    await fs.mkdir(path.join(staging.releaseRoot, "dist"), { recursive: true });
    await fs.writeFile(path.join(staging.releaseRoot, "package.json"), manifest);
    await fs.writeFile(
      path.join(staging.releaseRoot, "openclaw.mjs"),
      `export const version = ${JSON.stringify(VERSION)};\n`,
    );
    await fs.writeFile(
      path.join(staging.releaseRoot, "dist", "build-info.json"),
      JSON.stringify({ buildId: `fixture-${id}` }),
    );
    return publishStaging(staging);
  };
  const obsolete = await publish("obsolete");
  const blocked = await publish("blocked");
  await fs.writeFile(path.join(blocked, ".git"), "gitdir: missing\n");
  const previous = await publish("previous");
  const selected = await publish("selected");
  await switchLink(path.relative(prefix, previous), prefix);
  openOpenClawStateDatabase();
  const run = await writes.createUpdateRunAsync({ trigger: "cli" });
  const pending = await createTrialPending(
    {
      runId: run.runId,
      target: path.relative(prefix, selected),
      previous: path.relative(prefix, previous),
      version: VERSION,
    },
    prefix,
  );
  await switchLink(path.relative(prefix, selected), prefix);
  await writeTrial(
    {
      ...pending,
      phase: "committed",
      reported: true,
      outcome: { status: "succeeded", at: Date.now() },
    },
    prefix,
  );
  const finished = await writes.finishUpdateRunAsync(run.runId, { status: "succeeded" });
  const past = new Date(Date.now() - 2 * PACKAGE_RELEASE_MIN_AGE_MS);
  for (const release of [obsolete, blocked, previous, selected]) {
    await fs.utimes(path.dirname(release), past, past);
  }
  await announceReady(null);
  await vi.waitFor(
    async () =>
      expect((await fs.readdir(path.join(prefix, "releases"))).toSorted()).toEqual([
        ".trial",
        "blocked",
        "previous",
        "selected",
      ]),
    { timeout: 10_000 },
  );
  expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(selected);
  await vi.waitFor(async () => {
    const { lastRun } = await getUpdateRunStatusAsync();
    expect(lastRun).toMatchObject({
      runId: run.runId,
      status: "succeeded",
      finishedAtMs: finished.finishedAtMs,
    });
    expect(updateRunWarningMessages(lastRun?.steps ?? [])).toEqual([
      expect.stringContaining("remove an old version"),
    ]);
  });
  expect(maintenanceWarning).toHaveBeenCalledWith(
    expect.stringContaining(`Could not remove release ${path.dirname(blocked)}`),
  );
  for (const kept of [previous, selected]) {
    expect(await fs.readFile(path.join(kept, "package.json"), "utf8")).toBe(manifest);
  }
});

it.each([
  { service: "the release launcher", finished: false, owed: false },
  { service: "the release launcher", finished: true, owed: false },
  { service: "another installation", finished: false, owed: true },
])(
  "checks the owed service definition at readiness with $service (run already finished: $finished)",
  async ({ finished, owed }) => {
    const state = await fs.realpath(await useState("openclaw-owed-service-"));
    vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: state });
    for (const key of [
      "OPENCLAW_HOME",
      "OPENCLAW_SUPERVISOR_MODE",
      ...GATEWAY_SERVICE_SELECTOR_ENV_KEYS,
    ]) {
      vi.stubEnv(key, undefined);
    }
    vi.stubEnv("HOME", state);
    vi.stubEnv("USERPROFILE", state);
    const prefix = resolvePrefix();
    const release = path.join(prefix, "releases", "new", "openclaw");
    const other = path.join(state, "npm", "openclaw");
    for (const root of [release, other]) {
      await fs.mkdir(path.join(root, "dist"), { recursive: true });
      await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw" }));
      await fs.writeFile(path.join(root, "dist", "index.js"), "");
    }
    await switchLink(path.relative(prefix, release), prefix);
    const entry = owed
      ? path.join(other, "dist", "index.js")
      : path.join(prefix, "openclaw-launcher.mjs");
    const command = { programArguments: [process.execPath, entry, "gateway", "run"] };
    vi.spyOn(daemonService, "resolveGatewayService").mockReturnValue(
      createMockGatewayService({
        isLoaded: vi.fn(async () => true),
        readCommand: vi.fn(async () => ({
          ...command,
          managedDefinition: command,
          sourcePath: path.join(state, "gateway.service"),
        })),
        readRuntime: vi.fn(async () => ({ status: "running" as const, pid: process.pid })),
      }),
    );
    vi.spyOn(rootModule, "resolveOpenClawPackageRoot").mockResolvedValue(release);
    const earlier = await writes.createUpdateRunAsync({ trigger: "cli" });
    await writes.finishUpdateRunAsync(earlier.runId, { status: "succeeded" });
    const denied = "Scheduled Task definition upgrade failed: ERROR: Access is denied.";
    recordUpdateRunOwedStep(earlier.runId, "service-definition", denied);
    const run = await writes.createUpdateRunAsync({ trigger: "cli" });
    if (finished) {
      await writes.finishUpdateRunAsync(run.runId, { status: "succeeded" });
    }
    await writeTrial({
      ...trialFor(run.runId, "committed"),
      outcome: { status: "succeeded", at: Date.now() },
    });

    await announceReady(null);

    const status = await readUpdateRunStatusWithOwedSteps(() => {});
    expect(status).toMatchObject({ lastRun: { runId: run.runId, status: "succeeded" } });
    expect(status.owedSteps?.map(({ id, reason }) => ({ id, reason }))).toEqual(
      owed ? [{ id: "service-definition", reason: denied }] : undefined,
    );
  },
);
