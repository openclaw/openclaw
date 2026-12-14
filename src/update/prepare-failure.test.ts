import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { withinTest } from "../../test/helpers/promise.js";
import * as managedGatewayBindings from "../daemon/managed-gateway-bindings.js";
import { resolveServiceManagerEnv } from "../daemon/service-process-env.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import * as gatewayLockPayload from "../infra/gateway-lock-payload.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { npmBesideNode } from "../infra/npm-command.js";
import { pkgQueryResult } from "../infra/update-freebsd-pkg-ownership.test-support.js";
import { resolveUpdateInstallRoot } from "../infra/update-install-root.js";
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
import { checkUpdateInstallationSlot } from "./installation-identity.js";
import * as preparePackageModule from "./prepare-package.js";
import { bin, node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { findLiveSiblingManagedGatewayForSlot } from "./serving-release.js";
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
  { label: "live sibling via slot junction", target: "slot", running: true, blocked: true },
  { label: "live sibling via resolved release", target: "resolved", running: true, blocked: true },
  { label: "stopped sibling via slot junction", target: "slot", running: false, blocked: false },
  { label: "live sibling on separate install", target: "separate", running: true, blocked: false },
  { label: "selected service itself live", target: "selected-only", running: true, blocked: false },
] as const)(
  "gates prepared-release admission on Windows managed gateway bindings ($label)",
  async ({ target, running, blocked }) => {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
    const prefix = resolvePrefix();
    const servingRoot = path.join(prefix, "releases", "serving", "openclaw");
    const separateRoot = path.join(root, "separate-openclaw");
    for (const dir of [servingRoot, separateRoot]) {
      await fs.mkdir(path.join(dir, "dist"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "openclaw", version: "2026.11.20" }),
      );
      await fs.writeFile(path.join(dir, "dist", "index.js"), "");
    }
    const slot = path.join(prefix, "openclaw");
    await switchLink(path.relative(prefix, servingRoot), prefix);
    const resolvedServing = await fs.realpath(servingRoot);

    const namespace = gatewayLockPayload.readGatewayLockProcessNamespace();
    vi.spyOn(gatewayLockPayload, "readGatewayLockProcessNamespace").mockReturnValue(namespace);
    vi.spyOn(nodeSqlite, "resolveExistingSqliteFileUri").mockImplementation((file) =>
      existingHostUri(file, sqliteHostPlatform),
    );
    vi.spyOn(nodeSqlite, "resolveImmutableSqliteFileUri").mockImplementation((file) =>
      immutableHostUri(file, sqliteHostPlatform),
    );
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(createMockGatewayService());
    vi.spyOn(targets, "resolveTarget").mockResolvedValue({
      kind: "package",
      version: "2026.11.21",
      spec: path.join(root, "target.tgz"),
      engines: {},
    });
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (args) =>
      createCommandResult({ code: args[0] === npmBesideNode(node) ? 0 : 1 }),
    );
    const selectedBinding = {
      scope: "system" as const,
      env: { USERPROFILE: root, OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway" },
    };
    const siblingBinding = {
      scope: "system" as const,
      env: {
        USERPROFILE: root,
        OPENCLAW_PROFILE: "sibling",
        OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway (sibling)",
      },
    };
    const discoverSpy = vi
      .spyOn(managedGatewayBindings, "discoverManagedGatewayBindings")
      .mockResolvedValue(
        target === "selected-only" ? [selectedBinding] : [selectedBinding, siblingBinding],
      );
    const siblingEntrypoint =
      target === "resolved"
        ? path.join(resolvedServing, "dist", "index.js")
        : target === "separate"
          ? path.join(separateRoot, "dist", "index.js")
          : path.join(slot, "dist", "index.js");
    const readSpy = vi
      .spyOn(managedGatewayBindings, "readManagedGatewayBindingState")
      .mockImplementation(async (binding) => {
        const isSibling = binding.env.OPENCLAW_PROFILE === "sibling";
        return {
          env: binding.env,
          loaded: true,
          running: isSibling ? running : true,
          command: {
            programArguments: [
              node,
              isSibling ? siblingEntrypoint : path.join(slot, "dist", "index.js"),
              "gateway",
              "--port",
              isSibling ? "18790" : "18789",
            ],
            environment: binding.env,
          },
          runtime: {
            status: isSibling ? (running ? "running" : "stopped") : "running",
          },
        };
      });
    const reachedStaging = new Error("fixture: reached staging allocation");
    const staging = vi.spyOn(updateStore, "allocateStaging").mockRejectedValue(reachedStaging);
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const outcome = await withMockedPlatform("win32", () =>
        prepareUpdate({
          runId: run.runId,
          runningRoot: slot,
          runningVersion: "2026.11.20",
          channel: "stable",
          node,
          timeoutMs: 10_000,
        }),
      );
      if (blocked) {
        expect(outcome).toMatchObject({
          status: "failed",
          reason: "runtime-artifact-publication",
          message: expect.stringContaining('Scheduled Task "OpenClaw Gateway (sibling)"'),
        });
        expect(discoverSpy).toHaveBeenCalledOnce();
        expect(readSpy).toHaveBeenCalledOnce();
        expect(staging).not.toHaveBeenCalled();
        const record = await getUpdateRunAsync(run.runId);
        expect(record).toMatchObject({
          status: "failed",
          reason: "runtime-artifact-publication",
        });
        expect(record?.steps.find((step) => step.step === "outcome")?.failureFacts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              check: "shared-install-gateway",
              code: "runtime-artifact-publication",
              message: expect.stringContaining('Scheduled Task "OpenClaw Gateway (sibling)"'),
            }),
          ]),
        );
      } else {
        expect(staging).toHaveBeenCalledOnce();
        expect(outcome).toMatchObject({ status: "failed", reason: "update-failed" });
      }
      expect(await readTrial()).toBeNull();
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);

it("refuses before arming the trial and cleans up staged release if a Windows sibling starts mid-update", async () => {
  vi.stubEnv("HOME", root);
  vi.stubEnv("USERPROFILE", root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  const prefix = resolvePrefix();
  const servingRoot = path.join(prefix, "releases", "serving", "openclaw");
  await fs.mkdir(path.join(servingRoot, "dist"), { recursive: true });
  await fs.writeFile(
    path.join(servingRoot, "package.json"),
    JSON.stringify({ name: "openclaw", version: "2026.11.20" }),
  );
  await fs.writeFile(path.join(servingRoot, "dist", "index.js"), "");
  const slot = path.join(prefix, "openclaw");
  await switchLink(path.relative(prefix, servingRoot), prefix);

  const namespace = gatewayLockPayload.readGatewayLockProcessNamespace();
  vi.spyOn(gatewayLockPayload, "readGatewayLockProcessNamespace").mockReturnValue(namespace);
  vi.spyOn(nodeSqlite, "resolveExistingSqliteFileUri").mockImplementation((file) =>
    existingHostUri(file, sqliteHostPlatform),
  );
  vi.spyOn(nodeSqlite, "resolveImmutableSqliteFileUri").mockImplementation((file) =>
    immutableHostUri(file, sqliteHostPlatform),
  );
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(createMockGatewayService());
  vi.spyOn(targets, "resolveTarget").mockResolvedValue({
    kind: "package",
    version: "2026.11.21",
    spec: path.join(root, "target.tgz"),
    engines: {},
  });
  const originalRunCommand = processExec.runCommandWithTimeout;
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (args, options) => {
    if (args[0] === npmBesideNode(node)) {
      return createCommandResult({ code: 0, stdout: "10.0.0\n" });
    }
    if (args[0] === node && args[1] === "--version") {
      return createCommandResult({ code: 0, stdout: "v22.0.0\n" });
    }
    if (args[0] === node && args.includes("check-release")) {
      return createCommandResult({ code: 0, stdout: JSON.stringify({ ok: true, surfaces: [] }) });
    }
    return originalRunCommand(args, options);
  });
  vi.spyOn(preparePackageModule, "preparePackage").mockImplementation(async ({ staging }) => {
    const releaseRoot = path.join(staging, "openclaw");
    await fs.mkdir(path.join(releaseRoot, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(releaseRoot, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.11.21" }),
    );
    await fs.writeFile(
      path.join(releaseRoot, "openclaw.mjs"),
      "console.log(JSON.stringify({ ok: true, surfaces: [] }));\n",
    );
    for (const name of ["check-release", "gateway-trial"]) {
      await fs.writeFile(path.join(releaseRoot, "dist", `${name}-fixture.mjs`), "");
    }
    return {
      ok: true,
      releaseRoot,
      version: "2026.11.21",
      engines: {},
      buildId: "fixture-build",
    };
  });
  vi.spyOn(serviceConversion, "stageReleaseService").mockResolvedValue({
    step: { step: "service", status: "skipped", detail: "fixture" },
  });
  const siblingBinding = {
    scope: "system" as const,
    env: {
      USERPROFILE: root,
      OPENCLAW_PROFILE: "sibling",
      OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway (sibling)",
    },
  };
  let siblingLive = false;
  vi.spyOn(managedGatewayBindings, "discoverManagedGatewayBindings").mockResolvedValue([
    siblingBinding,
  ]);
  vi.spyOn(managedGatewayBindings, "readManagedGatewayBindingState").mockImplementation(
    async (binding) => ({
      env: binding.env,
      loaded: true,
      running: siblingLive,
      command: {
        programArguments: [node, path.join(slot, "dist", "index.js"), "gateway", "--port", "18790"],
        environment: binding.env,
      },
      runtime: { status: siblingLive ? "running" : "stopped" },
    }),
  );
  const originalPublish = updateStore.publishStaging;
  vi.spyOn(updateStore, "publishStaging").mockImplementation(async (staging) => {
    const published = await originalPublish(staging);
    siblingLive = true;
    return published;
  });
  const createTrialSpy = vi.spyOn(updateStore, "createTrialPending");
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await withMockedPlatform("win32", () =>
      prepareUpdate({
        runId: run.runId,
        runningRoot: slot,
        runningVersion: "2026.11.20",
        channel: "stable",
        node,
      }),
    );
    expect(outcome).toMatchObject({
      status: "failed",
      reason: "runtime-artifact-publication",
      message: expect.stringContaining('Scheduled Task "OpenClaw Gateway (sibling)"'),
    });
    expect(createTrialSpy).not.toHaveBeenCalled();
    expect(await readTrial()).toBeNull();
    expect(await fs.readdir(path.join(prefix, "releases"))).toEqual(["serving"]);
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it("matches Windows extended-length slot paths and ignores lookalike sibling prefixes", async () => {
  const prefix = "C:\\Users\\Dev\\.openclaw\\git-install";
  const slot = `${prefix}\\openclaw`;
  const resolvedRoot = `${prefix}\\releases\\serving\\openclaw`;
  const siblingBinding = {
    scope: "system" as const,
    env: {
      USERPROFILE: "C:\\Users\\Dev",
      OPENCLAW_PROFILE: "sibling",
      OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway (sibling)",
    },
  };
  vi.spyOn(managedGatewayBindings, "discoverManagedGatewayBindings").mockResolvedValue([
    siblingBinding,
  ]);
  const readSpy = vi.spyOn(managedGatewayBindings, "readManagedGatewayBindingState");
  await withMockedPlatform("win32", async () => {
    readSpy.mockResolvedValueOnce({
      env: siblingBinding.env,
      loaded: true,
      running: true,
      command: {
        programArguments: [
          "C:\\Program Files\\nodejs\\node.exe",
          `${slot}\\dist\\index.js`,
          "gateway",
        ],
        environment: siblingBinding.env,
      },
      runtime: { status: "running" },
    });
    const extendedConflict = await findLiveSiblingManagedGatewayForSlot({
      slot: `\\\\?\\${slot}`,
      resolvedRoot: `\\\\?\\${resolvedRoot}`,
      prefix,
      env: { USERPROFILE: "C:\\Users\\Dev" },
    });
    expect(extendedConflict?.message).toBe(
      'Scheduled Task "OpenClaw Gateway (sibling)" still uses this installation.',
    );

    readSpy.mockResolvedValueOnce({
      env: siblingBinding.env,
      loaded: true,
      running: true,
      command: {
        programArguments: [
          "C:\\Program Files\\nodejs\\node.exe",
          `${prefix}\\openclaw-extra\\dist\\index.js`,
          "gateway",
        ],
        environment: siblingBinding.env,
      },
      runtime: { status: "running" },
    });
    const lookalikeConflict = await findLiveSiblingManagedGatewayForSlot({
      slot,
      resolvedRoot,
      prefix,
      env: { USERPROFILE: "C:\\Users\\Dev" },
    });
    expect(lookalikeConflict).toBeUndefined();
  });
});
