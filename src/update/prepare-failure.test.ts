import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { withinTest } from "../../test/helpers/promise.js";
import { stopChildProcess } from "../../test/helpers/stop-child-process.js";
import * as managedGatewayBindings from "../daemon/managed-gateway-bindings.js";
import { mockSelectedLaunchAgent } from "../daemon/managed-gateway-sibling.test-support.js";
import * as runtimePaths from "../daemon/runtime-paths.js";
import { resolveServiceManagerEnv } from "../daemon/service-process-env.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import * as gatewayLockPayload from "../infra/gateway-lock-payload.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { npmBesideNode, resolveNpmCommand } from "../infra/npm-command.js";
import { pkgQueryResult } from "../infra/update-freebsd-pkg-ownership.test-support.js";
import { resolveUpdateInstallRoot } from "../infra/update-install-root.js";
import {
  prepareManagedHandoffLeaseStore,
  resolveManagedUpdateLeaseDatabasePath,
  type ManagedHandoffLease,
} from "../infra/update-managed-service-handoff-lease.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import * as updateWrites from "../infra/update-run-write.async.js";
import * as processExec from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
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
import { runReleaseUpdateCli } from "./cli.js";
import * as serviceConversion from "./convert-service.js";
import { checkUpdateInstallationSlot } from "./installation-identity.js";
import { writeLauncher } from "./launcher.js";
import * as preparePackageModule from "./prepare-package.js";
import { bin, node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { createTrialPending, readTrial, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as updateStore from "./store.js";
import * as targets from "./target.js";

const exec = promisify(execFile);

it("refuses before staging when npm is on PATH but not beside the selected Node", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const runningRoot = path.join(root, "package");
  await fs.mkdir(runningRoot);
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    const npm = path.join("~", path.relative(root, npmBesideNode(node)));
    const outcome = await prepareUpdate({
      runId: run.runId,
      runningRoot,
      runningVersion: VERSION,
      channel: "stable",
      tag: path.join(root, "target.tgz"),
      node,
    });
    expect(outcome).toMatchObject({ status: "failed", reason: "missing-tool" });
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
});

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
      message: "The update failed before anything changed. The current version is still running.",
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
      message: "The update failed before anything changed. The current version is still running.",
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
          "Another update is switching releases. Wait for the Gateway to finish starting, then update again.",
      });
      expect(await readTrial()).toMatchObject({ runId: trialRun.runId, phase });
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
        createCommandResult({ code: args[0] === npmBesideNode(node) ? 0 : 1 }),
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

it.each([
  ...(
    [
      "live",
      "late",
      "late-plugin",
      "registry-current",
      "artifact-current",
      "rebuilt",
      "lookalike",
      "selected",
      "selected-direct",
    ] as const
  ).map((scenario) => ({ scenario, platform: "win32" as const })),
  { scenario: "selected-direct" as const, platform: "darwin" as const },
  { scenario: "live" as const, platform: "linux" as const },
  { scenario: "selected" as const, platform: "linux" as const },
])(
  "preserves the serving release with a $platform sibling ($scenario)",
  async ({ scenario, platform }) => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
    const prefix = resolvePrefix();
    const servingRoot = path.join(prefix, "releases", "serving", "openclaw");
    const separateRoot = path.join(prefix, "openclaw-extra");
    await fs.mkdir(path.join(separateRoot, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(separateRoot, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.11.20" }),
    );
    await fs.writeFile(path.join(separateRoot, "dist", "index.js"), "");
    const current = scenario === "registry-current" || scenario === "artifact-current";
    let selectedDirect = scenario === "selected-direct" || current;
    let selectedLive = true;
    const version =
      scenario === "late-plugin"
        ? "2026.11.19"
        : current || scenario === "rebuilt"
          ? "2026.11.20"
          : "2026.11.21";
    await fs.mkdir(path.join(servingRoot, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(servingRoot, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.11.20" }),
    );
    await fs.writeFile(path.join(servingRoot, "dist", "index.js"), "");
    await fs.writeFile(
      path.join(servingRoot, "dist", "build-info.json"),
      JSON.stringify({ buildId: "serving-build" }),
    );
    const slot = path.join(prefix, "openclaw");
    await switchLink(path.relative(prefix, servingRoot), prefix);
    const selectedTarget = await fs.readlink(slot);
    const launcher = await writeLauncher(prefix);
    const olderLauncher = (await fs.readFile(launcher, "utf8")).replace(
      /^\/\/ OpenClaw launcher format: \d+$/m,
      "// OpenClaw launcher format: 0",
    );
    if (scenario !== "selected") {
      await fs.writeFile(launcher, olderLauncher);
    }
    const namespace = gatewayLockPayload.readGatewayLockProcessNamespace();
    vi.spyOn(gatewayLockPayload, "readGatewayLockProcessNamespace").mockReturnValue(namespace);
    vi.spyOn(nodeSqlite, "resolveExistingSqliteFileUri").mockImplementation((file) =>
      existingHostUri(file, sqliteHostPlatform),
    );
    vi.spyOn(nodeSqlite, "resolveImmutableSqliteFileUri").mockImplementation((file) =>
      immutableHostUri(file, sqliteHostPlatform),
    );
    const native = createMockGatewayService();
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(native);
    if (scenario === "selected-direct") {
      const hostRuntime = await runtimePaths.resolveBunRuntimeInfo(process.execPath);
      expect(hostRuntime.status).toBe("supported");
      vi.spyOn(runtimePaths, "resolveBunRuntimeInfo").mockResolvedValue(hostRuntime);
    }
    vi.spyOn(targets, "resolveTarget").mockResolvedValue({
      kind: "package",
      version,
      spec:
        scenario === "registry-current" || scenario === "live" || scenario.startsWith("selected")
          ? `openclaw@${version}`
          : path.join(root, "target.tgz"),
      engines: {},
    });
    let startDuringPlugins = scenario === "late-plugin";
    const originalRunCommand = processExec.runCommandWithTimeout;
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (args, options) => {
      if (
        args[0] === npmBesideNode(node) ||
        args.join("\0") === resolveNpmCommand(["--version"]).join("\0")
      ) {
        return createCommandResult({ code: 0, stdout: "10.0.0\n" });
      }
      if ((args[0] === node || args[0] === process.execPath) && args[1] === "--version") {
        return createCommandResult({ code: 0, stdout: "v24.22.1\n" });
      }
      if (
        (args[0] === node || args[0] === process.execPath) &&
        (args.includes("check-release") || args.includes("plugins"))
      ) {
        if (args.includes("plugins") && startDuringPlugins) {
          siblingLive = true;
          startDuringPlugins = false;
        }
        return createCommandResult({
          code: 0,
          stdout: JSON.stringify(
            args.includes("check-release")
              ? { ok: true, surfaces: [] }
              : {
                  status: "ok",
                  changed: false,
                  warnings: [],
                  sync: {
                    changed: false,
                    switchedToBundled: [],
                    switchedToNpm: [],
                    warnings: [],
                    errors: [],
                  },
                  npm: { outcomes: [] },
                },
          ),
        });
      }
      return originalRunCommand(args, options);
    });
    const prepare = vi
      .spyOn(preparePackageModule, "preparePackage")
      .mockImplementation(async ({ staging }) => {
        const releaseRoot = path.join(staging, "openclaw");
        await fs.mkdir(path.join(releaseRoot, "dist"), { recursive: true });
        await fs.writeFile(
          path.join(releaseRoot, "package.json"),
          JSON.stringify({ name: "openclaw", version }),
        );
        for (const name of ["check-release", "gateway-trial"]) {
          await fs.writeFile(path.join(releaseRoot, "dist", `${name}-fixture.mjs`), "");
        }
        await fs.writeFile(
          path.join(releaseRoot, "dist", "index.js"),
          `process.on('message', message => {
  if (message.type === 'openclaw.stop') process.exit(0);
  if (message.type === 'openclaw.trial' && message.trial?.phase === 'committed') console.log('candidate-build ready');
});
process.on('disconnect', () => process.exit(0));
process.send({type:'openclaw.ready',buildId:'candidate-build'});`,
        );
        return {
          ok: true,
          releaseRoot,
          version,
          engines: {},
          buildId: scenario === "artifact-current" ? "serving-build" : "candidate-build",
        };
      });
    const selectedBinding = {
      scope: "user" as const,
      env: {
        USERPROFILE: root,
        OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway",
        OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway",
      },
    };
    const siblingBinding = {
      scope: "system" as const,
      ...(platform === "linux"
        ? {
            systemdReadTarget: {
              scope: "system" as const,
              unitName: "openclaw-gateway.service",
              unitPath: path.join(root, "gateway.cmd"),
            },
          }
        : {}),
      env: {
        USERPROFILE: root,
        OPENCLAW_PROFILE: "sibling",
        OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway (sibling)",
      },
    };
    let siblingLive = scenario !== "late" && scenario !== "late-plugin";
    vi.spyOn(managedGatewayBindings, "discoverManagedGatewayBindings").mockResolvedValue(
      scenario.startsWith("selected") ? [selectedBinding] : [selectedBinding, siblingBinding],
    );
    const launchAgent =
      platform === "darwin"
        ? await mockSelectedLaunchAgent({
            env: process.env,
            args: () => [
              node,
              selectedDirect ? path.join(slot, "dist", "index.js") : launcher,
              "gateway",
            ],
            loaded: () => selectedLive,
          })
        : undefined;
    const readBinding = managedGatewayBindings.readManagedGatewayBindingState;
    vi.spyOn(managedGatewayBindings, "readManagedGatewayBindingState").mockImplementation(
      async (binding, options) => {
        if (platform === "darwin") {
          return readBinding({ ...binding, env: { ...binding.env, HOME: root } }, options);
        }
        const sibling = binding.scope === "system";
        const env = sibling && platform === "win32" ? siblingBinding.env : selectedBinding.env;
        return {
          env,
          installed: true,
          loadState: { status: "loaded" },
          running: sibling ? siblingLive : selectedLive,
          command: {
            programArguments: [
              node,
              !sibling && !selectedDirect
                ? launcher
                : path.join(
                    sibling && scenario === "lookalike" ? separateRoot : slot,
                    "dist",
                    "index.js",
                  ),
              "gateway",
            ],
            environment: env,
            sourcePath: path.join(
              root,
              sibling && platform === "win32" ? "sibling.cmd" : "gateway.cmd",
            ),
          },
          runtime: {
            status: (sibling ? siblingLive : selectedLive) ? "running" : "stopped",
            ...(platform === "win32"
              ? !(sibling ? siblingLive : selectedLive)
                ? {}
                : { pid: sibling ? 102 : 101 }
              : {
                  systemd: {
                    scope: sibling ? ("system" as const) : ("user" as const),
                    unit: "openclaw-gateway.service",
                    managerUid: 0,
                    startRefusal: {
                      reason: "refuse-manual-start",
                      message: "systemd unit has RefuseManualStart=yes",
                    },
                  },
                }),
          },
        };
      },
    );
    const publish = updateStore.publishStaging;
    const publication = vi
      .spyOn(updateStore, "publishStaging")
      .mockImplementation(async (staging) => {
        const published = await publish(staging);
        if (scenario === "late") {
          siblingLive = true;
        }
        return published;
      });
    try {
      openOpenClawStateDatabase({ env: process.env });
      const pendingRun = await createUpdateRunAsync({ trigger: "cli" });
      await writeTrial({
        v: 2,
        runId: pendingRun.runId,
        phase: "pending",
        target: "releases/unstarted/openclaw",
        previous: selectedTarget,
        version: "2026.11.22",
        createdAt: 0,
        attempts: 0,
      });
      const pending = await readTrial();
      const pendingBytes = await fs.readFile(path.join(prefix, "releases", ".trial"), "utf8");
      const jsonOutput = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const update = async () => {
        if (scenario === "selected-direct") {
          const previousExit = process.exitCode;
          process.exitCode = 0;
          jsonOutput.mockClear();
          try {
            await withMockedPlatform(platform, () =>
              runReleaseUpdateCli({
                runningRoot: slot,
                storedChannel: "stable",
                tag: version,
                restart: false,
                json: true,
                yes: true,
              }),
            );
            expect(process.exitCode ?? 0).toBe(selectedDirect ? 1 : 0);
          } finally {
            process.exitCode = previousExit;
          }
          expect(jsonOutput).toHaveBeenCalledOnce();
          const record = jsonOutput.mock.calls[0]![0] as UpdateRunRecord;
          return {
            status: record.phase === "activating" ? "pending" : record.status,
            reason: record.reason,
            message: record.origin.nextAction,
          };
        }
        const run = await createUpdateRunAsync({ trigger: "cli" });
        return withMockedPlatform(platform, () =>
          prepareUpdate({
            runId: run.runId,
            runningRoot: slot,
            runningVersion: "2026.11.20",
            channel: "stable",
            node,
          }),
        );
      };
      if (platform === "linux" && scenario === "selected") {
        const previousExit = process.exitCode;
        process.exitCode = 0;
        try {
          await runReleaseUpdateCli({
            runningRoot: slot,
            storedChannel: "stable",
            tag: version,
            restart: false,
            json: true,
            yes: true,
          });
          expect(process.exitCode ?? 0).toBe(0);
        } finally {
          process.exitCode = previousExit;
        }
        expect(prepare).toHaveBeenCalledOnce();
        expect(await readTrial()).toMatchObject({ phase: "pending", buildId: "candidate-build" });
        expect(await fs.readlink(slot)).toBe(selectedTarget);
        for (const method of [
          "stage",
          "install",
          "uninstall",
          "start",
          "stop",
          "restart",
        ] as const) {
          expect(native[method]).not.toHaveBeenCalled();
        }
        return;
      }
      const outcome = await update();
      if (scenario === "selected-direct") {
        selectedLive = false;
        expect(await update()).toMatchObject({
          status: "failed",
          reason: "service-pins-release",
          message: expect.stringContaining("Stopping this service and retrying is not sufficient."),
        });
      }
      if (scenario === "late-plugin" || scenario === "selected-direct") {
        if (scenario === "late-plugin") {
          expect(startDuringPlugins).toBe(false);
        }
        expect(outcome, String(outcome.message)).toMatchObject({
          status: "failed",
          reason:
            scenario === "selected-direct"
              ? "service-pins-release"
              : "runtime-artifact-publication",
        });
        for (const method of [
          "stage",
          "install",
          "uninstall",
          "start",
          "stop",
          "restart",
        ] as const) {
          expect(native[method]).not.toHaveBeenCalled();
        }
      }
      if (scenario === "selected" || scenario === "lookalike") {
        expect(outcome).toMatchObject({ status: "pending" });
        expect(await readTrial()).toMatchObject({ phase: "pending", buildId: "candidate-build" });
        return;
      }
      expect(await fs.readlink(slot)).toBe(selectedTarget);
      expect(await fs.realpath(slot)).toBe(await fs.realpath(servingRoot));
      if (scenario === "late-plugin") {
        expect(await fs.readFile(launcher, "utf8")).not.toBe(olderLauncher);
      } else {
        expect(await fs.readFile(launcher, "utf8")).toBe(olderLauncher);
      }
      expect((await fs.readdir(path.join(prefix, "releases"))).toSorted()).toEqual(
        current ? ["serving"] : [".trial", "serving"],
      );
      if (current) {
        expect(outcome).toMatchObject({
          status: "current",
          version: "2026.11.20",
          pluginsChanged: false,
        });
        expect(await readTrial()).toBeNull();
        expect(await getUpdateRunAsync(pendingRun.runId)).toMatchObject({
          status: "failed",
          reason: "interrupted",
        });
        expect(publication).not.toHaveBeenCalled();
      } else {
        expect(outcome).toMatchObject({
          status: "failed",
          reason:
            scenario === "selected-direct"
              ? "service-pins-release"
              : "runtime-artifact-publication",
          message: expect.stringContaining(
            platform === "win32"
              ? scenario === "selected-direct"
                ? 'Scheduled Task "OpenClaw Gateway"'
                : 'Scheduled Task "OpenClaw Gateway (sibling)"'
              : platform === "darwin"
                ? `launchd job "gui/${process.getuid?.() ?? 501}/${launchAgent!.label}"`
                : 'systemd system unit "openclaw-gateway.service"',
          ),
        });
        expect(await readTrial()).toEqual(pending);
        expect(await fs.readFile(path.join(prefix, "releases", ".trial"), "utf8")).toBe(
          pendingBytes,
        );
        if (scenario === "live" || scenario === "selected-direct") {
          expect(prepare).not.toHaveBeenCalled();
        }
        publication.mockImplementation(publish);
        siblingLive = false;
        selectedDirect = false;
        await launchAgent?.writeDefinition();
        expect(await update()).toMatchObject({ status: "pending" });
        expect(await readTrial()).toMatchObject({ phase: "pending", buildId: "candidate-build" });
        if (scenario === "late" || scenario === "late-plugin" || scenario === "selected-direct") {
          const gateway = spawn(requireNodeTool("node"), [launcher, "gateway", "run"], {
            env: Object.fromEntries(
              Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCLAW_")),
            ),
            stdio: ["ignore", "pipe", "pipe"],
          });
          try {
            const [output] = await once(gateway.stdout, "data", {
              signal: AbortSignal.timeout(10_000),
            });
            expect(String(output)).toContain("candidate-build ready");
            const activated = await readTrial();
            expect(activated).toMatchObject({
              phase: "committed",
              outcome: { status: "succeeded", buildId: "candidate-build" },
            });
            expect(await fs.realpath(slot)).toBe(
              await fs.realpath(path.resolve(prefix, activated!.target)),
            );
          } finally {
            await stopChildProcess(gateway, 5_000);
          }
        }
      }
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);
