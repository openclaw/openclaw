import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateUpdateRunParams } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { formatCliJsonFailure } from "../cli/failure-output.js";
import * as terminal from "../cli/terminal-interactivity.js";
import type * as UpdateCliShared from "../cli/update-cli/shared.js";
import { withUpdateAdmissionReporting } from "../cli/update-cli/update-command-admission-report.js";
import * as prompts from "../commands/configure.shared.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import type * as ConfigMutate from "../config/mutate.js";
import { GatewayCredentialsRequiredError } from "../gateway/call-device-auth.js";
import type { CallGatewayOptions } from "../gateway/call-options.js";
import * as gatewayCall from "../gateway/call.js";
import * as openclawRoot from "../infra/openclaw-root.js";
import * as startupInstallStatus from "../infra/update-install-status.js";
import * as updateRunReader from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { createUpdateRunRecordFixture } from "../infra/update-run-record.test-support.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import * as stateDatabaseCache from "../state/openclaw-state-db-cache.js";
import { createTempHomeEnv, type TempHomeEnv } from "../test-utils/temp-home.js";
import { splitShellArgs } from "../utils/shell-argv.js";
import { VERSION } from "../version.js";
import { markForwarding } from "./attach-launcher.js";
import { registerReleaseUpdateGatewayTests } from "./cli.gateway.test-support.js";
import {
  runReleaseUpdateCli,
  tryAdoptInstalledPackageForGateway,
  waitForReleaseUpdateFailure,
} from "./cli.js";
import * as installationIdentity from "./installation-identity.js";
import { TRIAL_BUDGET_MS, writeLauncher } from "./launcher.js";
import type { prepareUpdate } from "./run.js";
import { createTrialPending, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as releaseStore from "./store.js";
import type * as TargetModule from "./target.js";

vi.mock("../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../version.js")>()),
  VERSION: "2026.12.1",
}));

let home: TempHomeEnv;
let root: string;
const capabilities = vi.hoisted(() => [] as boolean[]);
beforeEach(async () => {
  const account = os.userInfo();
  home = await createTempHomeEnv(
    "update-cli-identity-",
    account.uid === 0 ? account.homedir : undefined,
  );
  root = path.join(home.home, "checkout");
  await fs.mkdir(root);
  await runCommandWithTimeout(["git", "init", root], { timeoutMs: 10_000 });
  packageTarget.version = VERSION;
});

const sent = vi.hoisted(() => [] as unknown[]);
const missingCredentials = vi.hoisted(() => ({ enabled: false }));
const install = vi.hoisted(() => ({
  kind: "git",
  upstream: "origin/main" as string | undefined,
  error: undefined as string | undefined,
}));
// This suite supplies installation facts; context composition has its own owner tests.
vi.mock("../infra/update-check.js", async (original) => {
  const actual = await original<typeof import("../infra/update-check.js")>();
  return {
    ...actual,
    resolveUpdateInstallKind: async (
      ...args: Parameters<typeof actual.resolveUpdateInstallKind>
    ) =>
      args[0] === root || args[0] === "/tmp/openclaw-package"
        ? install.kind
        : actual.resolveUpdateInstallKind(...args),
    resolveUpdateInstallIdentity: async (
      params: Parameters<typeof actual.resolveUpdateInstallIdentity>[0],
    ) =>
      params.root === root
        ? {
            installKind: install.kind,
            git: {
              upstream: install.upstream,
              tag: "v2026.11.6",
              branch: null,
              error: install.error,
            },
          }
        : actual.resolveUpdateInstallIdentity(params),
  };
});
const localRun = vi.hoisted((): Pick<UpdateRunRecord, "status" | "phase" | "origin"> => ({
  status: "skipped",
  phase: "finished",
  origin: {},
}));
const packageTarget = vi.hoisted(() => ({ version: "" }));
const confirmDowngrade = vi.hoisted(() =>
  vi.fn<() => Promise<"confirmed" | "cancelled" | "confirmation-required">>(),
);
const identityRefusal = vi.hoisted(() => ({ enabled: false }));
const gatewayRunId = vi.hoisted(() => "e901d247-3929-4f73-94ef-0e54efbcfb73");
const createRun = vi.hoisted(() => vi.fn(async () => ({ runId: gatewayRunId })));
const finishRun = vi.hoisted(() => vi.fn(async () => undefined));
const mutateConfig = vi.hoisted(() => vi.fn().mockResolvedValue({ result: undefined }));
vi.mock("node:timers/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:timers/promises")>();
  return { ...original, setTimeout: vi.fn(original.setTimeout) };
});
vi.mock("../config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ConfigMutate>()),
  mutateConfigFileWithRetry: mutateConfig,
}));
vi.mock("../cli/update-cli/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof UpdateCliShared>()),
  requestUpdateDowngradeConfirmation: confirmDowngrade,
}));
vi.mock("./target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof TargetModule>()),
  resolveTarget: async () => ({
    kind: "package",
    spec: `openclaw@${packageTarget.version}`,
    version: packageTarget.version,
  }),
}));
vi.mock("../infra/update-install-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-install-status.js")>()),
  resolveStartupInstallStatus: async () => ({
    root: "/tmp/openclaw-checkout",
    status: {
      root: "/tmp/openclaw-checkout",
      installKind: install.kind,
      packageManager: "pnpm",
      git: { upstream: install.upstream, tag: "v2026.11.6", branch: null, error: install.error },
    },
    installReceipt: null,
  }),
}));
const prepared = vi.hoisted(() => [] as unknown[]);
const prepareReply = vi.hoisted(() =>
  vi.fn<typeof prepareUpdate>(async () => ({
    status: "current",
    version: "2026.11.6",
    pluginsChanged: false,
    restartRequired: false,
  })),
);
// mock-isolation: preparation builds a real release; this test checks only the channel it is given.
vi.mock("./run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./run.js")>()),
  prepareUpdate: async (params: Parameters<typeof prepareUpdate>[0]) => {
    prepared.push(params);
    return prepareReply(params);
  },
}));
vi.mock("../infra/update-run-write.async.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-run-write.async.js")>()),
  createUpdateRunAsync: createRun,
  finishUpdateRunAsync: finishRun,
}));
vi.mock("../infra/update-run-reader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-run-reader.js")>()),
  getUpdateRunAsync: async () =>
    createUpdateRunRecordFixture("run-cli", {
      ...localRun,
      before: { version: "2026.11.8" },
      reason: "already-current",
    }),
}));
const serviceInstalled = vi.hoisted(() => ({ value: true }));
// mock-isolation: the native service manager is external I/O; cases choose whether one is installed.
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  readGatewayServiceState: async () => ({
    installed: serviceInstalled.value,
    loadState: { status: serviceInstalled.value ? "loaded" : "not-loaded" },
    running: false,
    env: {},
    command: null,
  }),
}));
const runsGet = vi.hoisted(() => [] as Array<() => { run: Partial<UpdateRunRecord> | null }>);
const restartReply = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
const useWireGateway = vi.hoisted(() => ({ enabled: false }));
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: async (request: CallGatewayOptions) => {
    if (useWireGateway.enabled) {
      const actual = await importOriginal<typeof import("../gateway/call.js")>();
      return actual.callGateway(request);
    }
    if (request.method === "gateway.restart.request") {
      await request.prepareDispatchCurrent?.();
      sent.push(request);
      return restartReply();
    }
    if (request.method === "update.run") {
      if (missingCredentials.enabled) {
        throw new GatewayCredentialsRequiredError({
          method: "update.run",
          configPath: "/tmp/openclaw-package/openclaw.json",
        });
      }
      request.onHelloOk?.({
        features: {
          capabilities: capabilities.shift()
            ? [GATEWAY_SERVER_CAPS.UPDATE_RUN_CONSENT_IDENTITY]
            : [],
        },
      } as Parameters<NonNullable<CallGatewayOptions["onHelloOk"]>>[0]);
      await request.prepareDispatchCurrent?.();
      request.assertDispatchCurrent?.();
      sent.push(structuredClone(request.params));
      return runsGet.length
        ? { runId: gatewayRunId, ok: true }
        : {
            runId: null,
            ok: false,
            message: identityRefusal.enabled
              ? "Git tag identity could not be inspected"
              : "refused for the test",
            ...(identityRefusal.enabled
              ? {
                  code: "git-target-lookup-failed",
                  result: { status: "error", reason: "git-target-lookup-failed" },
                }
              : {}),
          };
    }
    if (request.method === "update.runs.get" && runsGet.length) {
      const { run } = runsGet.shift()!();
      return { run: run ? createUpdateRunRecordFixture(gatewayRunId, run) : null };
    }
    throw new Error(`unexpected ${request.method}`);
  },
}));

afterEach(async () => {
  if (!useWireGateway.enabled) {
    vi.useRealTimers();
  }
  vi.restoreAllMocks();
  serviceInstalled.value = true;
  await home.restore();
  clearConfigCache();
  clearRuntimeConfigSnapshot();
  capabilities.length = 0;
  install.kind = "git";
  install.upstream = "origin/main";
  install.error = undefined;
  missingCredentials.enabled = false;
  identityRefusal.enabled = false;
  localRun.status = "skipped";
  localRun.phase = "finished";
  localRun.origin = {};

  confirmDowngrade.mockReset();
  createRun.mockReset();
  createRun.mockResolvedValue({ runId: gatewayRunId });
  finishRun.mockReset();
  finishRun.mockResolvedValue(undefined);
  mutateConfig.mockReset();
  mutateConfig.mockResolvedValue({ result: undefined });
  sent.length = 0;
  prepared.length = 0;
  prepareReply.mockReset();
  runsGet.length = 0;
  restartReply.mockReset();
  useWireGateway.enabled = false;
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

it("sends a pinned commit and the --timeout budget that the Gateway protocol accepts", async () => {
  const sha = "a".repeat(40);
  await expect(
    runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      sha,
      timeoutMs: 5_000,
    }),
  ).rejects.toThrow("refused for the test");
  expect(sent).toEqual([
    {
      target: { kind: "git", upstreamRef: "origin/main", upstreamSha: sha },
      timeoutMs: expect.any(Number),
    },
  ]);
  const { timeoutMs } = sent[0] as { timeoutMs: number };
  expect(timeoutMs).toBeGreaterThan(0);
  expect(timeoutMs).toBeLessThanOrEqual(5_000);
  expect(validateUpdateRunParams(sent[0])).toBe(true);
});

it("refuses unsupported SHA-256 pins before admission or mutation", async () => {
  await expect(
    runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      storedChannel: "stable",
      sha: "a".repeat(64),
    }),
  ).rejects.toThrow("SHA-1");
  expect(prepared).toEqual([]);
  expect(sent).toEqual([]);
  expect(mutateConfig).not.toHaveBeenCalled();
  expect(createRun).not.toHaveBeenCalled();
});

it.each([
  { restart: false, pluginsChanged: true },
  { restart: true, pluginsChanged: false },
  { restart: true, pluginsChanged: true },
  { restart: true, pluginsChanged: true, restartDeferred: "Another release is pending." },
])("finishes a local Git pin without an upstream (%j)", async (scenario) => {
  const { restart, pluginsChanged } = scenario;
  const restartDeferred = "restartDeferred" in scenario ? scenario.restartDeferred : undefined;
  install.upstream = undefined;
  const sha = "a".repeat(40);
  prepareReply.mockResolvedValueOnce({
    status: "current",
    version: VERSION,
    pluginsChanged,
    restartRequired: pluginsChanged && !restartDeferred,
    ...(restartDeferred ? { restartDeferred } : {}),
  });
  await runReleaseUpdateCli({
    json: true,
    restart,
    runningRoot: root,
    storedChannel: "stable",
    sha,
  });
  expect(prepared).toEqual([
    expect.objectContaining({ sha, channel: "stable", runningRoot: root }),
  ]);
  expect(sent).toEqual(
    restart && pluginsChanged && !restartDeferred
      ? [expect.objectContaining({ method: "gateway.restart.request" })]
      : [],
  );
  expect(mutateConfig).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});

it.each([
  { yes: true, storedChannel: "stable" },
  { yes: true, storedChannel: undefined },
  { yes: false, storedChannel: "stable" },
  { yes: false, storedChannel: undefined },
] as const)(
  "prepares a no-restart pin without startup status (%j)",
  async ({ yes, storedChannel }) => {
    const startupStatus = vi
      .spyOn(startupInstallStatus, "resolveStartupInstallStatus")
      .mockRejectedValue(new Error("startup Git status unavailable"));
    const sha = "a".repeat(40);
    prepareReply.mockResolvedValueOnce({
      status: "current",
      version: VERSION,
      pluginsChanged: false,
      restartRequired: false,
    });

    await runReleaseUpdateCli({
      json: true,
      restart: false,
      runningRoot: root,
      storedChannel,
      sha,
      yes,
    });

    expect(startupStatus).not.toHaveBeenCalled();
    expect(prepared).toEqual([
      expect.objectContaining({
        sha,
        channel: "stable",
        runningRoot: root,
        admittedInstallKind: "git",
      }),
    ]);
    expect(prepareReply).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
    expect(mutateConfig).not.toHaveBeenCalled();
    expect(confirmDowngrade).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  },
);

it.each(["failed", "unknown", "missing-git"] as const)(
  "refuses unsuccessful pin discovery (%s) before local fallback",
  async (mode) => {
    vi.spyOn(startupInstallStatus, "resolveStartupInstallStatus").mockResolvedValue({
      root,
      status: {
        root,
        installKind: mode === "unknown" ? "unknown" : "git",
        packageManager: "pnpm",
        ...(mode === "missing-git"
          ? {}
          : {
              git: {
                root,
                branch: null,
                tag: null,
                sha: null,
                upstream: null,
                ahead: null,
                behind: null,
                dirty: false,
                fetchOk: false,
              },
            }),
        ...(mode === "failed"
          ? { error: { status: "failed", message: "Git discovery unavailable" } }
          : {}),
      },
      installReceipt: null,
    });
    await expect(
      runReleaseUpdateCli({ json: true, restart: true, runningRoot: root, sha: "a".repeat(40) }),
    ).rejects.toMatchObject({
      reason: mode === "unknown" ? "installation-mismatch" : "git-target-lookup-failed",
    });
    expect(prepared).toEqual([]);
    expect(sent).toEqual([]);
    expect(createRun).not.toHaveBeenCalled();
    expect(mutateConfig).not.toHaveBeenCalled();
  },
);

it("retires shared-state custody before dispatching an update to the Gateway", async () => {
  const events: string[] = [];
  vi.spyOn(stateDatabaseCache, "releaseOpenClawStateDatabaseCustody").mockImplementation(
    async () => {
      expect(sent).toEqual([]);
      events.push("released");
    },
  );
  runsGet.push(() => ({
    run: { status: "succeeded", steps: [], after: {}, origin: {} },
  }));
  await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
  expect(events).toEqual(["released"]);
});

it("does not dispatch an update if shared-state custody cannot be released", async () => {
  vi.spyOn(stateDatabaseCache, "releaseOpenClawStateDatabaseCustody").mockRejectedValue(
    new Error("State custody could not be released"),
  );
  await expect(
    runReleaseUpdateCli({ json: true, restart: true, runningRoot: root }),
  ).rejects.toThrow("State custody could not be released");
  expect(sent).toEqual([]);
});

it.each([
  ["pending", true],
  ["pending", false],
  ["current", true],
  ["current", false],
] as const)(
  "retains the pre-preparation restart connection (%s, available=%s)",
  async (status, available) => {
    install.upstream = undefined;
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: available
          ? { mode: "local", port: 18789, auth: { mode: "token", token: "fixture-original" } }
          : { mode: "remote", remote: { url: "wss://gateway.example.invalid" } },
      }),
    );
    const capture = vi.spyOn(gatewayCall, "prepareLocalGatewayRestartConnection");
    prepareReply.mockImplementationOnce(async (params) => {
      expect(capture).toHaveBeenCalledOnce();
      await fs.writeFile(
        configPath,
        JSON.stringify({
          gateway: { mode: "local", port: 19876, auth: { mode: "token", token: "fixture-new" } },
        }),
      );
      clearConfigCache();
      clearRuntimeConfigSnapshot();
      return status === "pending"
        ? {
            status: "pending",
            record: createUpdateRunRecordFixture(params.runId, {
              status: "running",
              phase: "activating",
            }),
          }
        : { status: "current", version: VERSION, pluginsChanged: true, restartRequired: true };
    });
    if (available && status === "pending") {
      runsGet.push(() => ({ run: { status: "succeeded", phase: "finished" } }));
    }
    const update = runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      sha: "a".repeat(40),
    });
    if (!available && status === "current") {
      await expect(update).rejects.toThrow("no eligible local Gateway");
    } else {
      await update;
    }
    expect(capture).toHaveBeenCalledOnce();
    const restarts = sent.filter(
      (request) => (request as CallGatewayOptions).method === "gateway.restart.request",
    );
    expect(restarts).toHaveLength(available ? 1 : 0);
    if (available) {
      expect(restarts[0]).toMatchObject({
        localPortOverride: 18789,
        token: "fixture-original",
        skipImplicitAuth: true,
      });
    }
  },
);

it("does not capture restart credentials for a no-restart local pin", async () => {
  install.upstream = undefined;
  const capture = vi.spyOn(gatewayCall, "prepareLocalGatewayRestartConnection");
  await runReleaseUpdateCli({ json: true, restart: false, runningRoot: root, sha: "a".repeat(40) });
  expect(capture).not.toHaveBeenCalled();
});

it.each([false, true])(
  "returns the published trial record without reopening state (first switch: %s)",
  async (firstSwitch) => {
    const readRun = vi
      .spyOn(updateRunReader, "getUpdateRunAsync")
      .mockRejectedValue(new Error("old reader opened state after publication"));
    prepareReply.mockImplementationOnce(async (params) => {
      expect(createRun).toHaveBeenCalledOnce();
      expect(mutateConfig).not.toHaveBeenCalled();
      const record = createUpdateRunRecordFixture(params.runId, {
        status: "running",
        phase: "activating",
      });
      return { status: "pending", record };
    });
    await runReleaseUpdateCli({
      json: true,
      restart: false,
      runningRoot: root,
      ...(firstSwitch ? { channel: "dev" as const, firstDevSwitch: {} } : { sha: "a".repeat(40) }),
    });
    expect(prepared).toEqual([expect.objectContaining({ runId: gatewayRunId })]);
    expect(createRun).toHaveBeenCalledOnce();
    expect(mutateConfig).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(readRun).not.toHaveBeenCalled();
    expect(finishRun).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  },
);

it.each([
  { version: "2026.11.7-beta.1", expected: "beta", requested: undefined, stored: undefined },
  { version: null, expected: "dev", requested: undefined, stored: undefined },
  { version: "2026.11.7-beta.1", expected: "stable", requested: "stable", stored: undefined },
  { version: "2026.11.7-beta.1", expected: "stable", requested: undefined, stored: "stable" },
] as const)(
  "keeps the admitted root and serving facts for a local update ($version, $requested, $stored)",
  async ({ version, expected, requested, stored }) => {
    const servingRoot = path.join(home.home, "serving");
    await fs.mkdir(servingRoot);
    await runCommandWithTimeout(["git", "init", servingRoot], { timeoutMs: 10_000 });
    await runCommandWithTimeout(
      [
        "git",
        "-C",
        servingRoot,
        "-c",
        "user.name=OpenClaw Test",
        "-c",
        "user.email=test@openclaw.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "serving identity",
      ],
      { timeoutMs: 10_000 },
    );
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
      root: servingRoot,
      version,
    });
    await runReleaseUpdateCli({
      json: true,
      restart: false,
      runningRoot: root,
      channel: requested,
      storedChannel: stored,
    });
    expect(prepared).toEqual([
      expect.objectContaining({
        runningRoot: root,
        admittedInstallKind: "git",
        runningVersion: VERSION,
        channel: expected,
      }),
    ]);
    expect(installationIdentity.readGitUpdateInstallation).toHaveBeenCalledWith(
      root,
      undefined,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(createRun).toHaveBeenCalledWith(expect.objectContaining({ before: { version } }));
  },
);

it("preserves preparation and settlement failures", async () => {
  const preparationError = new Error("preparation failed");
  const settlementError = new Error("settlement failed");
  prepareReply.mockRejectedValueOnce(preparationError);
  finishRun.mockRejectedValueOnce(settlementError);
  await expect(
    runReleaseUpdateCli({ json: true, restart: false, runningRoot: root }),
  ).rejects.toMatchObject({ errors: [preparationError, settlementError] });
});

it("preserves preparation errors after recording the failed run", async () => {
  const error = new Error("preparation failed");
  prepareReply.mockRejectedValueOnce(error);
  await expect(runReleaseUpdateCli({ json: true, restart: false, runningRoot: root })).rejects.toBe(
    error,
  );
});

it("does not settle a run after preparation returns and projection fails", async () => {
  const error = new Error("projection failed");
  vi.spyOn(updateRunReader, "getUpdateRunAsync").mockRejectedValueOnce(error);
  prepareReply.mockResolvedValueOnce({
    status: "current",
    version: VERSION,
    pluginsChanged: false,
    restartRequired: false,
  });
  await expect(runReleaseUpdateCli({ json: true, restart: false, runningRoot: root })).rejects.toBe(
    error,
  );
  expect(finishRun).not.toHaveBeenCalled();
});

it("does not create a run when serving observation exhausts the deadline", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const started = Date.now();
  vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockImplementation(async () => {
    vi.setSystemTime(started + 100);
    return undefined;
  });
  await expect(
    runReleaseUpdateCli({ json: true, restart: false, runningRoot: root, timeoutMs: 50 }),
  ).rejects.toThrow("did not finish in time");
  expect(createRun).not.toHaveBeenCalled();
});

it.each(["inspection", "timeout", "rpc-fallback"] as const)(
  "preserves the saved channel when local admission fails (%s)",
  async (failure) => {
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(configPath, JSON.stringify({ update: { channel: "stable" } }));
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig.mockImplementation(actual.mutateConfigFileWithRetry);
    const error = new Error("installation inspection failed");
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockImplementation(async () => {
      if (failure === "timeout") {
        vi.setSystemTime(started + 100);
        return undefined;
      }
      throw error;
    });
    missingCredentials.enabled = failure === "rpc-fallback";
    await expect(
      runReleaseUpdateCli({
        json: true,
        restart: failure === "rpc-fallback",
        runningRoot: root,
        channel: "dev",
        storedChannel: "stable",
        timeoutMs: 50,
      }),
    ).rejects.toThrow(failure === "timeout" ? "did not finish in time" : error.message);
    expect(createRun).not.toHaveBeenCalled();
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe("stable");
  },
);

it.each(["timeout", "preparation"] as const)(
  "settles an admitted local run after %s failure",
  async (failure) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const started = Date.now();
    if (failure === "timeout") {
      createRun.mockImplementationOnce(async () => {
        vi.setSystemTime(started + 100);
        return { runId: gatewayRunId };
      });
    } else {
      prepareReply.mockRejectedValueOnce(new Error("preparation failed"));
    }
    await expect(
      runReleaseUpdateCli({ json: true, restart: false, runningRoot: root, timeoutMs: 50 }),
    ).rejects.toThrow(failure === "timeout" ? "did not finish in time" : "preparation failed");
    expect(finishRun).toHaveBeenCalledOnce();
    expect(finishRun).toHaveBeenCalledWith(
      gatewayRunId,
      expect.objectContaining({
        status: "failed",
        reason: failure === "timeout" ? "timeout" : "update-failed",
      }),
    );
  },
);

it.each(["identity", "before-dispatch", "after-dispatch", "superseded", "restore-failed"] as const)(
  "restores only a definite undispatched provisional channel (%s)",
  async (phase) => {
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(configPath, JSON.stringify({ update: { channel: "beta" } }));
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    const failure = new CommandProcessCleanupError();
    const restoreFailure = new Error("fixture channel restoration failed");
    let written = false;
    let competingBytes: string | undefined;
    mutateConfig.mockImplementation(async (params) => {
      if (written && phase === "restore-failed") {
        throw restoreFailure;
      }
      const result = await actual.mutateConfigFileWithRetry(params);
      if (!written) {
        written = true;
        if (phase === "superseded") {
          await actual.mutateConfigFileWithRetry({
            base: "source",
            afterWrite: { mode: "auto" },
            mutate: (next) => {
              next.update = { ...next.update, channel: "stable" };
            },
          });
          competingBytes = await fs.readFile(configPath, "utf8");
        }
      }
      return result;
    });
    const originalIdentity = installationIdentity.resolveUpdateInstallationIdentity;
    const identity = vi
      .spyOn(installationIdentity, "resolveUpdateInstallationIdentity")
      .mockImplementation(async (...args) => {
        if (written && phase !== "before-dispatch" && phase !== "after-dispatch") {
          throw failure;
        }
        return originalIdentity(...args);
      });
    const request = vi.spyOn(gatewayCall, "callGateway").mockImplementation(async (options) => {
      expect(options.method).toBe("update.run");
      if (phase === "after-dispatch") {
        options.assertDispatchCurrent?.();
      }
      throw failure;
    });
    const outcome = runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      channel: "dev",
      storedChannel: "stable",
    });
    if (phase === "restore-failed") {
      await expect(outcome).rejects.toMatchObject({
        errors: [failure, restoreFailure],
        cause: failure,
      });
    } else {
      await expect(outcome).rejects.toBe(failure);
    }
    expect(written).toBe(true);
    expect(identity).toHaveBeenCalledWith(root);
    expect(request).toHaveBeenCalledTimes(
      phase === "before-dispatch" || phase === "after-dispatch" ? 1 : 0,
    );
    expect(createRun).not.toHaveBeenCalled();
    expect(prepared).toEqual([]);
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe(
      phase === "after-dispatch" || phase === "restore-failed"
        ? "dev"
        : phase === "superseded"
          ? "stable"
          : "beta",
    );
    if (competingBytes) {
      expect(await fs.readFile(configPath, "utf8")).toBe(competingBytes);
    }
  },
);

it.each(["rpc-fallback", "refused", "identity-refused", "failed", "rolled-back"] as const)(
  "restores the actual pre-RPC channel after %s despite stale caller facts",
  async (outcome) => {
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(configPath, JSON.stringify({ update: { channel: "beta" } }));
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig.mockImplementation(actual.mutateConfigFileWithRetry);
    if (outcome === "rpc-fallback") {
      missingCredentials.enabled = true;
      vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockRejectedValue(
        new Error("lookup failed"),
      );
    } else if (outcome === "identity-refused") {
      identityRefusal.enabled = true;
    } else if (outcome !== "refused") {
      runsGet.push(() => ({ run: { status: outcome, phase: "finished" } }));
    }
    const json =
      outcome === "identity-refused"
        ? vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined)
        : undefined;
    const run = () =>
      runReleaseUpdateCli({
        json: true,
        restart: true,
        runningRoot: root,
        channel: "dev",
        storedChannel: "stable",
      });
    const update =
      outcome === "identity-refused" ? withUpdateAdmissionReporting({ json: true }, run) : run();
    if (outcome === "identity-refused") {
      await expect(update).rejects.toMatchObject({ code: 1 });
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ status: "error", reason: "git-target-lookup-failed" }),
      );
      expect(createRun).not.toHaveBeenCalled();
      expect(prepared).toEqual([]);
      expect(sent).toHaveLength(1);
    } else if (outcome === "rpc-fallback" || outcome === "refused") {
      await expect(update).rejects.toThrow(
        outcome === "rpc-fallback" ? "lookup failed" : "refused for the test",
      );
    } else {
      await update;
    }
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe("beta");
  },
);

it.each(["rpc-fallback", "refused", "failed", "rolled-back"] as const)(
  "preserves a newer channel edit after %s",
  async (outcome) => {
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(configPath, JSON.stringify({ update: { channel: "stable" } }));
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig
      .mockImplementation(actual.mutateConfigFileWithRetry)
      .mockImplementationOnce(async (params) => {
        const result = await actual.mutateConfigFileWithRetry(params);
        await actual.mutateConfigFileWithRetry({
          base: "source",
          afterWrite: { mode: "auto" },
          mutate: (next) => {
            next.update = { ...next.update, channel: "beta" };
          },
        });
        return result;
      });
    if (outcome === "rpc-fallback") {
      missingCredentials.enabled = true;
      vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockRejectedValue(
        new Error("lookup failed"),
      );
    } else if (outcome !== "refused") {
      runsGet.push(() => ({ run: { status: outcome, phase: "finished" } }));
    }
    const update = runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      channel: "dev",
      storedChannel: "stable",
    });
    if (outcome === "rpc-fallback" || outcome === "refused") {
      await expect(update).rejects.toThrow();
    } else {
      await update;
    }
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe("beta");
  },
);

it.each([
  { changed: false, json: true },
  { changed: true, json: true },
  { changed: true, json: false },
])(
  "continues a definite RPC fallback only while it owns the saved channel (changed=$changed, json=$json)",
  async ({ changed, json }) => {
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(configPath, JSON.stringify({ update: { channel: "stable" } }));
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig
      .mockImplementation(actual.mutateConfigFileWithRetry)
      .mockImplementationOnce(async (params) => {
        const result = await actual.mutateConfigFileWithRetry(params);
        if (changed) {
          await actual.mutateConfigFileWithRetry({
            base: "source",
            afterWrite: { mode: "auto" },
            mutate: (next) => {
              next.update = { ...next.update, channel: "beta" };
            },
          });
        }
        return result;
      });
    missingCredentials.enabled = true;
    prepareReply.mockResolvedValueOnce({
      status: "current",
      version: VERSION,
      pluginsChanged: false,
      restartRequired: false,
    });
    const update = runReleaseUpdateCli({
      json,
      restart: true,
      runningRoot: root,
      channel: "dev",
      storedChannel: "stable",
    });
    if (changed) {
      const error = await update.catch((failure: unknown) => failure);
      const message =
        "The update channel changed while contacting the Gateway. No local update was started. Retry openclaw update with the intended channel.";
      expect(error).toMatchObject({ message, humanOutput: message, machineOutput: message });
      expect(formatCliJsonFailure(error)).toMatchObject({
        ok: false,
        error: { type: "cli_error", message },
      });
      expect(createRun).not.toHaveBeenCalled();
      expect(prepared).toHaveLength(0);
    } else {
      await update;
      expect(prepared).toHaveLength(1);
    }
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe(
      changed ? "beta" : "stable",
    );
  },
);

it.each(["unavailable", "unconfirmed"] as const)(
  "reports a %s plugin-only restart without resettling the run",
  async (state) => {
    install.upstream = undefined;
    prepareReply.mockResolvedValueOnce({
      status: "current",
      version: VERSION,
      pluginsChanged: true,
      restartRequired: true,
    });
    if (state === "unavailable") {
      vi.spyOn(gatewayCall, "prepareLocalGatewayRestartConnection").mockResolvedValue(undefined);
    } else {
      restartReply.mockRejectedValueOnce(
        new GatewayCredentialsRequiredError({
          method: "gateway.restart.request",
          configPath: "/tmp/openclaw-test/openclaw.json",
        }),
      );
    }
    const error = await runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      sha: "a".repeat(40),
    }).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(Error);
    const failure = formatCliJsonFailure(error);
    expect(failure).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("Plugin maintenance completed") },
    });
    expect(failure.error.message).toContain(
      state === "unavailable" ? "no eligible local Gateway" : "could not be confirmed",
    );
    expect(finishRun).not.toHaveBeenCalled();
  },
);

it.each([undefined, "beta"] as const)(
  "restores the local mutation's actual prior channel after rollback (%s)",
  async (previous) => {
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(configPath, JSON.stringify({ update: { channel: previous } }));
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig.mockImplementation(actual.mutateConfigFileWithRetry);
    install.upstream = undefined;
    prepareReply.mockImplementationOnce(async () => {
      await actual.mutateConfigFileWithRetry({
        base: "source",
        afterWrite: { mode: "auto" },
        mutate: (next) => {
          next.update = { ...next.update, channel: "dev" };
        },
      });
      return {
        status: "pending",
        record: createUpdateRunRecordFixture(gatewayRunId, {
          status: "running",
          phase: "activating",
        }),
        channelChange: { previous, written: "dev" },
      };
    });
    runsGet.push(() => ({ run: { status: "rolled-back", phase: "finished" } }));
    await runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      sha: "a".repeat(40),
      channel: "dev",
      storedChannel: "stable",
    });
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe(previous);
  },
);

it("keeps a stable-tag checkout on stable when it updates without the Gateway", async () => {
  await runReleaseUpdateCli({ json: true, restart: false, runningRoot: root });
  expect(prepared).toEqual([expect.objectContaining({ channel: "stable" })]);
});

it("prepares this checkout itself instead of updating a remote Gateway", async () => {
  vi.stubEnv("OPENCLAW_GATEWAY_URL", "wss://remote.example.invalid");
  try {
    await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
    expect(sent).toEqual([]);
    expect(prepared).toEqual([expect.objectContaining({ runningRoot: root })]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps following the run while the restarting Gateway refuses connections", async () => {
  const { GatewayClientRequestError } = await import("../gateway/client.js");
  runsGet.push(
    () => {
      throw new GatewayClientRequestError({
        code: "UNAVAILABLE",
        retryable: true,
        message:
          "gateway rejected websocket upgrade (HTTP 503): Gateway websocket admission closed",
      });
    },
    () => ({
      run: {
        status: "succeeded",
        phase: "finished",
        steps: [],
        after: { version: "2.0.0" },
        origin: {},
      },
    }),
  );
  await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
  expect(process.exitCode).toBe(0);
});

registerReleaseUpdateGatewayTests(() => ({
  home,
  root,
  localRun,
  useWireGateway,
  createRun,
  prepared,
}));

it.each(["status", "restart"] as const)(
  "keeps the %s result when RPC cleanup settles after expiry",
  async (method) => {
    const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const deadline = Date.now() + 5_000;
    const record = createUpdateRunRecordFixture(gatewayRunId, { status: "succeeded" });
    if (method === "status") {
      runsGet.push(() => {
        vi.setSystemTime(deadline + 1);
        return { run: record };
      });
    } else {
      localRun.status = "running";
      localRun.phase = "activating";
      localRun.origin.releaseAdmission = {
        owner: "candidate",
        candidateVersion: VERSION,
        verdict: "admit",
        warnings: [],
      };
      restartReply.mockImplementationOnce(async () => {
        vi.setSystemTime(deadline + 1);
        return { ok: true };
      });
    }
    await runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      yes: true,
      tag: method === "restart" ? VERSION : undefined,
      timeoutMs: 5_000,
    });
    expect(json).toHaveBeenCalledWith(
      method === "status"
        ? record
        : expect.objectContaining({
            status: "running",
            phase: "activating",
            origin: localRun.origin,
          }),
    );
    expect(sent).toHaveLength(1);
    expect(process.exitCode).toBe(0);
  },
);

it("distinguishes completed plugin maintenance from an unconfirmed restart at expiry", async () => {
  const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const deadline = Date.now() + 5_000;
  prepareReply.mockImplementationOnce(async () => {
    vi.setSystemTime(deadline);
    return { status: "current", version: VERSION, pluginsChanged: true, restartRequired: true };
  });
  await expect(
    runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      yes: true,
      tag: VERSION,
      timeoutMs: 5_000,
    }),
  ).rejects.toThrow("Plugin maintenance completed, but the Gateway restart could not be confirmed");
  expect(sent).toEqual([]);
  expect(json).not.toHaveBeenCalled();
  expect(prepared).toHaveLength(1);
});

it("gives a short --timeout budget to the update request", async () => {
  await expect(
    runReleaseUpdateCli({ json: true, restart: true, runningRoot: root, timeoutMs: 5_000 }),
  ).rejects.toThrow("refused for the test");
  expect(sent).toEqual([{ timeoutMs: expect.any(Number) }]);
});

it("says the update is still running when the --timeout budget ends first", async () => {
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const deadline = Date.now() + 100;
  runsGet.push(() => {
    vi.setSystemTime(deadline);
    return { run: { status: "running", phase: "staging", steps: [], after: {}, origin: {} } };
  });
  await runReleaseUpdateCli({
    json: false,
    restart: true,
    runningRoot: root,
    timeoutMs: 100,
  });
  expect(error.mock.calls.map(([message]) => message)).toEqual([
    "The update did not finish in time. Run `openclaw update status` to see it.",
  ]);
  expect(process.exitCode).toBe(1);
});

it.each([true, false])(
  "reports activation expiry without changing JSON (json=%s)",
  async (json) => {
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const deadline = Date.now() + 5_000;
    runsGet.push(() => {
      vi.setSystemTime(deadline);
      return {
        run: {
          status: "running",
          phase: "activating",
          finishedAtMs: null,
          steps: [{ step: "notice:activating", status: "completed" }],
        },
      };
    });
    await runReleaseUpdateCli({ json, restart: true, runningRoot: root, timeoutMs: 5_000 });
    if (json) {
      expect(output).toHaveBeenCalledWith(
        expect.objectContaining({ status: "running", phase: "activating", finishedAtMs: null }),
      );
      expect(log).not.toHaveBeenCalled();
    } else {
      expect(log.mock.calls.map(([message]) => message)).toContain(
        "The CLI's update time limit ended, but the update is still switching to the new release and continues without the CLI. Run `openclaw update status` to see the result.",
      );
      expect(log.mock.calls.flat().join("\n")).not.toMatch(
        /notice:activating|starts the next time/,
      );
    }
    expect(process.exitCode).toBe(0);
  },
);

const nextStartScenarios = [
  "followed",
  "expired-before-restart",
  "restart-unconfirmed",
  "no-restart",
  "no-service",
] as const;
it.each(nextStartScenarios)(
  "reserves next-start guidance for --no-restart (%s)",
  async (scenario) => {
    const restart = scenario !== "no-restart";
    serviceInstalled.value = scenario !== "no-service";
    install.kind = "package";
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const deadline = Date.now() + 5_000;
    localRun.status = "running";
    localRun.phase = "activating";
    prepareReply.mockImplementationOnce(async () => {
      if (scenario === "expired-before-restart") {
        vi.setSystemTime(deadline);
      }
      return {
        status: "pending",
        record: createUpdateRunRecordFixture("run-cli", {
          ...localRun,
          after: { version: VERSION },
        }),
      };
    });
    if (scenario === "restart-unconfirmed" || scenario === "no-service") {
      restartReply.mockRejectedValueOnce(
        new GatewayCredentialsRequiredError({
          method: "gateway.restart.request",
          configPath: "/tmp/openclaw-package/openclaw.json",
        }),
      );
    }
    if (scenario === "followed") {
      runsGet.push(() => {
        vi.setSystemTime(deadline);
        return { run: { status: "running", phase: "activating", steps: [] } };
      });
    }
    await runReleaseUpdateCli({
      json: false,
      restart,
      runningRoot: "/tmp/openclaw-package",
      yes: true,
      tag: VERSION,
      timeoutMs: 5_000,
    });
    expect(
      log.mock.calls.flat().join("\n").includes("starts the next time the Gateway starts."),
    ).toBe(!restart);
    if (scenario === "no-service") {
      expect(log).toHaveBeenCalledWith(
        `OpenClaw ${VERSION} is prepared but not active: no Gateway service is installed. Start the Gateway with openclaw gateway run, or stop and rerun it if it is already running.`,
      );
    } else if (scenario === "expired-before-restart") {
      expect(log).toHaveBeenCalledWith(
        "The CLI's update time limit ended before requesting the Gateway restart; the update did not finish and the current version keeps serving. Run `openclaw update status` to see the result.",
      );
      expect(sent).toEqual([]);
    } else if (scenario === "restart-unconfirmed") {
      expect(log).toHaveBeenCalledWith(
        "The release is prepared, but the Gateway restart could not be confirmed. Run `openclaw update status` to see the result.",
      );
      expect(log.mock.calls.flat().join("\n")).not.toContain("continues without the CLI");
      expect(sent).toEqual([expect.objectContaining({ method: "gateway.restart.request" })]);
    } else if (restart) {
      expect(log).toHaveBeenCalledWith(expect.stringContaining("continues without the CLI"));
      expect(sent).toEqual([expect.objectContaining({ method: "gateway.restart.request" })]);
    }
    expect(process.exitCode).toBe(0);
  },
);

it.each(
  ([undefined, "stable"] as const).flatMap((storedChannel) =>
    (
      [
        "refused",
        "failed",
        "local-failed",
        "rolled-back",
        "succeeded",
        "skipped",
        "running",
        "unknown",
        "lost-observation",
        "consent-failed",
      ] as const
    ).map((outcome) => ({ storedChannel, outcome })),
  ),
)(
  "persists the correct channel after $outcome (previous=$storedChannel)",
  async ({ storedChannel, outcome }) => {
    install.kind = "package";
    await fs.rm(path.join(root, ".git"), { recursive: true });
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(
      configPath,
      JSON.stringify({ update: { channel: storedChannel, checkOnStart: false } }),
    );
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig.mockImplementation(actual.mutateConfigFileWithRetry);
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    if (outcome === "consent-failed") {
      capabilities.push(false, true);
      runsGet.push(() => ({ run: { status: "succeeded" } }));
    }
    if (outcome === "local-failed") {
      const reason = "database-schema-preflight";
      prepareReply.mockResolvedValueOnce({
        status: "failed",
        reason,
        message: "Target schema is older",
        record: createUpdateRunRecordFixture(gatewayRunId, { status: "failed", reason }),
      });
      vi.spyOn(updateRunReader, "getUpdateRunAsync").mockResolvedValueOnce(undefined);
    } else if (outcome !== "refused") {
      vi.useFakeTimers({ toFake: ["Date"] });
      const deadline = Date.now() + 5_000;
      runsGet.push(() => {
        vi.setSystemTime(deadline);
        if (outcome === "lost-observation") {
          throw new Error("The Gateway outcome is unavailable.");
        }
        return {
          run:
            outcome === "unknown"
              ? null
              : { status: outcome === "consent-failed" ? "failed" : outcome, phase: "staging" },
        };
      });
    }
    const update = runReleaseUpdateCli({
      json: true,
      restart: outcome !== "local-failed",
      runningRoot: root,
      channel: "beta",
      storedChannel,
      timeoutMs: 5_000,
      acceptCapabilities: outcome === "consent-failed",
    });
    if (outcome === "refused" || outcome === "lost-observation") {
      await expect(update).rejects.toThrow(
        outcome === "refused" ? "refused for the test" : "The Gateway outcome is unavailable.",
      );
    } else {
      await update;
    }
    if (outcome === "local-failed") {
      expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: gatewayRunId,
          status: "failed",
          reason: "database-schema-preflight",
        }),
      );
      expect(process.exitCode).toBe(1);
    }
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    const restore = ["refused", "failed", "local-failed", "rolled-back"].includes(outcome);
    expect(saved.update).toEqual({
      ...(restore ? storedChannel && { channel: storedChannel } : { channel: "beta" }),
      checkOnStart: false,
    });
  },
);

it.each(["refused", "failed"] as const)(
  "surfaces a config restore write failure after a known %s update",
  async (outcome) => {
    install.kind = "package";
    await fs.rm(path.join(root, ".git"), { recursive: true });
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig
      .mockImplementationOnce(actual.mutateConfigFileWithRetry)
      .mockRejectedValueOnce(new Error("Config storage is unavailable."));
    if (outcome === "failed") {
      runsGet.push(() => ({ run: { status: "failed" } }));
    }
    await expect(
      runReleaseUpdateCli({
        json: true,
        restart: true,
        runningRoot: root,
        channel: "beta",
        storedChannel: "stable",
      }),
    ).rejects.toThrow("Config storage is unavailable.");
  },
);

it.each([true, false])(
  "gates consent and checkout fields on the capability (%s)",
  async (supported) => {
    capabilities.push(supported);
    await expect(
      runReleaseUpdateCli({
        json: true,
        restart: true,
        runningRoot: root,
        acceptCapabilities: true,
      }),
    ).rejects.toThrow("refused for the test");
    expect(sent).toEqual([
      supported
        ? {
            checkout: { gitCommonDir: await fs.realpath(path.join(root, ".git")) },
            acceptCapabilities: true,
          }
        : {},
    ]);
  },
);

it("offers recovery before exiting a failed interactive tagged update", async () => {
  const reason = "database-schema-preflight";
  prepareReply.mockResolvedValueOnce({
    status: "failed",
    reason,
    message: reason,
    record: createUpdateRunRecordFixture(gatewayRunId, { status: "failed", reason }),
  });
  vi.spyOn(terminal, "isTerminalInteractive").mockReturnValue(true);
  vi.spyOn(prompts, "select").mockResolvedValueOnce("report").mockResolvedValue("dismiss");
  vi.spyOn(prompts, "confirm").mockResolvedValue(false);
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  await runReleaseUpdateCli({ json: false, restart: true, runningRoot: root, tag: VERSION });
  expect(log).toHaveBeenCalledWith(expect.stringContaining(`Reason code: ${reason}`));
  expect(process.exitCode).toBe(1);
});

it.each([undefined, "beta"] as const)(
  "preserves a one-off package tag with saved channel %s",
  async (storedChannel) => {
    install.kind = "package";
    await runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: "/tmp/openclaw-package",
      tag: "2026.11.6",
      storedChannel,
      acceptCapabilities: true,
    });
    expect(sent).toEqual([]);
    expect(prepared).toEqual([
      expect.objectContaining({
        runningRoot: "/tmp/openclaw-package",
        channel: storedChannel ?? "stable",
        tag: "2026.11.6",
        acceptCapabilities: true,
      }),
    ]);
  },
);

it("updates an older Gateway before applying capability consent through its replacement", async () => {
  capabilities.push(false, true);
  runsGet.push(
    () => ({ run: { status: "succeeded", phase: "finished", steps: [], after: {}, origin: {} } }),
    () => ({ run: { status: "skipped", phase: "finished", steps: [], after: {}, origin: {} } }),
  );
  await runReleaseUpdateCli({
    json: true,
    restart: true,
    runningRoot: root,
    acceptCapabilities: true,
  });
  expect(sent).toEqual([
    {},
    {
      checkout: { gitCommonDir: await fs.realpath(path.join(root, ".git")) },
      acceptCapabilities: true,
    },
  ]);
  expect(prepared).toEqual([]);
  expect(process.exitCode).toBe(0);
});

it("does not claim consent was applied when the replacement Gateway still lacks support", async () => {
  capabilities.push(false, false);
  runsGet.push(() => ({
    run: {
      status: "succeeded",
      phase: "finished",
      steps: [],
      after: {},
      origin: {
        nextAction: "Run `node /installation-a/openclaw.mjs update --accept-capabilities`.",
      },
    },
  }));
  await expect(
    runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      acceptCapabilities: true,
    }),
  ).rejects.toThrow(
    "Capability consent was not applied because the updated Gateway does not support it. Run `node /installation-a/openclaw.mjs update --accept-capabilities`.",
  );
  expect(sent).toEqual([{}]);
  expect(prepared).toEqual([]);
});

it("keeps a global package inside a Git prefix on the package update path", async () => {
  const pkg = path.join(root, "lib", "node_modules", "openclaw");
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(pkg, "package.json"), '{"name":"openclaw"}');
  expect(await installationIdentity.detectUpdateInstall(pkg)).toEqual({ kind: "package" });
  expect(await installationIdentity.resolveUpdateInstallationIdentity(pkg)).toEqual({
    packageRoot: await fs.realpath(pkg),
  });
});

it("refuses --no-restart from another checkout before preparation or creating a trial", async () => {
  const installed = path.join(home.home, "installation-a");
  await fs.mkdir(installed);
  await runCommandWithTimeout(["git", "init", installed], { timeoutMs: 10_000 });
  await fs.mkdir(resolvePrefix(), { recursive: true });
  await switchLink(installed);
  await expect(
    runReleaseUpdateCli({ json: true, restart: false, runningRoot: root }),
  ).rejects.toThrow(`Nothing changed. To update that installation, run:`);
  expect(await fs.realpath(path.join(resolvePrefix(), "openclaw"))).toBe(
    await fs.realpath(installed),
  );
  await expect(fs.stat(path.join(resolvePrefix(), "releases", ".trial"))).rejects.toThrow();
  expect(prepared).toEqual([]);
});

it("lets an accessible Gateway take over an opaque first-conversion owner", async () => {
  vi.spyOn(installationIdentity, "checkUpdateInstallationSlot").mockRejectedValueOnce(
    new installationIdentity.UnverifiedForegroundUpdateOwnerError(123),
  );
  runsGet.push(() => ({
    run: { status: "succeeded", phase: "finished", steps: [], after: {}, origin: {} },
  }));
  await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
  expect(sent).toEqual([{}]);
  expect(prepared).toEqual([]);
});

it.each([{ restart: false }, { restart: true, tag: "beta" }])(
  "refuses opaque foreground ownership when RPC cannot carry the update: %j",
  async (opts) => {
    vi.spyOn(installationIdentity, "checkUpdateInstallationSlot").mockRejectedValueOnce(
      new installationIdentity.UnverifiedForegroundUpdateOwnerError(123),
    );
    await expect(runReleaseUpdateCli({ json: true, runningRoot: root, ...opts })).rejects.toThrow(
      "operator access",
    );
    expect(sent).toEqual([]);
    expect(prepared).toEqual([]);
    expect(createRun).not.toHaveBeenCalled();
  },
);

it("restarts the local Gateway after preparing an explicit package tag and follows its outcome", async () => {
  install.kind = "package";
  localRun.status = "running";
  localRun.phase = "activating";
  const releaseAdmission = {
    owner: "candidate",
    candidateVersion: "2026.11.6",
    verdict: "admit",
    warnings: [{ code: "configured-plugin-path-unavailable", message: "Plugin path is absent" }],
  } satisfies NonNullable<UpdateRunRecord["origin"]["releaseAdmission"]>;
  localRun.origin.releaseAdmission = releaseAdmission;
  const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  runsGet.push(() => ({
    run: {
      runId: gatewayRunId,
      status: "succeeded",
      phase: "finished",
      steps: [],
      after: { version: "2026.11.6" },
      origin: {},
    },
  }));
  await runReleaseUpdateCli({
    json: true,
    restart: true,
    runningRoot: "/tmp/openclaw-package",
    tag: "2026.11.6",
  });
  expect(sent).toEqual([
    expect.objectContaining({
      method: "gateway.restart.request",
      params: { reason: "update.run" },
    }),
  ]);
  expect(process.exitCode).toBe(0);
  expect(json).toHaveBeenCalledWith(
    expect.objectContaining({
      status: "succeeded",
      after: { version: "2026.11.6" },
      origin: { releaseAdmission },
    }),
  );
});

it.each([
  { yes: false, decision: "confirmation-required", code: 1 },
  { yes: false, decision: "cancelled", code: 0 },
  { yes: true, decision: "confirmed", code: 0 },
] as const)(
  "requires downgrade consent before admission (yes=$yes, decision=$decision)",
  async ({ yes, decision, code }) => {
    install.kind = "package";
    packageTarget.version = "2000.1.1";
    confirmDowngrade.mockResolvedValueOnce(decision);
    const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    await runReleaseUpdateCli({
      json: true,
      restart: false,
      runningRoot: "/tmp/openclaw-package",
      channel: "beta",
      yes,
    });
    expect(process.exitCode).toBe(code);
    if (yes) {
      expect(confirmDowngrade).not.toHaveBeenCalled();
      expect(prepared).toHaveLength(1);
    } else {
      expect(createRun).not.toHaveBeenCalled();
      expect(mutateConfig).not.toHaveBeenCalled();
      expect(prepared).toEqual([]);
      expect(json).toHaveBeenCalledWith({
        status: "skipped",
        reason: decision === "cancelled" ? "cancelled" : "downgrade-confirmation-required",
      });
    }
  },
);

it("prepares locally when the local Gateway has no usable credentials", async () => {
  missingCredentials.enabled = true;
  install.kind = "package";
  await runReleaseUpdateCli({
    json: true,
    restart: true,
    runningRoot: root,
    yes: true,
  });
  expect(prepared).toEqual([expect.objectContaining({ runningRoot: root })]);
  expect(process.exitCode).toBe(0);
});

const newerBunPackage = {
  manager: "bun",
  version: "2026.11.10",
  target: true,
  pending: false,
} as const;

it.each([
  { manager: "npm", version: "2026.11.10", target: true, action: undefined, pending: false },
  { manager: "npm", version: "2026.11.7", target: false, action: undefined, pending: false },
  { manager: "npm", version: "2026.11.10", target: true, action: "restart", pending: false },
  { manager: "npm", version: "2026.11.10", target: false, action: "start", pending: true },
  { ...newerBunPackage, action: "restart", failedBuild: "different-build" },
  { ...newerBunPackage, action: undefined, failedBuild: "installed" },
  { manager: "bun", version: "2026.11.7", target: false, action: "restart", pending: false },
] as const)(
  "lets the resident update from $manager $version without an implicit downgrade ($action, pending=$pending)",
  async (scenario) => {
    const { manager, version, target, action, pending } = scenario;
    const npmPrefix = path.join(home.home, "npm");
    const globalDir =
      manager === "bun"
        ? path.join(home.home, ".bun", "install", "global")
        : path.join(npmPrefix, ...(process.platform === "win32" ? [] : ["lib"]));
    const frontend = path.join(globalDir, "node_modules", "openclaw");
    const npmBin = process.platform === "win32" ? npmPrefix : path.join(npmPrefix, "bin");
    const resident = path.join(resolvePrefix(), "releases", "resident", "openclaw");
    await fs.mkdir(frontend, { recursive: true });
    await fs.mkdir(resident, { recursive: true });
    await fs.mkdir(npmBin, { recursive: true });
    await fs.writeFile(path.join(npmBin, process.platform === "win32" ? "npm.cmd" : "npm"), "");
    await fs.writeFile(
      path.join(frontend, "package.json"),
      JSON.stringify({ name: "openclaw", version }),
    );
    await fs.writeFile(
      path.join(resident, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.11.8" }),
    );
    await switchLink(resident);
    const receipt = path.join(home.home, "resident-update.json");
    const launcher = await writeLauncher(resolvePrefix());
    await fs.mkdir(path.join(resident, "dist"));
    await fs.writeFile(
      path.join(resident, "dist", "entry.js"),
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(process.argv.slice(2))); if (process.argv.includes("--json")) console.log(JSON.stringify({status:"running",runId:"fixture",phase:"activating"}));`,
    );
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const failedBuild = "failedBuild" in scenario ? scenario.failedBuild : undefined;
    if (pending || failedBuild) {
      const trial = await createTrialPending({
        runId: "prepared-without-forwarding",
        target: "releases/prepared/openclaw",
        previous: resident,
        version,
        buildId: failedBuild,
      });
      if (failedBuild) {
        await fs.mkdir(path.join(frontend, "dist"));
        await fs.writeFile(path.join(frontend, "dist/build-info.json"), '{"buildId":"installed"}');
        await writeTrial({ ...trial, phase: "rolled-back" });
      }
    }
    if (failedBuild === "installed") {
      vi.spyOn(openclawRoot, "resolveOpenClawPackageRoot").mockResolvedValue(frontend);
      await tryAdoptInstalledPackageForGateway({ json: false, action: "restart" });
      await expect(
        fs.stat(receipt),
        "ordinary restart must leave the rolled-back build alone",
      ).rejects.toMatchObject({ code: "ENOENT" });
      await markForwarding(frontend, launcher, resolvePrefix());
      const failure = await waitForReleaseUpdateFailure();
      const retry = failure?.match(/Run (.+) to retry this build\./u)?.[1];
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(`Run ${retry} to retry this build.`),
      );
      const [command, ...args] = splitShellArgs(retry ?? "") ?? [];
      expect(command).toBe("openclaw");
      const entry = path.join(frontend, "openclaw.mjs");
      const forwarder = new URL("../../release-launcher-forward.mjs", import.meta.url).href;
      await fs.writeFile(
        entry,
        `import {forwardToReleaseLauncher} from ${JSON.stringify(forwarder)}; await forwardToReleaseLauncher(new URL("./", import.meta.url));`,
      );
      const forwarded = await runCommandWithTimeout([process.execPath, entry, ...args], {
        timeoutMs: 10_000,
      });
      expect(forwarded.code, forwarded.stderr).toBe(0);
      expect(JSON.parse(await fs.readFile(receipt, "utf8"))).toEqual([
        "update",
        "--tag",
        `file:${frontend}`,
      ]);
      return;
    }
    if (action) {
      vi.spyOn(openclawRoot, "resolveOpenClawPackageRoot").mockResolvedValue(frontend);
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      expect(await tryAdoptInstalledPackageForGateway({ json: true, action })).toBe(
        pending ? "prepared-without-forwarding" : undefined,
      );
      expect(stdout).not.toHaveBeenCalled();
      if (!target && !pending) {
        await expect(fs.stat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await fs.readFile(path.join(frontend, ".openclaw-launcher"), "utf8")).toBe(
          `${launcher}\n`,
        );
        return;
      }
    } else {
      await runReleaseUpdateCli({ json: false, restart: true, runningRoot: frontend });
    }
    if (pending) {
      await expect(fs.stat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(path.join(frontend, ".openclaw-launcher"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      return;
    }
    const args: string[] = JSON.parse(await fs.readFile(receipt, "utf8"));
    expect(args).toEqual([
      "update",
      ...(target ? ["--tag", `file:${frontend}`] : []),
      ...(action ? ["--json", "--no-restart"] : []),
    ]);
    expect(prepared).toEqual([]);
    expect(sent).toEqual([]);
    expect(process.exitCode).toBe(0);
    if (!target) {
      expect(log).toHaveBeenCalledWith(expect.stringContaining("It was not downgraded"));
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`openclaw update --tag ${version}`));
      expect(await fs.readFile(path.join(frontend, ".openclaw-launcher"), "utf8")).toBe(
        `${path.join(resolvePrefix(), "openclaw-launcher.mjs")}\n`,
      );
    }
  },
);

it.each([
  { phase: "committed", status: "succeeded", expected: undefined },
  {
    phase: "rolled-back",
    status: "rolled-back",
    expected: "Update failed: Candidate crashed after migration.",
  },
] as const)(
  "settles adopted $phase trials without opening the ledger or RPC",
  async ({ phase, status, expected }) => {
    const trial = await createTrialPending({
      runId: "adopted-run",
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: "2026.11.10",
    });
    await writeTrial({
      ...trial,
      phase,
      outcome: { status, reason: "Candidate crashed after migration.", at: Date.now() },
    });
    const readRun = vi.spyOn(updateRunReader, "getUpdateRunAsync");
    runsGet.push(() => {
      throw new Error("An adoption waiter must not call the Gateway");
    });
    expect(await waitForReleaseUpdateFailure()).toBe(expected);
    expect(readRun).not.toHaveBeenCalled();
    expect(runsGet).toHaveLength(1);
  },
);

it("reports when the sole prepared trial is no longer available", async () => {
  expect(await waitForReleaseUpdateFailure()).toBe(
    "The update trial is no longer available. Run `openclaw update status` to see the result.",
  );
});

it.each(["pending", "trial", "restoring"] as const)(
  "bounds an adopted restart waiting on a %s trial",
  async (phase) => {
    const trial = await createTrialPending({
      runId: "adopted-run",
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: "2026.11.10",
    });
    const now = Date.now();
    await writeTrial({ ...trial, phase, createdAt: now - TRIAL_BUDGET_MS - 1 });
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(now)
      .mockReturnValue(now + TRIAL_BUDGET_MS);
    expect(await waitForReleaseUpdateFailure()).toBe(
      "The update did not finish in time. Run `openclaw update status` to see it.",
    );
  },
);

it("waits for activation of an old pending trial instead of expiring its preparation clock", async () => {
  const trial = await createTrialPending({
    runId: "delayed-adoption",
    target: "releases/new/openclaw",
    previous: "releases/old/openclaw",
    version: "2026.11.10",
  });
  const readTrial = vi
    .spyOn(releaseStore, "readTrial")
    .mockResolvedValueOnce({ ...trial, createdAt: Date.now() - 2 * TRIAL_BUDGET_MS })
    .mockResolvedValue({ ...trial, phase: "committed" });
  expect(await waitForReleaseUpdateFailure()).toBeUndefined();
  expect(readTrial).toHaveBeenCalledTimes(2);
});

it("refuses failed local channel inference before recording or preparing an update", async () => {
  install.error = "incomplete Git response";
  await expect(
    runReleaseUpdateCli({ json: true, restart: false, runningRoot: root }),
  ).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
  expect(createRun).not.toHaveBeenCalled();
  expect(prepared).toEqual([]);
  expect(mutateConfig).not.toHaveBeenCalled();
});

it.each([
  { sha: "a".repeat(40), expected: "dev" },
  { gitTag: "v2026.12.1", expected: "stable" },
  { sha: "a".repeat(40), storedChannel: "stable" as const, expected: "stable" },
])(
  "uses admitted local pin policy when Git inference fails (%j)",
  async ({ expected, ...opts }) => {
    install.error = "incomplete Git response";
    await runReleaseUpdateCli({ ...opts, json: true, restart: false, runningRoot: root });
    expect(prepared).toEqual([expect.objectContaining({ channel: expected })]);
    expect(createRun).toHaveBeenCalledOnce();
  },
);

it.each(["package", "unknown"] as const)(
  "refuses local Git identity changing to %s before admission",
  async (kind) => {
    install.kind = kind;
    for (const target of [{}, { sha: "a".repeat(40) }, { storedChannel: "dev" as const }]) {
      await expect(
        runReleaseUpdateCli({
          json: true,
          restart: false,
          runningRoot: root,
          admittedInstallKind: "git",
          ...target,
        }),
      ).rejects.toMatchObject({ reason: "installation-mismatch" });
      expect(createRun).not.toHaveBeenCalled();
      expect(prepared).toEqual([]);
      expect(mutateConfig).not.toHaveBeenCalled();
    }
  },
);
