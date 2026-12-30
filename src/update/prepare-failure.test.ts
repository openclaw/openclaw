import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { withinTest } from "../../test/helpers/promise.js";
import * as updateShared from "../cli/update-cli/shared.js";
import { resolveServiceManagerEnv } from "../daemon/service-process-env.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import * as serviceFiles from "../daemon/systemd-service-files.js";
import * as gatewayLockPayload from "../infra/gateway-lock-payload.js";
import { resolveNodeNpm } from "../infra/node-npm.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { pkgQueryResult } from "../infra/update-freebsd-pkg-ownership.test-support.js";
import { resolveUpdateInstallRoot } from "../infra/update-install-root.js";
import * as macosGit from "../infra/update-macos-git.js";
import {
  prepareManagedHandoffLeaseStore,
  resolveManagedUpdateLeaseDatabasePath,
  type ManagedHandoffLease,
} from "../infra/update-managed-service-handoff-lease.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import * as updateWrites from "../infra/update-run-write.async.js";
import * as processExec from "../process/exec.js";
import {
  withArtifactPreservingStateReads,
  withOpenClawStateDatabaseReadSnapshot,
} from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { createCommandResult } from "../test-utils/process-result.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { VERSION } from "../version.js";
import * as serviceConversion from "./convert-service.js";
import * as installationIdentity from "./installation-identity.js";
import { checkUpdateInstallationSlot } from "./installation-identity.js";
import * as preparePreflight from "./preflight.js";
import * as gitBuild from "./prepare-git.js";
import { bin, executable, node, repository, root } from "./prepare.test-support.js";
import * as releaseCommands from "./release-commands.js";
import { prepareUpdate } from "./run.js";
import { createTrialPending, readTrial, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as updateStore from "./store.js";
import * as targets from "./target.js";

const exec = promisify(execFile);

it.each([
  { configured: undefined, expected: 179_750 },
  { configured: 2_500, expected: 2_500 },
  { configured: 200_000, expected: 179_750 },
])(
  "limits the Git target lookup to $expected ms during preparation",
  async ({ configured, expected }) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const sha = "a".repeat(40);
    const start = Date.now();
    const slot = vi.spyOn(installationIdentity, "checkUpdateInstallationSlot").mockResolvedValue();
    vi.spyOn(Date, "now").mockImplementation(() => start + (slot.mock.calls.length ? 250 : 0));
    const git = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockRejectedValue(new Error("fixture lookup"));
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const result = await prepareUpdate({
        runId: run.runId,
        runningRoot: root,
        runningVersion: VERSION,
        channel: "dev",
        sha,
        gitPin: { ref: sha, yes: true, json: false },
        timeoutMs: 180_000,
        env: { ...process.env, OPENCLAW_TIMEOUTS: JSON.stringify({ "update.target": configured }) },
      });
      expect(result).toMatchObject({
        status: "failed",
        reason: "no-target",
        message: expect.stringContaining("fixture lookup"),
      });
      expect(git).toHaveBeenCalledWith(
        ["git", "--no-lazy-fetch", "version"],
        expect.objectContaining({ timeoutMs: expected }),
      );
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);

it.each([
  { configured: undefined, timeoutMs: undefined, gitMs: 10_000, npmMs: 10_000 },
  { configured: 0, timeoutMs: undefined, gitMs: 10_000, npmMs: 10_000 },
  { configured: 800, timeoutMs: undefined, gitMs: 800, npmMs: 800 },
  { configured: 24_000, timeoutMs: undefined, gitMs: 24_000, npmMs: 24_000 },
  { configured: 24_000, timeoutMs: 6_000, gitMs: 6_000, npmMs: 5_750 },
  { configured: 18_000, prepareMs: 8_000, timeoutMs: undefined, gitMs: 8_000, npmMs: 7_750 },
  { configured: 27_000, prepareMs: 3_600_000, timeoutMs: undefined, gitMs: 27_000, npmMs: 27_000 },
  { configured: 1_500, prepareMs: 800, timeoutMs: 6_000, gitMs: 1_500, npmMs: 1_500 },
])(
  "uses the tool probe budget (setting=$configured, remaining=$npmMs ms) and refuses before staging when npm is missing",
  async ({ configured, prepareMs, timeoutMs, gitMs, npmMs }) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({
        "update.tool-probe": prepareMs === undefined ? configured : 900,
        "update.prepare-deadline": prepareMs === undefined ? undefined : 2_000,
      }),
    );
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const runningRoot = path.join(root, "package");
    await fs.mkdir(runningRoot);
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      vi.stubEnv("PATH", bin);
      const { command } = resolveNodeNpm(node, process.env);
      const npm = path.join("~", path.relative(root, command));
      const lock = vi.spyOn(updateStore, "acquireUpdateLock");
      const gitProbe = vi.spyOn(macosGit, "describeUnavailableMacosSystemGit");
      const commands = vi.spyOn(processExec, "runCommandWithTimeout");
      const start = Date.now();
      vi.spyOn(Date, "now").mockImplementation(
        () => start + (gitProbe.mock.calls.length ? 250 : 0),
      );
      const outcome = await prepareUpdate({
        timeoutMs,
        env:
          prepareMs === undefined
            ? undefined
            : {
                ...process.env,
                OPENCLAW_TIMEOUTS: JSON.stringify({
                  "update.tool-probe": configured,
                  "update.prepare-deadline": prepareMs,
                }),
              },
        runId: run.runId,
        runningRoot,
        runningVersion: VERSION,
        channel: "stable",
        tag: path.join(root, "target.tgz"),
        node,
      });
      expect(outcome).toMatchObject({ status: "failed", reason: "missing-tool" });
      expect(lock).toHaveBeenCalledWith(
        { runId: run.runId, deadlineMs: timeoutMs ?? prepareMs ?? 2_700_000 },
        expect.any(String),
      );
      expect(gitProbe).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ timeoutMs: gitMs }),
      );
      expect(commands).toHaveBeenCalledWith(
        [command, "--version"],
        expect.objectContaining({ timeoutMs: npmMs, killProcessTree: true }),
      );
      const record = await getUpdateRunAsync(run.runId);
      const diagnostic = record?.steps.find((step) => step.step === "outcome")?.detail;
      expect(record?.origin.nextAction).toContain(npm);
      expect(record?.origin.nextAction).toContain("Install npm");
      expect(diagnostic).toContain(`${npm} --version`);
      expect(diagnostic).toContain("ENOENT");
      expect(record?.steps.some((step) => step.step === "staging")).toBe(false);
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);

it.each([
  { stopped: true, reason: "interrupted", next: "Update interrupted." },
  { stopped: false, reason: "package-install-failed", next: "could not be built" },
])("reports a failed package download as $reason", async ({ stopped, reason, next }) => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const runningRoot = path.join(root, "global-package");
  await fs.mkdir(runningRoot);
  await fs.writeFile(path.join(runningRoot, "package.json"), '{"version":"2026.11.20"}');
  await executable(
    "npm",
    'if (process.argv.includes("--version")) console.log("11.0.0"); else process.exit(1);',
  );
  vi.spyOn(targets, "resolveTarget").mockResolvedValue({
    kind: "package",
    version: "2026.11.21",
    spec: "openclaw@2026.11.21",
    engines: {},
  });
  const controller = new AbortController();
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "api" });
    const outcome = await prepareUpdate({
      runId: run.runId,
      runningRoot,
      runningVersion: "2026.11.20",
      channel: "stable",
      node,
      signal: controller.signal,
      onProgress: (record) => {
        if (stopped && record.steps.some((step) => step.step === "prepare:pack")) {
          controller.abort();
        }
      },
    });
    expect(outcome).toMatchObject({ status: "failed", reason });
    const record = await getUpdateRunAsync(run.runId);
    expect(record).toMatchObject({ status: "failed", reason });
    expect(record?.origin.nextAction).toContain(next);
    expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it.each([
  { configured: undefined, remaining: 50_000, repairMs: 30_000 },
  { configured: 900, remaining: 50_000, repairMs: 900 },
  { configured: 90_000, remaining: 750, repairMs: 750 },
  { configured: 90_000, remaining: 0, repairMs: null },
])(
  "keeps Git worktree repair within the remaining $remaining ms and cleans up independently",
  async ({ configured, remaining, repairMs }) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "update.run": configured }));
    const checkout = path.join(root, "checkout");
    await fs.mkdir(checkout);
    vi.spyOn(updateShared, "assertGlobalUpdateOwner").mockResolvedValue();
    vi.spyOn(installationIdentity, "detectUpdateInstall").mockResolvedValue({
      kind: "git",
      checkout,
    });
    vi.spyOn(preparePreflight, "checkGatewayReleasePin").mockResolvedValue(undefined);
    vi.spyOn(preparePreflight, "preflight").mockResolvedValue({ ok: true });
    vi.spyOn(targets, "resolveTarget").mockResolvedValue({
      kind: "git",
      checkout,
      sha: "a".repeat(40),
      version: "2026.11.21",
    });
    vi.spyOn(targets, "gitTargetIsCurrent").mockResolvedValue(false);
    vi.spyOn(targets, "gitTargetSupportsReleaseUpdates").mockResolvedValue(true);
    vi.spyOn(gitBuild, "prepareGit").mockImplementation(async ({ staging }) => {
      const releaseRoot = path.join(staging, "openclaw");
      await fs.mkdir(releaseRoot);
      return { ok: true, releaseRoot, version: "2026.11.21" };
    });
    vi.spyOn(releaseCommands, "runCheckRelease").mockResolvedValue({
      ok: true,
      reason: "",
      detail: "",
    });
    const commands = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockImplementation(async (argv) =>
        createCommandResult({ code: argv.includes("repair") ? 1 : 0 }),
      );
    const timeoutMs = 60_000;
    const start = Date.now();
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const publish = updateStore.publishStaging;
    vi.spyOn(updateStore, "publishStaging").mockImplementation(async (...args) => {
      const published = await publish(...args);
      now = start + timeoutMs - remaining;
      return published;
    });
    try {
      openOpenClawStateDatabase({ env: process.env });
      const { runId } = await createUpdateRunAsync({ trigger: "cli" });
      const result = await prepareUpdate({
        runId,
        runningRoot: checkout,
        runningVersion: "2026.11.20",
        channel: "dev",
        timeoutMs,
      });
      expect(result).toMatchObject({
        status: "failed",
        reason: repairMs === null ? "timeout" : "release-registration-failed",
      });
      const repairs = commands.mock.calls.filter(([argv]) => argv.includes("repair"));
      expect(repairs.map(([, options]) => options)).toEqual(
        repairMs === null ? [] : [expect.objectContaining({ timeoutMs: repairMs })],
      );
      expect(commands).toHaveBeenCalledWith(
        expect.arrayContaining(["worktree", "remove"]),
        expect.objectContaining({ timeoutMs: configured ?? 30_000, killProcessTree: true }),
      );
      expect(await readTrial()).toBeNull();
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);

it("removes a published package when staging its service fails", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { source } = await repository(false, ">=1", true);
  const runningRoot = path.join(root, "global-package");
  await fs.mkdir(runningRoot);
  await fs.writeFile(path.join(runningRoot, "package.json"), '{"version":"2026.11.20"}');
  await fs.mkdir(path.join(source, "dist"));
  for (const name of ["check-release", "gateway-trial"]) {
    await fs.writeFile(path.join(source, "dist", `${name}-fixture.mjs`), "");
  }
  await fs.symlink(requireNodeTool("npm"), path.join(bin, "npm"));
  vi.spyOn(targets, "resolveTarget").mockResolvedValue({
    kind: "package",
    version: "2026.11.21",
    spec: source,
    engines: {},
  });
  vi.spyOn(serviceConversion, "stageReleaseService").mockImplementation(async () => {
    const entries = await fs.readdir(path.join(resolvePrefix(), "releases"));
    expect(entries.filter((entry) => entry !== ".update.lock")).toHaveLength(1);
    throw new Error("fixture service staging failed");
  });
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await prepareUpdate({
      runId: run.runId,
      runningRoot,
      runningVersion: "2026.11.20",
      channel: "stable",
      node,
    });
    const record = await getUpdateRunAsync(run.runId);
    expect(record).toMatchObject({ status: "failed", phase: "finished", reason: "update-failed" });
    expect(record?.steps.find((step) => step.step === "outcome")?.detail).toContain(
      "fixture service staging failed",
    );
    expect(outcome).toEqual({
      status: "failed",
      reason: "update-failed",
      message: "The update failed. No new version was activated.",
      record,
    });
    expect(serviceConversion.stageReleaseService).toHaveBeenCalledOnce();
    expect(await readTrial()).toBeNull();
    expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it("keeps a published release when the pending trial write reports a post-publication error", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { checkout } = await repository(false, ">=1", true);
  const createPending = updateStore.createTrialPending;
  vi.spyOn(updateStore, "createTrialPending").mockImplementation(async (...args) => {
    await createPending(...args);
    throw Object.assign(new Error("fixture trial directory sync failed"), { code: "EIO" });
  });
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "update-failed" });
    const trial = await readTrial();
    expect(trial).toMatchObject({ runId: run.runId, phase: "pending" });
    const release = await fs.realpath(path.resolve(resolvePrefix(), trial!.target));
    expect(await fs.stat(path.join(release, "package.json"))).toBeDefined();
    expect(
      (await exec("git", ["-C", checkout, "worktree", "list", "--porcelain"])).stdout,
    ).toContain(`worktree ${release}\n`);
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it.each(["refused", "remaining", "exhausted"])(
  "discards a %s Git candidate without leaking its registration or touching another worktree",
  async (budget) => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const bounded = budget !== "refused";
    const target = await repository(
      false,
      ">=1",
      bounded ? true : { ok: false, reason: "fixture release refusal", surfaces: [] },
    );
    const git = (...args: string[]) => exec("git", ["-C", target.checkout, ...args]);
    const started = path.join(root, "release-check-started");
    if (bounded) {
      const entry = path.join(target.checkout, "openclaw.mjs");
      await fs.writeFile(
        entry,
        (await fs.readFile(entry, "utf8")).replace(
          "if (process.argv.includes('check-release')) {",
          "if (process.argv.includes('check-release')) {" +
            `fs.writeFileSync(${JSON.stringify(started)}, 'started');` +
            "await new Promise(resolve => setTimeout(resolve, 4000));",
        ),
      );
      await git("add", "openclaw.mjs");
      await git(
        "-c",
        "user.name=Prepare Fixture",
        "-c",
        "user.email=prepare@example.invalid",
        "commit",
        "-m",
        "delay candidate check",
      );
      await git("push", "origin", "HEAD:main");
    }
    const unrelated = path.join(root, "unrelated");
    await git("worktree", "add", "--detach", unrelated, target.sha);
    const before = (await git("worktree", "list", "--porcelain")).stdout;
    const registrations = path.join(target.checkout, ".git", "worktrees");
    const beforeRegistrations = (await fs.readdir(registrations)).toSorted();
    const beforeManifest = await fs.readFile(path.join(unrelated, "package.json"), "utf8");
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const timeoutMs = 10_000;
      const began = Date.now();
      if (bounded) {
        const recordPhase = updateWrites.recordUpdateRunPhaseAsync;
        let paused = false;
        vi.spyOn(updateWrites, "recordUpdateRunPhaseAsync").mockImplementation(
          async (id, phase, ...rest) => {
            const result = await recordPhase(id, phase, ...rest);
            if (!paused && id === run.runId && phase === "validating") {
              paused = true;
              const remainingMs = budget === "remaining" ? 2_000 : -100;
              await new Promise((resolve) => {
                setTimeout(resolve, Math.max(0, began + timeoutMs - remainingMs - Date.now()));
              });
            }
            return result;
          },
        );
      }
      const outcome = await prepareUpdate({
        runId: run.runId,
        runningRoot: target.checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
        ...(bounded ? { timeoutMs } : {}),
      });
      if (budget === "remaining") {
        expect(await fs.readFile(started, "utf8")).toBe("started");
      } else if (budget === "exhausted") {
        await expect(fs.readFile(started, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(outcome).toMatchObject({
        status: "failed",
        reason: "release-check-failed",
        ...(bounded ? { message: expect.stringContaining("timed out") } : {}),
      });
      expect(await getUpdateRunAsync(run.runId)).toMatchObject({
        status: "failed",
        phase: "finished",
        reason: "release-check-failed",
        steps: expect.arrayContaining([
          expect.objectContaining({ step: "prepare:build", status: "completed" }),
          ...(bounded
            ? []
            : [expect.objectContaining({ step: "candidate-release-check", status: "failed" })]),
        ]),
      });
      expect(await readTrial()).toBeNull();
      expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
      expect((await git("worktree", "list", "--porcelain")).stdout).toBe(before);
      expect((await fs.readdir(registrations)).toSorted()).toEqual(beforeRegistrations);
      expect(await fs.readFile(path.join(unrelated, "package.json"), "utf8")).toBe(beforeManifest);
      expect((await git("status", "--porcelain")).stdout).toBe("");
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
  30_000,
);

it.each(["normal", "bare"])(
  "records the cause of a long %s preparation exception",
  async (header) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const token = "sk-abcdefghijklmnopqrstuv";
      const error = new Error(`preparation lock failed; Authorization: Bearer ${token}`);
      error.stack = `${header === "bare" ? "Error" : `Error: ${error.message}`}\n    at acquirePreparationLock\n${"    at prepareCaller\n".repeat(100)}`;
      vi.spyOn(fs, "mkdir").mockRejectedValueOnce(error);
      expect(
        await prepareUpdate({
          runId: run.runId,
          runningRoot: root,
          runningVersion: VERSION,
          channel: "dev",
        }),
      ).toMatchObject({ status: "failed" });
      const runs = await listUpdateRunsAsync();
      expect(runs).toEqual([
        expect.objectContaining({ runId: run.runId, status: "failed", phase: "finished" }),
      ]);
      const detail = runs[0]?.steps.find((step) => step.step === "outcome")?.detail;
      expect(detail).toContain("preparation lock failed");
      expect(detail).toContain("at acquirePreparationLock");
      expect(detail).not.toContain(token);
      expect(detail?.length).toBeLessThanOrEqual(1024);
      expect(await readTrial()).toBeNull();
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);

it("does not publish a trial when preparation outcome bookkeeping throws", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { checkout } = await repository(false, ">=1", true);
  const before = (await exec("git", ["-C", checkout, "worktree", "list", "--porcelain"])).stdout;
  const recordPhase = updateWrites.recordUpdateRunPhaseAsync;
  vi.spyOn(updateWrites, "recordUpdateRunPhaseAsync").mockImplementation((id, phase, ...rest) =>
    phase === "activating"
      ? Promise.reject(new Error("preparation outcome bookkeeping failed"))
      : recordPhase(id, phase, ...rest),
  );
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
      }),
    ).toMatchObject({
      status: "failed",
      message: "The update failed. No new version was activated.",
    });
    expect(await getUpdateRunAsync(run.runId)).toMatchObject({
      status: "failed",
      phase: "finished",
      steps: expect.arrayContaining([
        expect.objectContaining({
          step: "outcome",
          status: "failed",
          detail: expect.stringContaining("preparation outcome bookkeeping failed"),
        }),
      ]),
    });
    expect(await readTrial()).toBeNull();
    expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
    expect((await exec("git", ["-C", checkout, "worktree", "list", "--porcelain"])).stdout).toBe(
      before,
    );
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it("preserves an over-budget preparer's custody and running record", async ({ signal }) => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { checkout } = await repository(false, ">=1", true);
  openOpenClawStateDatabase({ env: process.env });
  const first = await createUpdateRunAsync({ trigger: "cli" });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const recordPhase = updateWrites.recordUpdateRunPhaseAsync;
  vi.spyOn(updateWrites, "recordUpdateRunPhaseAsync").mockImplementation(
    async (id, phase, ...rest) => {
      const result = await recordPhase(id, phase, ...rest);
      if (id === first.runId && phase === "validating") {
        entered.resolve();
        await resume.promise;
      }
      return result;
    },
  );
  const acquireLock = updateStore.acquireUpdateLock;
  vi.spyOn(updateStore, "acquireUpdateLock").mockImplementationOnce((input, prefix) =>
    acquireLock({ ...input, deadlineMs: 0 }, prefix),
  );
  const preparing = prepareUpdate({
    runId: first.runId,
    runningRoot: checkout,
    runningVersion: VERSION,
    channel: "dev",
    node,
    timeoutMs: 60_000,
  });
  try {
    await withinTest(
      Promise.race([
        entered.promise,
        preparing.then(() => {
          throw new Error("Preparation ended before candidate validation");
        }),
      ]),
      signal,
    );
    const held = await updateStore.readUpdateLock();
    expect(held).toMatchObject({ runId: first.runId, deadlineMs: 0, dead: false });
    expect(held?.startedAt).toBeLessThan(Date.now());
    const second = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId: second.runId,
        runningRoot: checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "update-running" });
    expect(await getUpdateRunAsync(first.runId)).toMatchObject({ status: "running" });
  } finally {
    resume.resolve();
    await preparing;
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it.each(["trial", "restoring"] as const)(
  "explains a %s trial published before the preparation lock is acquired",
  async (phase) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    try {
      openOpenClawStateDatabase({ env: process.env });
      const trialRun = await createUpdateRunAsync({ trigger: "cli" });
      const preparingRun = await createUpdateRunAsync({ trigger: "cli" });
      const mkdir = fs.mkdir;
      vi.spyOn(fs, "mkdir").mockImplementationOnce(async (...args) => {
        const trial = await createTrialPending({
          runId: trialRun.runId,
          target: "releases/new/openclaw",
          previous: "releases/old/openclaw",
          version: VERSION,
        });
        await writeTrial({ ...trial, phase });
        return await mkdir(...args);
      });
      expect(
        await prepareUpdate({
          runId: preparingRun.runId,
          runningRoot: root,
          runningVersion: VERSION,
          channel: "dev",
        }),
      ).toMatchObject({
        status: "failed",
        reason: "update-running",
        message:
          "An earlier update has not finished. If the Gateway is stopped, start it to finish the pending update. If it is already starting, wait for it to finish, then update again.",
      });
      expect(await readTrial()).toMatchObject({ runId: trialRun.runId, phase });
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);

it.each(["normal", "failure", "systemd", "archive", "override"])(
  "protects release inputs before staging: %s",
  async (mode) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const { checkout, sha } = await repository(false, ">=1", true);
    const prefix = resolvePrefix();
    const serving = path.join(prefix, "releases", "serving", "openclaw");
    const surplus = path.join(prefix, "releases", "surplus", "openclaw");
    await fs.mkdir(surplus, { recursive: true });
    await fs.writeFile(
      path.join(surplus, "package.json"),
      '{"name":"openclaw","openclaw":{"releaseLeaseProtocol":1}}',
    );
    await exec("git", ["-C", checkout, "worktree", "add", "--detach", serving, "HEAD"]);
    await fs.mkdir(path.join(serving, "dist"));
    await fs.writeFile(
      path.join(serving, "dist", "build-info.json"),
      JSON.stringify({ commit: sha, buildId: "serving-build" }),
    );
    await switchLink(serving);
    try {
      openOpenClawStateDatabase({ env: process.env });
      const pending = await createUpdateRunAsync({ trigger: "cli" });
      await createTrialPending({
        runId: pending.runId,
        target: "releases/pending/openclaw",
        previous: path.relative(prefix, serving),
        version: VERSION,
      });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const archive = path.join(surplus, "candidate.tgz");
      const usesArchive = mode === "archive" || mode === "override";
      const pinned = path.join(surplus, "dist", "index.js");
      const collect = vi.spyOn(updateStore, "collectReleases");
      const allocate = vi.spyOn(updateStore, "allocateStaging");
      if (mode === "failure") {
        collect.mockRejectedValueOnce(new Error("collection failed"));
      } else if (mode === "systemd") {
        await fs.mkdir(path.dirname(pinned));
        await fs.writeFile(pinned, "gateway");
        vi.spyOn(serviceFiles, "readSystemdServiceCommandLocation").mockResolvedValue({
          kind: "command",
          command: { programArguments: [node, pinned, "gateway"] },
        });
      } else if (usesArchive) {
        if (mode === "override") {
          vi.stubEnv("OPENCLAW_UPDATE_PACKAGE_SPEC", `file:${archive}`);
        }
        await fs.writeFile(archive, "archive");
        allocate.mockRejectedValueOnce(new Error("stop after collection"));
      }
      const prepare = () =>
        prepareUpdate({
          runId: run.runId,
          runningRoot: serving,
          runningVersion: VERSION,
          channel: "dev",
          ...(usesArchive ? { tag: mode === "override" ? "latest" : `file:${archive}` } : { sha }),
          node,
        });
      if (mode === "systemd") {
        expect(await withMockedPlatform("linux", prepare)).toMatchObject({
          status: "failed",
          reason: "service-pins-release",
        });
        expect(collect).not.toHaveBeenCalled();
        expect(allocate).not.toHaveBeenCalled();
        expect(await fs.readFile(pinned, "utf8")).toBe("gateway");
        return;
      }
      const result = await prepare();
      if (usesArchive) {
        expect(collect).toHaveBeenCalledOnce();
        expect(allocate).toHaveBeenCalledOnce();
        expect(await fs.readFile(archive, "utf8")).toBe("archive");
        return;
      }
      expect(result.status).toBe("current");
      const record = await getUpdateRunAsync(run.runId);
      expect(record?.reason).toBe("already-current");
      expect(record?.steps.some((step) => step.step === "warning:release-cleanup")).toBe(
        mode === "failure",
      );
      expect((await fs.readdir(path.join(prefix, "releases"))).includes("surplus")).toBe(
        mode === "failure",
      );
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);

it("settles the serving trial before retiring foreign unfinished runs", async () => {
  vi.stubEnv("HOME", root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { checkout: repositoryRoot } = await repository();
  const prefix = resolvePrefix();
  const checkout = path.join(prefix, "releases", "serving", "openclaw");
  const surplus = path.join(prefix, "releases", "surplus", "openclaw");
  await fs.mkdir(surplus, { recursive: true });
  await fs.writeFile(
    path.join(surplus, "package.json"),
    '{"name":"openclaw","openclaw":{"releaseLeaseProtocol":1}}',
  );
  const allocate = updateStore.allocateStaging;
  vi.spyOn(updateStore, "allocateStaging").mockImplementationOnce(async (...args) => {
    await expect(fs.stat(surplus)).rejects.toMatchObject({ code: "ENOENT" });
    return allocate(...args);
  });
  await fs.mkdir(path.dirname(checkout), { recursive: true });
  await exec("git", ["-C", repositoryRoot, "worktree", "add", "--detach", checkout, "HEAD"]);
  const target = vi
    .spyOn(targets, "resolveTarget")
    .mockRejectedValue(new Error("admission observed"));
  try {
    openOpenClawStateDatabase({ env: process.env });
    const foreign = [];
    for (let i = 0; i < 101; i++) {
      foreign.push(await createUpdateRunAsync({ trigger: "cli" }));
    }
    const handedOver = await createUpdateRunAsync({ trigger: "cli" });
    const trial = await createTrialPending(
      {
        runId: handedOver.runId,
        target: path.relative(prefix, checkout),
        previous: path.relative(prefix, checkout),
        version: VERSION,
      },
      prefix,
    );
    const committed = {
      ...trial,
      phase: "committed" as const,
      reported: true,
      outcome: { status: "succeeded" as const, at: Date.now() },
    };
    await writeTrial(committed, prefix);
    await switchLink(path.relative(prefix, checkout), prefix);
    const run = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await withArtifactPreservingStateReads(() =>
        withOpenClawStateDatabaseReadSnapshot(
          async () => {
            await listUpdateRunsAsync({ active: true });
            return prepareUpdate({
              runId: run.runId,
              runningRoot: checkout,
              runningVersion: VERSION,
              channel: "dev",
              node,
            });
          },
          { env: process.env },
        ),
      ),
    ).toMatchObject({ status: "failed", reason: "no-target" });
    expect(target).toHaveBeenCalledOnce();
    expect(await listUpdateRunsAsync({ active: true })).toEqual([]);
    expect(await getUpdateRunAsync(handedOver.runId)).toMatchObject({ status: "succeeded" });
    for (const interrupted of [foreign[0]!, foreign.at(-1)!]) {
      expect(await getUpdateRunAsync(interrupted.runId)).toMatchObject({
        status: "failed",
        reason: "interrupted",
      });
    }
    expect(await readTrial(prefix)).toEqual(committed);
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it.each([
  "live-lease",
  ...(process.platform === "win32" ? [] : (["readable-idle-lease"] as const)),
  "restore-directory",
] as const)("preserves foreign runs during slot admission with %s", async (guard) => {
  vi.stubEnv("HOME", root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { checkout } = await repository();
  const target = vi
    .spyOn(targets, "resolveTarget")
    .mockRejectedValue(new Error("must not reach staging"));
  let lease: ManagedHandoffLease | undefined;
  let store: Awaited<ReturnType<typeof prepareManagedHandoffLeaseStore>> | undefined;
  try {
    const state = openOpenClawStateDatabase({ env: process.env });
    const foreign = await createUpdateRunAsync({ trigger: "cli" });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    const pending = await createTrialPending({
      runId: foreign.runId,
      target: "releases/prepared/openclaw",
      previous: "releases/old/openclaw",
      version: VERSION,
    });
    if (guard === "restore-directory") {
      await fs.mkdir(path.join(path.dirname(state.path), ".openclaw-restore-fixture"));
    } else {
      store = await prepareManagedHandoffLeaseStore({
        databasePath: resolveManagedUpdateLeaseDatabasePath(),
        serviceManagerEnv: resolveServiceManagerEnv(),
      });
      if (guard === "readable-idle-lease") {
        const databasePath = resolveManagedUpdateLeaseDatabasePath();
        const acquired = store.acquire(resolveUpdateInstallRoot(checkout), "idle-updater", {
          kind: "update",
        });
        if (acquired.kind !== "acquired") {
          throw new Error("The fixture did not initialize its in-place lease store");
        }
        expect(store.release(acquired.lease)).toBe(true);
        await fs.chmod(databasePath, 0o644);
        await expect(checkUpdateInstallationSlot(checkout, process.env)).resolves.toBeUndefined();
        expect((await fs.stat(databasePath)).mode & 0o777).toBe(0o600);
        expect(target).not.toHaveBeenCalled();
        expect(await getUpdateRunAsync(foreign.runId)).toMatchObject({ status: "running" });
        return;
      }
      const acquired = store.acquire(resolveUpdateInstallRoot(checkout), "live-updater", {
        kind: "update",
      });
      if (acquired.kind !== "acquired") {
        throw new Error("The fixture did not acquire its live in-place lease");
      }
      lease = acquired.lease;
    }
    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
      }),
    ).toMatchObject({ status: "failed" });
    expect(target).not.toHaveBeenCalled();
    expect(await getUpdateRunAsync(foreign.runId)).toMatchObject({ status: "running" });
    expect(await readTrial()).toEqual(pending);
    expect(
      (await getUpdateRunAsync(run.runId))?.steps.find((step) => step.step === "outcome")?.detail,
    ).toContain(
      guard === "live-lease"
        ? "An in-place updater is still using this installation"
        : "Interrupted shared-database publication",
    );
  } finally {
    if (store && lease) {
      expect(store.release(lease)).toBe(true);
    }
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

const sqliteHostPlatform = process.platform;
const existingHostUri = nodeSqlite.resolveExistingSqliteFileUri;
const immutableHostUri = nodeSqlite.resolveImmutableSqliteFileUri;

it.each([
  { platform: "linux", owned: true, unavailable: false, manager: "pacman" },
  { platform: "freebsd", owned: true, unavailable: false, manager: "pkg" },
  { platform: "darwin", owned: false, unavailable: false, manager: undefined },
  { platform: "win32", owned: false, unavailable: false, manager: undefined },
  { platform: "linux", owned: false, unavailable: true, manager: "pacman" },
  { platform: "freebsd", owned: false, unavailable: true, manager: "pkg" },
] as const)(
  "preserves $platform package preparation admission (owned=$owned, unavailable=$unavailable)",
  async ({ platform, owned, unavailable, manager }) => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
    const runningRoot = path.join(root, "package");
    await fs.mkdir(runningRoot);
    await fs.writeFile(
      path.join(runningRoot, "package.json"),
      JSON.stringify({ name: "openclaw", version: VERSION }),
    );
    const namespace = gatewayLockPayload.readGatewayLockProcessNamespace();
    vi.spyOn(gatewayLockPayload, "readGatewayLockProcessNamespace").mockReturnValue(namespace);
    vi.spyOn(nodeSqlite, "resolveExistingSqliteFileUri").mockImplementation((file) =>
      existingHostUri(file, sqliteHostPlatform),
    );
    vi.spyOn(nodeSqlite, "resolveImmutableSqliteFileUri").mockImplementation((file) =>
      immutableHostUri(file, sqliteHostPlatform),
    );
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(createMockGatewayService());
    const reachedStaging = new Error("fixture: reached staging allocation");
    const staging = vi.spyOn(updateStore, "allocateStaging").mockRejectedValue(reachedStaging);
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (args) =>
        createCommandResult({
          code: args[0] === resolveNodeNpm(node, process.env).command ? 0 : 1,
        }),
      );
      const query = vi
        .spyOn(processExec, "runCommandBuffered")
        .mockResolvedValue(
          pkgQueryResult(
            unavailable ? "" : `${runningRoot}/package.json\n`,
            unavailable ? { code: 1 } : {},
          ),
        );
      const outcome = await withMockedPlatform(platform, () =>
        prepareUpdate({
          runId: run.runId,
          runningRoot,
          runningVersion: VERSION,
          channel: "stable",
          node,
          timeoutMs: 10_000,
        }),
      );
      if (owned) {
        expect(outcome).toMatchObject({
          status: "failed",
          reason: `${manager}-owned-install`,
          message: expect.stringContaining(
            manager === "pkg" ? "Update it through pkg" : "pacman -Syu",
          ),
        });
        expect(staging).not.toHaveBeenCalled();
        expect(await getUpdateRunAsync(run.runId)).toMatchObject({
          status: "failed",
          reason: `${manager}-owned-install`,
        });
      } else {
        expect(staging).toHaveBeenCalledOnce();
        expect(outcome).toMatchObject({ status: "failed", reason: "update-failed" });
        const record = await getUpdateRunAsync(run.runId);
        expect(record?.steps.find((step) => step.step === "outcome")?.detail).toContain(
          reachedStaging.message,
        );
      }
      expect(query).toHaveBeenCalledTimes(owned || unavailable ? 1 : 0);
      expect(await readTrial()).toBeNull();
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);
