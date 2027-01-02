import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { bindCronJobAdmittedRun, resetCronActiveJobs } from "../cron/active-jobs.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { prepareCronRunAdmission } from "../cron/run-admission.js";
import { TEST_SCHEDULED_EXECUTION } from "../cron/scheduled-occurrence.test-support.js";
import { createCronCompletionDeliveryFence } from "../cron/service/delivery-attempt-fence.js";
import { markServiceCronJobActive } from "../cron/service/run-receipts.js";
import { createCronServiceState } from "../cron/service/state.js";
import {
  loadCronRows,
  loadedCronStoreFromRows,
  upsertCronJobRow,
} from "../cron/store/row-codec.js";
import {
  claimCronRunReceiptForTest,
  finishCronRunReceiptAsync,
} from "../cron/store/run-receipt-store.test-support.js";
import { buildCronExecOperationBinding } from "../gateway/operator-approval-standing-grants.js";
import {
  insertOperatorApproval,
  listCronStandingGrants,
  revokeCronStandingGrant,
  resolveOperatorApproval,
} from "../gateway/operator-approval-store.js";
import { createExecApprovalPresentation } from "../gateway/operator-approval-store.test-support.js";
import { registerCronRunExecSource } from "../infra/cron-run-exec-source.js";
import { resetDiagnosticEventsForTest } from "../infra/diagnostic-events.js";
import { readExecApprovalsSnapshot, updateExecApprovals } from "../infra/exec-approvals-store.js";
import * as workerAdmission from "../infra/sqlite-worker-operation-admission.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { captureEnv } from "../test-utils/env.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import * as cronGrant from "./bash-tools.exec-cron-grant.js";
import { runExecFixture } from "./bash-tools.exec-fixture.test-support.js";
import { processGatewayAllowlist } from "./bash-tools.exec-host-gateway.js";
import { bindHostExecShell, type GatewayShellBinding } from "./bash-tools.exec-host-spawn.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { createEnteredGate } from "./entered-gate.test-support.js";
import * as githubLaunch from "./github-exec-launch.js";
import { captureSecurityEvents } from "./test-helpers/security-events.js";

const commitExecAuthorizationMock = vi.hoisted(() =>
  vi.fn<typeof import("../infra/exec-approvals.js").commitExecAuthorizationLocked>(),
);
const approvalDecisionMock = vi.hoisted(() => vi.fn<() => Promise<string | undefined>>());
const allowlistSegment = vi.hoisted(() => ({ argv: ["echo", "ok"] }));
const callGatewayToolMock = vi.hoisted(() =>
  vi.fn(async (method: string) => {
    if (method === "exec.approval.request") {
      return { status: "accepted" };
    }
    if (method !== "exec.approval.waitDecision") {
      throw new Error(`Unexpected Gateway method: ${method}`);
    }
    const decision = await approvalDecisionMock();
    if (decision === undefined) {
      throw new Error("approval request failed");
    }
    return { decision };
  }),
);

vi.mock("../infra/exec-approvals.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/exec-approvals.js")>()),
  evaluateShellAllowlistWithAuthorization: ({ command }: { command: string }) => ({
    allowlistMatches: [],
    analysisOk: true,
    allowlistSatisfied: true,
    segments: [{ raw: command, resolution: null, argv: allowlistSegment.argv }],
    segmentAllowlistEntries: [{ pattern: "/usr/bin/echo", source: "allow-always" }],
    segmentSatisfiedBy: [],
  }),
  hasDurableExecApproval: () => false,
  hasExactCommandDurableExecApproval: () => false,
  buildEnforcedShellCommand: () => ({ ok: false, reason: "segment execution plan unavailable" }),
  requiresExecApproval: () => true,
  commitExecAuthorizationLocked: commitExecAuthorizationMock,
  resolveApprovalAuditTrustPath: () => null,
  resolveAllowAlwaysPatterns: () => [],
}));

vi.mock("./bash-tools.exec-host-shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bash-tools.exec-host-shared.js")>()),
  resolveExecHostApprovalContext: () => ({
    approvals: { allowlist: [], file: { version: 1, agents: {} } },
    hostSecurity: "allowlist",
    hostAsk: "on-miss",
    askFallback: "deny",
  }),
}));

// mock-isolation: Approval decisions use a synthetic RPC peer; no live Gateway is contacted.
vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: callGatewayToolMock,
  readGatewayCallOptions: () => ({}),
}));

const CRON_STORE_KEY = "/tmp/openclaw-exec-host-cron-store";
const grantCommand =
  process.platform === "win32"
    ? "Add-Content -Encoding utf8 -Path cron-native-effects.txt -Value cron-native-launch"
    : "printf 'cron-native-launch\\n' >> cron-native-effects.txt";
let environment: ReturnType<typeof captureEnv>;
let workdir: string;
let unregisterCronSource: (() => void) | undefined;
let runOwner: ReturnType<typeof prepareCronRunAdmission> | undefined;
let controller: AbortController;
const releases: Array<() => void> = [];

afterAll(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

beforeEach(() => {
  environment = captureEnv(["OPENCLAW_STATE_DIR"]);
  process.env.OPENCLAW_STATE_DIR = fs.realpathSync(
    grantTempDirs.make("openclaw-cron-grant-state-"),
  );
  workdir = fs.realpathSync(grantTempDirs.make("openclaw-cron-grant-cwd-"));
  if (process.platform !== "win32") {
    vi.stubEnv("SHELL", "/bin/sh");
  }
  resetGatewayWorkAdmission();
  resetDiagnosticEventsForTest();
  commitExecAuthorizationMock.mockReset();
  approvalDecisionMock.mockReset();
  callGatewayToolMock.mockClear();
  allowlistSegment.argv = ["echo", "ok"];
});

const grantTempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const release of releases.splice(0)) {
      release();
    }
    unregisterCronSource?.();
    unregisterCronSource = undefined;
    runOwner?.close();
    runOwner = undefined;
    resetCronActiveJobs();
    resetProcessRegistryForTests();
    for (const dir of grantTempDirs.dirs) {
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: dir }),
      );
    }
    closeOpenClawStateDatabaseForTest();
    environment.restore();
    resetGatewayWorkAdmission();
    vi.unstubAllEnvs();
    cleanup();
  }),
);

const databaseOptions = () => ({ env: { ...process.env } });
const replacePolicy = (defaults: { security?: "deny"; ask?: "always" }, mergeDefaults = true) => {
  const file = readExecApprovalsSnapshot().file;
  return updateExecApprovals({
    update: {
      kind: "replace",
      file: { ...file, defaults: mergeDefaults ? { ...file.defaults, ...defaults } : defaults },
    },
  });
};

function seedCronJobRow() {
  const database = openOpenClawStateDatabase(databaseOptions());
  const job = makeCronJob({
    agentId: "main",
    name: "Nightly backup",
    schedule: { kind: "cron", expr: "* * * * *", tz: "UTC" },
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "run the backup" },
  });
  upsertCronJobRow(database.db, CRON_STORE_KEY, job, 0);
  const loaded = loadedCronStoreFromRows(loadCronRows(database.db, CRON_STORE_KEY));
  const loadedJob = loaded.store.jobs.find((entry) => entry.id === "job-1");
  if (!loadedJob) {
    throw new Error("seeded cron job did not load back");
  }
  return loadedJob;
}

async function mintStandingGrant(
  revision: string,
  expiresAtMs: number | null,
  env?: Record<string, string>,
  command = grantCommand,
): Promise<void> {
  await insertOperatorApproval({
    approval: {
      id: "cron-approval-1",
      kind: "exec",
      presentation: createExecApprovalPresentation(command),
      source: {
        agentId: "main",
        sessionKey: "agent:main:cron:job-1",
        sessionId: "session-1",
        runId: "cron-run-0",
        toolName: "exec",
      },
      runtimeEpoch: "epoch-1",
      createdAtMs: Date.now() - 500,
      expiresAtMs: Date.now() + 60_000,
    },
    databaseOptions: databaseOptions(),
  });
  const resolved = await resolveOperatorApproval({
    id: "cron-approval-1",
    decision: "allow-always",
    resolver: { kind: "device", id: "reviewer-1" },
    databaseOptions: databaseOptions(),
    standingGrant: {
      kind: "cron",
      agentId: "main",
      cronJobId: "job-1",
      jobConfigRevision: revision,
      operationBinding: buildCronExecOperationBinding({
        command,
        cwd: workdir,
        env,
      }),
      expiresAtMs,
    },
  });
  expect(resolved.outcome).toBe("resolved");
}

const readGrantUseCounts = async () =>
  (await listCronStandingGrants()).map((grant) => grant.useCount);

async function prepareCronRun(
  mintGrant = true,
  expiresAtMs: number | null = null,
  env?: Record<string, string>,
  command = grantCommand,
) {
  const job = seedCronJobRow();
  const revision = resolveCronJobConfigRevision(job);
  const receipt = claimCronRunReceiptForTest(CRON_STORE_KEY, job, Date.now());
  const state = createCronServiceState({
    scheduler: createTestGatewayScheduler(),
    storePath: CRON_STORE_KEY,
    cronEnabled: true,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(),
  });
  const marker = markServiceCronJobActive(job, receipt);
  controller = new AbortController();
  runOwner = prepareCronRunAdmission({
    scheduledExecution: TEST_SCHEDULED_EXECUTION,
    cfg: {},
    agentId: "main",
    runId: "cron-run-1",
    jobId: job.id,
    sessionKey: "agent:main:cron:job-1",
    deliveryAttemptFence: createCronCompletionDeliveryFence({
      state,
      job,
      handle: receipt,
      activeJobMarker: marker,
      signal: controller.signal,
    }),
  });
  bindCronJobAdmittedRun(
    marker,
    await runOwner.preparedRunAdmission.admit("embedded"),
    controller.signal,
  );
  if (mintGrant) {
    await mintStandingGrant(revision, expiresAtMs, env, command);
  }
  unregisterCronSource = registerCronRunExecSource("cron-run-1", {
    agentId: "main",
    jobId: "job-1",
    jobConfigRevision: revision,
    jobName: "Nightly backup",
    standingGrantAuthority: runOwner.standingGrantAuthority,
  });
  return { job, receipt };
}

async function runCron(
  command = grantCommand,
  shellBinding?: GatewayShellBinding,
  signal = controller.signal,
) {
  const result = await processGatewayAllowlist({
    shellBinding,
    env: process.env as Record<string, string>,
    pty: false,
    defaultTimeoutSec: 30,
    security: "allowlist",
    safeBins: new Set(),
    safeBinProfiles: {},
    warnings: [],
    approvalRunningNoticeMs: 0,
    maxOutput: 1000,
    pendingMaxOutput: 1000,
    command,
    workdir,
    agentId: "main",
    runId: "cron-run-1",
    ask: "on-miss",
    signal,
  });
  if (result.releaseSpawn) {
    releases.push(result.releaseSpawn);
  }
  return result;
}

async function runNativeCron(approval: Awaited<ReturnType<typeof runCron>>) {
  const scopeKey = `cron-native:${workdir}`;
  const closeScope = getProcessSupervisor().acquireScopeCleanup(scopeKey, {
    processTree: "owned-only",
  });
  try {
    const run = await runExecFixture({
      command: grantCommand,
      execCommand: approval.execCommandOverride ?? grantCommand,
      workdir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: workdir,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      },
      timeoutSec: 10,
      scopeKey,
      startupSignal: controller.signal,
      beforeSpawn: approval.revalidateBeforeExecution,
      assertCurrent: approval.assertCurrent,
      initiateSpawn: approval.initiateSpawn,
      releaseSpawn: approval.releaseSpawn,
    });
    return await run.promise;
  } finally {
    await closeScope();
  }
}

function readNativeEffects() {
  return fs
    .readFileSync(path.join(workdir, "cron-native-effects.txt"), "utf8")
    .replace(/^\uFEFF/, "")
    .trim();
}
async function expectNoNativeEffects(uses: number) {
  expect(fs.existsSync(path.join(workdir, "cron-native-effects.txt"))).toBe(false);
  expect(await readGrantUseCounts()).toEqual([uses]);
}
function expectApproved(result: Awaited<ReturnType<typeof runCron>>) {
  expect(result.pendingResult).toBeUndefined();
  expect(result.deniedResult).toBeUndefined();
  expect(result.revalidateBeforeExecution).toBeDefined();
}
async function expectNativeDenied(execution: ReturnType<typeof runNativeCron>, reason: string) {
  await expect(execution).rejects.toMatchObject({
    message: "exec denied by final preflight",
    result: {
      details: { status: "failed" },
      content: [expect.objectContaining({ text: expect.stringContaining(reason) })],
    },
  });
}

it("executes a cron occurrence via a standing grant without prompting", async () => {
  await prepareCronRun();
  const security = captureSecurityEvents();
  const sql = observeMainThreadSql();
  sql.calibrate();
  let result: Awaited<ReturnType<typeof runCron>>;
  try {
    result = await runCron();
    expectApproved(result);
    expect(callGatewayToolMock).not.toHaveBeenCalled();
    await expect(result.revalidateBeforeExecution?.()).resolves.toBeUndefined();
    sql.expectIdle();
  } finally {
    sql.restore();
    security.stop();
  }
  await expect(runNativeCron(result)).resolves.toMatchObject({
    status: "completed",
    exitCode: 0,
  });
  expect(readNativeEffects()).toBe("cron-native-launch");
  await expect(runNativeCron(result)).rejects.toThrow("exec denied by final preflight");
  expect(readNativeEffects()).toBe("cron-native-launch");
  expect(JSON.stringify(security.events)).toContain("standing-grant");
  expect(await readGrantUseCounts()).toEqual([1]);
});

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
  "keeps a standing grant for a login-shell script running without a prompt",
  async () => {
    vi.stubEnv("BASH_ENV", undefined);
    vi.stubEnv("ENV", undefined);
    const command = "/bin/bash -lc ./report.sh";
    fs.writeFileSync(path.join(workdir, "report.sh"), "#!/bin/sh\necho report\n", {
      mode: 0o755,
    });
    allowlistSegment.argv = ["/bin/bash", "-lc", "./report.sh"];
    await prepareCronRun(true, null, undefined, command);
    const result = await runCron(command);
    expectApproved(result);
    expect(callGatewayToolMock).not.toHaveBeenCalled();
    await expect(result.revalidateBeforeExecution?.()).resolves.toBeUndefined();
    expect(await readGrantUseCounts()).toEqual([1]);
  },
);

it.each(["pre-scratch", "11.10 scratch", "11.10 explicit env"] as const)(
  "uses a %s standing grant through the exec tool without prompting",
  async (binding) => {
    const scratch = path.join(workdir, ".openclaw", "tmp");
    const requestedEnv =
      binding === "11.10 explicit env"
        ? { TMPDIR: path.join(workdir, "requested-tmp"), CUSTOM: "approved" }
        : undefined;
    await prepareCronRun(
      true,
      null,
      binding === "pre-scratch"
        ? undefined
        : { TMPDIR: scratch, TMP: scratch, TEMP: scratch, ...requestedEnv },
    );
    const [originalGrant] = await listCronStandingGrants();
    const tool = createExecTool({
      agentId: "main",
      runId: "cron-run-1",
      cwd: workdir,
      host: "gateway",
      security: "allowlist",
      ask: "on-miss",
      notifyOnExit: false,
    });
    const result = await tool.execute(
      "cron-scratch",
      { command: grantCommand, env: requestedEnv, awaitResults: true },
      controller.signal,
    );
    expect(callGatewayToolMock).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
    expect(readNativeEffects()).toBe("cron-native-launch");
    expect(await listCronStandingGrants()).toEqual([
      expect.objectContaining({
        grantId: originalGrant!.grantId,
        operationBinding: originalGrant!.operationBinding,
        useCount: 1,
      }),
    ]);

    await tool.execute(
      "cron-changed-env",
      { command: grantCommand, env: { ...requestedEnv, CUSTOM: "changed" }, awaitResults: true },
      controller.signal,
    );
    expect(callGatewayToolMock).toHaveBeenCalled();
    expect(readNativeEffects()).toBe("cron-native-launch");
    expect(await readGrantUseCounts()).toEqual([1]);

    callGatewayToolMock.mockClear();
    await revokeCronStandingGrant({ grantId: originalGrant!.grantId, revokedBy: "operator" });
    await tool.execute(
      "cron-revoked",
      { command: grantCommand, env: requestedEnv, awaitResults: true },
      controller.signal,
    );
    expect(callGatewayToolMock).toHaveBeenCalled();
    expect(readNativeEffects()).toBe("cron-native-launch");
    expect(await readGrantUseCounts()).toEqual([1]);
  },
);

it.each(["revoked grant", "finished receipt", "replacement receipt"] as const)(
  "prevents native I/O after consult with a %s",
  async (invalidation) => {
    const { job, receipt } = await prepareCronRun();
    const security = captureSecurityEvents();
    const result = await runCron();
    expectApproved(result);
    if (invalidation === "revoked grant") {
      const [grant] = await listCronStandingGrants();
      await revokeCronStandingGrant({ grantId: grant!.grantId, revokedBy: "operator" });
    } else {
      await finishCronRunReceiptAsync({
        handle: receipt,
        status: "ok",
        finishedAtMs: Date.now(),
      });
      if (invalidation === "replacement receipt") {
        const successor = claimCronRunReceiptForTest(CRON_STORE_KEY, job, Date.now());
        expect(successor.receiptId).not.toBe(receipt.receiptId);
      }
    }
    await expectNativeDenied(runNativeCron(result), "standing grant no longer valid");
    security.stop();
    await expectNoNativeEffects(0);
    expect(JSON.stringify(security.events)).toContain("standing-grant-invalidated");
  },
);

it.each([
  "revoke",
  "cancel",
  "fallback",
  "policy deny",
  "policy ask",
  "expiry",
  "native throw",
] as const)(
  "settles one consumed use when %s intervenes before native initiation",
  async (intervention) => {
    const expiresAtMs = 4_000_000_000_000;
    await prepareCronRun(true, intervention === "expiry" ? expiresAtMs : null);
    const [grant] = await listCronStandingGrants();
    const result = await runCron();
    await expect(result.revalidateBeforeExecution?.()).resolves.toBeUndefined();
    const order: string[] = [];
    const launch = vi.fn(() => {
      order.push("launch");
      if (intervention === "native throw") {
        throw new Error("synthetic native launch failure");
      }
    });
    if (intervention === "revoke") {
      await revokeCronStandingGrant({ grantId: grant!.grantId, revokedBy: "operator" });
      order.push("revoked");
    } else if (intervention === "cancel") {
      controller.abort();
    } else if (intervention === "policy deny" || intervention === "policy ask") {
      await replacePolicy(
        intervention === "policy deny" ? { security: "deny" } : { ask: "always" },
      );
    } else if (intervention === "fallback") {
      result.releaseSpawn?.("retry");
      await expect(result.revalidateBeforeExecution?.()).resolves.toBeUndefined();
    }
    if (intervention === "expiry") {
      const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAtMs);
      try {
        expect(() => result.initiateSpawn?.(launch)).toThrow();
        expect(launch).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    } else if (intervention === "native throw") {
      expect(() => result.initiateSpawn?.(launch)).toThrow("synthetic native launch failure");
      expect(launch).toHaveBeenCalledOnce();
      expect((await result.revalidateBeforeExecution?.())?.details.status).toBe("failed");
    } else if (intervention.startsWith("policy")) {
      await expect(runNativeCron(result)).rejects.toThrow("exec denied by final preflight");
      expect(fs.existsSync(path.join(workdir, "cron-native-effects.txt"))).toBe(false);
    } else if (intervention === "cancel") {
      expect(() => result.initiateSpawn?.(launch)).toThrow();
      expect(launch).not.toHaveBeenCalled();
    } else {
      result.initiateSpawn?.(launch);
      expect(launch).toHaveBeenCalledOnce();
    }
    if (intervention === "revoke") {
      expect(order).toEqual(["revoked", "launch"]);
    }
    expect(await readGrantUseCounts()).toEqual([1]);
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["before consumption", "after consumption", "on PTY fallback", "to a symlink loop"])(
  "preserves standing grant usage when the shell changes %s",
  async (when) => {
    await prepareCronRun();
    const fallback = when === "on PTY fallback";
    const loop = when === "to a symlink loop";
    if (fallback) {
      await expect(runNativeCron(await runCron())).resolves.toMatchObject({ status: "completed" });
      fs.unlinkSync(path.join(workdir, "cron-native-effects.txt"));
    }
    const initial = await listCronStandingGrants();
    const uses = fallback ? 1 : 0;
    expect(initial).toMatchObject([
      { useCount: uses, lastUsedAtMs: fallback ? expect.any(Number) : null },
    ]);
    const shell = path.join(workdir, "sh");
    const install = () =>
      fs.writeFileSync(shell, '#!/bin/sh\nexec /bin/sh "$@"\n', { flag: "wx", mode: 0o700 });
    install();
    vi.stubEnv("SHELL", shell);
    const supervisor = getProcessSupervisor();
    const spawn = supervisor.spawn.bind(supervisor);
    using launches = vi.spyOn(supervisor, "spawn");
    if (fallback) {
      launches.mockRejectedValueOnce(new Error("PTY unavailable"));
    } else if (loop) {
      launches.mockImplementationOnce((input) => {
        fs.renameSync(shell, shell + ".old");
        fs.symlinkSync(shell, shell);
        return spawn(input);
      });
    }
    const prepare = cronGrant.prepareCronStandingGrantConsumption;
    const delayed = vi
      .spyOn(cronGrant, "prepareCronStandingGrantConsumption")
      .mockImplementationOnce(async (...args) => {
        const prepared = await prepare(...args);
        if (!prepared) {
          return prepared;
        }
        return {
          ...prepared,
          async consume(...input: Parameters<typeof prepared.consume>) {
            if (loop || (fallback && !launches.mock.calls.length)) {
              return prepared.consume(...input);
            }
            const result =
              when === "after consumption" ? await prepared.consume(...input) : undefined;
            fs.renameSync(shell, shell + ".old");
            install();
            return result ?? prepared.consume(...input);
          },
        };
      });
    try {
      const tool = createExecTool({
        agentId: "main",
        runId: "cron-run-1",
        cwd: workdir,
        host: "gateway",
        security: "allowlist",
        ask: "on-miss",
        notifyOnExit: false,
      });
      const result = await tool.execute(
        "late",
        { command: grantCommand, awaitResults: true, pty: fallback },
        controller.signal,
      );
      if (fallback) {
        expect(launches.mock.calls.map(([input]) => input.mode)).toEqual(["pty"]);
      }
      expect(fs.existsSync(shell + ".old")).toBe(true);
      expect(result.details.status).toBe("failed");
      expect(await listCronStandingGrants()).toEqual(initial);
      await expectNoNativeEffects(uses);
      fs.renameSync(shell + ".old", shell);
      const retry = await tool.execute(
        "restored",
        { command: grantCommand, awaitResults: true },
        controller.signal,
      );
      expect(retry.details.status).toBe("completed");
      expect(readNativeEffects()).toBe("cron-native-launch");
      expect(await readGrantUseCounts()).toEqual([uses + 1]);
    } finally {
      delayed.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "restores the standing grant only for a shell refusal before durable submission",
  async () => {
    await prepareCronRun();
    const shell = path.join(workdir, "sh");
    fs.writeFileSync(shell, '#!/bin/sh\nexec /bin/sh "$@"\n', { flag: "wx", mode: 0o700 });
    vi.stubEnv("SHELL", shell);
    const { initializeDurableProcesses, disposeDurableProcesses } =
      await import("./bash-process-durable.js");
    const { runDurableControlCommand } = await import("./bash-process-durable-supervisor.js");
    const manager =
      process.platform === "darwin"
        ? (await import("./bash-process-launchd.js")).launchdDurableSupervisor
        : (await import("./bash-process-systemd.js")).systemdDurableSupervisor;
    using host = vi.spyOn(manager, "requireHost").mockResolvedValue(undefined);
    using cleanup = vi.spyOn(manager, "cleanup").mockResolvedValue(true);
    using read = vi.spyOn(manager, "read").mockResolvedValue({ state: "missing" });
    using launches = vi.spyOn(manager, "launch").mockImplementation(async (input) => {
      fs.renameSync(shell, shell + ".old");
      await runDurableControlCommand(
        [process.execPath, "-e", ""],
        { assertCurrent: input.assertCurrent, initiateSpawn: input.initiateSpawn },
        () => new Error("unknown submission"),
      );
      throw new Error("unexpected submission");
    });
    await initializeDurableProcesses();
    try {
      const tool = createExecTool({
        agentId: "main",
        sessionKey: "agent:main:cron:job-1",
        runId: "cron-run-1",
        cwd: workdir,
        host: "gateway",
        security: "allowlist",
        ask: "on-miss",
        notifyOnExit: false,
      });
      const execute = () =>
        tool.execute("scheduled", { command: grantCommand, background: true }, controller.signal);
      const before = await listCronStandingGrants();
      const refused = await execute();
      expect(launches).toHaveBeenCalledOnce();
      expect(await listCronStandingGrants()).toEqual(before);
      expect(refused.details).toMatchObject({
        status: "failed",
        aggregated: expect.stringMatching(/shell.*retry/i),
      });
      expect(cleanup).toHaveBeenCalledOnce();
      fs.renameSync(shell + ".old", shell);
      const { GatewayShellError } = await import("./workspace-write-scope.js");
      launches.mockImplementationOnce(async ({ initiateSpawn }) => {
        if (!initiateSpawn) {
          throw new Error("Missing scheduled launch");
        }
        initiateSpawn(() => undefined);
        throw GatewayShellError.changed();
      });
      const submitted = await execute();
      if (submitted.details.status !== "running") {
        throw new Error("expected an unconfirmed background process");
      }
      const { getSession, waitForExecSession } = await import("./bash-process-registry.js");
      const pending = getSession(submitted.details.sessionId);
      if (pending) {
        await pending.durable?.observe();
        await waitForExecSession(pending);
      }
      expect(await readGrantUseCounts()).toEqual([1]);
      expect(read).toHaveBeenCalled();
      expect(host).toHaveBeenCalledTimes(2);
    } finally {
      await disposeDurableProcesses();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "cancels a queued use while the preceding shell is still being verified",
  async () => {
    vi.stubEnv("SHELL", "/bin/sh");
    await prepareCronRun();
    const shell = await bindHostExecShell({ command: grantCommand, workdir, env: {} });
    const first = await runCron(grantCommand, shell);
    const cancel = new AbortController();
    const queued = await runCron(grantCommand, shell, cancel.signal);
    const next = await runCron(grantCommand, shell);
    await expect(first.revalidateBeforeExecution?.()).resolves.toBeUndefined();
    const verification = createDeferredCore<boolean>();
    const settlement = first.initiateSpawn?.(() => first.settleShell?.(verification.promise));
    const cancelled = vi.fn();
    const admitted = vi.fn();
    const pending = queued.revalidateBeforeExecution?.();
    const following = next.revalidateBeforeExecution?.();
    void pending?.then(cancelled);
    void following?.then(admitted);
    try {
      await expectNoNativeEffects(1);
      cancel.abort();
      await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
      expect((await pending)?.details.status).toBe("failed");
      expect(admitted).not.toHaveBeenCalled();
      await expectNoNativeEffects(1);
    } finally {
      verification.resolve(true);
      await settlement;
    }
    await expect(following).resolves.toBeUndefined();
    await expectNoNativeEffects(1);
  },
);

it.skipIf(process.platform === "win32").each(["setup", "delivery"])(
  "releases the scheduled grant before command exit on watch %s failure",
  async (failure) => {
    vi.stubEnv("OPENCLAW_SERVICE_MARKER", "test");
    vi.stubEnv("SHELL", "/bin/sh");
    const command = "echo running > started; until test -e release; do sleep 0.1; done";
    await prepareCronRun(true, null, undefined, command);
    const request = {
      command,
      env: { HOME: workdir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      workdir,
    };
    const shellBinding = await bindHostExecShell(request);
    const first = await runCron(command, shellBinding);
    const next = await runCron(command, shellBinding);
    expectApproved(first);
    expectApproved(next);
    const watch = fs.watch.bind(fs);
    using unavailable = vi.spyOn(fs, "watch");
    unavailable.mockImplementationOnce((dir) => {
      if (failure === "setup") {
        throw new Error("watch unavailable");
      }
      const watcher = watch(dir);
      queueMicrotask(() => watcher.emit("error", new Error("watch failed")));
      return watcher;
    });
    const execution = await runExecFixture({
      ...request,
      shellBinding,
      timeoutSec: 15,
      beforeSpawn: first.revalidateBeforeExecution,
      assertCurrent: first.assertCurrent,
      releaseSpawn: first.releaseSpawn,
      settleShell: first.settleShell,
      initiateSpawn: first.initiateSpawn,
    });
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(workdir, "started"))).toBe(true), {
        timeout: 5000,
      });
      const settled = vi.fn();
      void next.revalidateBeforeExecution?.().then(settled);
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(undefined));
      expect(await readGrantUseCounts()).toEqual([2]);
      await next.settleShell?.(true);
      expect(await readGrantUseCounts()).toEqual([1]);
    } finally {
      fs.writeFileSync(path.join(workdir, "release"), "");
      expect((await execution.promise).exitCode).toBe(0);
    }
    expect(await readGrantUseCounts()).toEqual([1]);
  },
);

it.skipIf(process.platform === "win32").each(["service", "GitHub", "GitHub PTY"])(
  "counts a scheduled %s command only when the final shell is accepted",
  async (mode) => {
    const shell = path.join(workdir, "sh");
    const profile = mode === "service" ? undefined : path.join(workdir, "profile");
    if (profile) {
      fs.mkdirSync(profile, { mode: 0o700 });
      fs.writeFileSync(path.join(profile, "hosts.yml"), "github.com:\n  oauth_token: synthetic\n", {
        mode: 0o600,
      });
    } else {
      vi.stubEnv("OPENCLAW_SERVICE_MARKER", "test");
    }
    fs.writeFileSync(shell, '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o700 });
    vi.stubEnv("SHELL", shell);
    const command =
      (profile ? 'test "$GH_TOKEN" = synthetic && ' : "") +
      'echo ran >> effects; echo "The Gateway shell changed" >&2; exit 1';
    await prepareCronRun(true, null, undefined, command);
    const request = {
      command,
      env: { HOME: workdir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      workdir,
      githubProfileDir: profile,
      usePty: mode === "GitHub PTY",
    };
    const run = async (change: "metadata" | "replace" | "retry") => {
      const shellBinding = await bindHostExecShell(request);
      const approval = await runCron(command, shellBinding);
      const initiate = approval.initiateSpawn;
      if (!initiate) {
        throw new Error("Missing scheduled launch");
      }
      const execution = await runExecFixture({
        ...request,
        shellBinding,
        timeoutSec: 15,
        beforeSpawn: async () => {
          if (change === "metadata") {
            fs.chmodSync(shell, 0o750);
          }
          return approval.revalidateBeforeExecution?.();
        },
        assertCurrent: approval.assertCurrent,
        releaseSpawn: approval.releaseSpawn,
        settleShell: approval.settleShell,
        initiateSpawn: (launch, settlement) =>
          initiate(() => {
            if (change !== "replace") {
              return launch();
            }
            const replaceShell = () => {
              fs.renameSync(shell, shell + ".old");
              fs.writeFileSync(shell, "#!/bin/sh\necho changed >> effects\n", { mode: 0o700 });
            };
            if (!profile) {
              expect(settlement).toBeDefined();
              replaceShell();
              return launch();
            }
            const started = launch();
            replaceShell();
            return started;
          }, settlement),
      });
      return await execution.promise;
    };
    const effects = path.join(workdir, "effects");
    expect((await run("metadata")).exitCode).toBe(1);
    expect(fs.readFileSync(effects, "utf8").trim()).toBe("ran");
    const initial = await listCronStandingGrants();
    expect(initial).toMatchObject([{ useCount: 1, lastUsedAtMs: expect.any(Number) }]);
    fs.unlinkSync(effects);
    if (mode === "GitHub") {
      const build = githubLaunch.buildGitHubExecLaunchArgv;
      using verifier = vi.spyOn(githubLaunch, "buildGitHubExecLaunchArgv");
      verifier.mockImplementation((...args) => {
        const runtime = process.execPath;
        try {
          process.execPath = path.join(workdir, "unavailable");
          return build(...args);
        } finally {
          process.execPath = runtime;
        }
      });
      const unavailable = await run("retry");
      expect(unavailable.exitCode).toBe(1);
      expect(unavailable.aggregated).toContain("Gateway shell changed or could not be verified");
      expect(fs.existsSync(effects)).toBe(false);
      expect(await listCronStandingGrants()).toEqual(initial);
    }
    const refused = await run("replace");
    expect(refused.exitCode).toBe(1);
    expect(refused.aggregated).toContain("Gateway shell changed or could not be verified");
    expect(fs.existsSync(effects)).toBe(false);
    expect(await listCronStandingGrants()).toEqual(initial);
    fs.renameSync(shell + ".old", shell);
    expect((await run("retry")).exitCode).toBe(1);
    expect(fs.readFileSync(effects, "utf8").trim()).toBe("ran");
    expect(await readGrantUseCounts()).toEqual([2]);
  },
);

it("denies native execution when a committed grant expires before its consume reply returns", async ({
  signal,
}) => {
  const expiresAtMs = 4_000_000_000_000;
  await prepareCronRun(true, expiresAtMs);
  const replyGate = createEnteredGate();
  const prepare = cronGrant.prepareCronStandingGrantConsumption;
  const delayedReply = vi
    .spyOn(cronGrant, "prepareCronStandingGrantConsumption")
    .mockImplementation(async (...args) => {
      const prepared = await prepare(...args);
      if (!prepared) {
        return prepared;
      }
      return {
        ...prepared,
        async consume(...input: Parameters<typeof prepared.consume>) {
          const result = await prepared.consume(...input);
          await replyGate.hold();
          return result;
        },
      };
    });
  const security = captureSecurityEvents();
  const approved = () =>
    security.events.filter((event) => event.reason?.startsWith("standing-grant grant="));
  const clock = vi.spyOn(Date, "now");
  let execution: ReturnType<typeof runNativeCron> | undefined;
  try {
    execution = runNativeCron(await runCron());
    await replyGate.waitForEntry(execution, "Exec missed the consume reply gate", signal);
    expect(await readGrantUseCounts()).toEqual([1]);
    expect(approved()).toEqual([]);
    clock.mockReturnValue(expiresAtMs);
    replyGate.release();
    await expectNativeDenied(execution, "standing grant no longer valid (expired)");
    await expect(execution).rejects.toMatchObject({
      result: { content: [{ type: "text" }], details: { code: "SYSTEM_RUN_DENIED" } },
    });
    expect(approved()).toEqual([]);
    await expectNoNativeEffects(1);
  } finally {
    replyGate.release();
    await Promise.allSettled([execution]);
    clock.mockRestore();
    security.stop();
    delayedReply.mockRestore();
  }
});

it("refuses policy tightening until a consumed remote launch acknowledges initiation", async () => {
  await prepareCronRun();
  const result = await runCron();
  await expect(result.revalidateBeforeExecution?.()).resolves.toBeUndefined();
  const acknowledgement = createDeferredCore();
  try {
    const launch = vi.fn();
    result.initiateSpawn?.(launch, acknowledgement.promise);
    expect(launch).toHaveBeenCalledOnce();
    result.releaseSpawn?.();
    await expect(replacePolicy({ security: "deny" }, false)).rejects.toThrow(
      "native launch acknowledgement is pending",
    );
    acknowledgement.resolve();
    await acknowledgement.promise;
    await expect(replacePolicy({ security: "deny" }, false)).resolves.not.toBeNull();
    expect(await readGrantUseCounts()).toEqual([1]);
  } finally {
    acknowledgement.resolve();
    result.releaseSpawn?.();
  }
});

it("reports expiry on first consume without counting a use or allowing launch", async () => {
  const expiresAtMs = 4_000_000_000_000;
  await prepareCronRun(true, expiresAtMs);
  const result = await runCron();
  expectApproved(result);

  const store = await import("../gateway/operator-approval-store.js");
  const consume = store.consumeCronStandingGrant;
  const firstConsume = vi
    .spyOn(store, "consumeCronStandingGrant")
    .mockImplementationOnce((context, input, assertCurrent) =>
      consume(context, { ...input, nowMs: expiresAtMs }, assertCurrent),
    );
  try {
    expect(await result.revalidateBeforeExecution?.()).toMatchObject({
      details: { status: "failed", code: "SYSTEM_RUN_DENIED" },
      content: [
        { type: "text", text: expect.stringContaining("standing grant no longer valid (expired)") },
      ],
    });
  } finally {
    firstConsume.mockRestore();
  }
  const launch = vi.fn();
  expect(() => result.initiateSpawn?.(launch)).toThrow();
  expect(launch).not.toHaveBeenCalled();
  expect(await readGrantUseCounts()).toEqual([0]);
});

it("reports expiry when the grant owner receives a committed use at its expiry time", async () => {
  const expiresAtMs = 4_000_000_000_000;
  await prepareCronRun(true, expiresAtMs);
  const result = await runCron();
  const clock = vi.spyOn(Date, "now");
  const observe = workerAdmission.observeSqliteWorkerCommittedFacts;
  const publication = vi
    .spyOn(workerAdmission, "observeSqliteWorkerCommittedFacts")
    .mockImplementation((admission, observer) =>
      observe(admission, (receipt) => {
        observer(receipt);
        clock.mockReturnValue(expiresAtMs);
      }),
    );
  try {
    expect(await result.revalidateBeforeExecution?.()).toMatchObject({
      details: { status: "failed", code: "SYSTEM_RUN_DENIED" },
      content: [
        { type: "text", text: expect.stringContaining("standing grant no longer valid (expired)") },
      ],
    });
  } finally {
    publication.mockRestore();
    clock.mockRestore();
  }
  const launch = vi.fn();
  expect(() => result.initiateSpawn?.(launch)).toThrow();
  expect(launch).not.toHaveBeenCalled();
  expect((await result.revalidateBeforeExecution?.())?.details.status).toBe("failed");
  expect(await readGrantUseCounts()).toEqual([1]);
});

it("reports expiry when retrying preflight with an already counted grant", async () => {
  const expiresAtMs = 4_000_000_000_000;
  await prepareCronRun(true, expiresAtMs);
  const result = await runCron();
  await expect(result.revalidateBeforeExecution?.()).resolves.toBeUndefined();
  expect(await readGrantUseCounts()).toEqual([1]);
  result.releaseSpawn?.("retry");

  const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAtMs);
  try {
    expect(await result.revalidateBeforeExecution?.()).toMatchObject({
      details: { status: "failed", code: "SYSTEM_RUN_DENIED" },
      content: [
        { type: "text", text: expect.stringContaining("standing grant no longer valid (expired)") },
      ],
    });
  } finally {
    clock.mockRestore();
  }

  const launch = vi.fn();
  expect(() => result.initiateSpawn?.(launch)).toThrow();
  expect(launch).not.toHaveBeenCalled();
  expect((await result.revalidateBeforeExecution?.())?.details.status).toBe("failed");
  expect(await readGrantUseCounts()).toEqual([1]);
});

it("never launches or reconsumes after an unknown committed-use publication", async () => {
  await prepareCronRun();
  const result = await runCron();
  const observe = workerAdmission.observeSqliteWorkerCommittedFacts;
  const publication = vi
    .spyOn(workerAdmission, "observeSqliteWorkerCommittedFacts")
    .mockImplementation((admission, observer) =>
      observe(admission, (receipt) => {
        observer(receipt);
        throw new Error("synthetic consume publication loss");
      }),
    );
  try {
    const denied = await result.revalidateBeforeExecution?.();
    expect(denied?.details.status).toBe("failed");
    expect(denied?.details).not.toHaveProperty("code");
  } finally {
    publication.mockRestore();
  }
  expect((await result.revalidateBeforeExecution?.())?.details.status).toBe("failed");
  const launch = vi.fn();
  expect(() => result.initiateSpawn?.(launch)).toThrow();
  expect(launch).not.toHaveBeenCalled();
  expect(await readGrantUseCounts()).toEqual([1]);
});

it("skips the JSON allowlist digest when a cron allow-always resolves", async () => {
  await prepareCronRun(false);
  approvalDecisionMock.mockResolvedValue("allow-always");
  const committed = createDeferredCore();
  commitExecAuthorizationMock.mockImplementationOnce(async () => {
    committed.resolve();
    return () => {};
  });
  const result = await runCron();
  expect(result.pendingResult).toBeUndefined();
  expect(result.deniedResult).toBeUndefined();
  await committed.promise;
  expect(commitExecAuthorizationMock).toHaveBeenCalledOnce();
  expect(commitExecAuthorizationMock.mock.calls[0]?.[0].allowAlwaysDecision).toBeUndefined();
});
