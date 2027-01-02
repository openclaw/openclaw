import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writePackageDistInventory } from "../../scripts/lib/package-dist-inventory.ts";
import * as shared from "../cli/update-cli/shared.js";
import { tryRunReleaseUpdateCommand } from "../cli/update-cli/update-command-admission-report.js";
import { prepareUpdateCommand } from "../cli/update-cli/update-command-run.js";
import * as configMutation from "../config/mutate.js";
import { mockSiblingSystemdGateway } from "../daemon/managed-gateway-sibling.test-support.js";
import * as nodeService from "../daemon/node-service.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import * as serviceFiles from "../daemon/systemd-service-files.js";
import * as packageFilesystem from "../infra/package-update-filesystem.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { toPublicUpdateRun } from "../infra/update-run-record.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import {
  isolateGitIdentity,
  writeFixtureFiles,
} from "../infra/update-runner-git-candidate.test-support.js";
import * as processExec from "../process/exec.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import * as launcherAttachment from "./attach-launcher.js";
import { runReleaseUpdateCli } from "./cli.js";
import * as installationIdentity from "./installation-identity.js";
import * as prepareGitModule from "./prepare-git.js";
import { executable, node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { readTrial, readUpdateLock, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as updateStore from "./store.js";
import * as targetModule from "./target.js";

const exec = promisify(execFile);
const servingVersion = "2026.11.20";
const targetVersion = "2026.11.21";

async function selectedRelease(failBuild = false) {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const fixture = await repository(failBuild, ">=1", true, undefined, undefined, servingVersion);
  const git = (...args: string[]) => exec("git", ["-C", fixture.checkout, ...args]);
  await git("config", "user.email", "prepare@example.invalid");
  await git("config", "user.name", "Prepare Fixture");
  await fs.writeFile(
    path.join(fixture.checkout, ".gitignore"),
    "dist/\nsteps.txt\nui-builds.txt\n",
  );
  await git("add", ".gitignore");
  await git("commit", "-m", "ignore generated build files");
  const servingSha = (await git("rev-parse", "HEAD")).stdout.trim();
  const prefix = resolvePrefix();
  let serving = path.join(prefix, "releases", "serving", "openclaw");
  await fs.mkdir(path.dirname(serving), { recursive: true });
  await git("worktree", "add", "--detach", serving, servingSha);
  serving = await fs.realpath(serving);
  await fs.mkdir(path.join(serving, "dist"));
  await fs.writeFile(
    path.join(serving, "dist", "build-info.json"),
    JSON.stringify({ commit: servingSha, buildId: "serving-build" }),
  );
  const packagePath = path.join(fixture.checkout, "package.json");
  const metadata = JSON.parse(await fs.readFile(packagePath, "utf8"));
  await fs.writeFile(packagePath, JSON.stringify({ ...metadata, version: targetVersion }));
  await git("add", "package.json");
  await git("commit", "-m", "next release");
  const targetSha = (await git("rev-parse", "HEAD")).stdout.trim();
  await git("push", "origin", "HEAD:main");
  let updater = path.join(root, "updater");
  await git("worktree", "add", "--detach", updater, targetSha);
  updater = await fs.realpath(updater);
  await fs.mkdir(path.join(updater, "dist"));
  await fs.writeFile(
    path.join(updater, "dist", "build-info.json"),
    JSON.stringify({ commit: targetSha, buildId: "updater-build" }),
  );
  await switchLink(path.relative(prefix, serving));
  await fs.appendFile(packagePath, "\n ");
  await fs.writeFile(path.join(fixture.checkout, "local-work.txt"), "uncommitted owner work\n");
  openOpenClawStateDatabase({ env: process.env });
  return { ...fixture, git, packagePath, prefix, serving, servingSha, updater, targetSha };
}

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
});

it("names the unwritable releases folder when the update lock cannot be created", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  openOpenClawStateDatabase({ env: process.env });
  const { runId } = await createUpdateRunAsync({ trigger: "control-ui" });
  vi.spyOn(updateStore, "acquireUpdateLock").mockRejectedValueOnce({ code: "EACCES" });
  await prepareUpdate({
    runId,
    runningRoot: root,
    runningVersion: servingVersion,
    channel: "stable",
  });
  expect(await getUpdateRunAsync(runId)).toMatchObject({
    reason: "prefix-not-writable",
    origin: { nextAction: expect.stringContaining(path.join("git-install", "releases")) },
  });
});

it.each([
  "admitted",
  "refused",
  "no-inventory",
  "published-before-error",
  "committed-package",
  "restored-package",
] as const)(
  "retains only an admitted first dev worktree under the original run (%s)",
  async (publication) => {
    const admit = publication !== "refused";
    if (publication === "published-before-error") {
      const publish = updateStore.createTrialPending;
      vi.spyOn(updateStore, "createTrialPending").mockImplementationOnce(async (...args) => {
        await publish(...args);
        throw Object.assign(new Error("fixture directory sync failed"), { code: "EIO" });
      });
    }
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const uninstalled = createMockGatewayService({ hasInstalledDefinition: async () => false });
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(uninstalled);
    vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(uninstalled);
    const { checkout, sha } = await repository(false, ">=1", { ok: admit, surfaces: [] });
    const prefix = resolvePrefix();
    const selectedPackage =
      publication === "committed-package" || publication === "restored-package";
    const serving = selectedPackage
      ? path.join(prefix, "releases", "package", "openclaw")
      : path.join(root, "npm-package");
    await fs.mkdir(serving, { recursive: true });
    await fs.writeFile(
      path.join(serving, "package.json"),
      JSON.stringify({ name: "openclaw", version: servingVersion }),
    );
    const overridden = "dist/operator.cjs";
    const added = "dist/operator-extra.cjs";
    const shippedBytes = "module.exports = 'shipped';\n";
    const localBytes = "module.exports = require('./operator-extra.cjs');\n";
    const candidateBytes =
      publication === "published-before-error" ? "module.exports = 'upstream';\n" : shippedBytes;
    await fs.mkdir(path.join(serving, "dist"));
    await fs.writeFile(path.join(serving, overridden), shippedBytes);
    if (publication !== "no-inventory") {
      await writePackageDistInventory(serving);
    }
    await fs.writeFile(path.join(serving, overridden), localBytes);
    await fs.writeFile(path.join(serving, added), "module.exports = 'local';\n");
    let releaseRoot = "";
    const git = (...args: string[]) => exec("git", ["-C", checkout, ...args]);
    openOpenClawStateDatabase({ env: process.env });
    if (selectedPackage) {
      const { runId } = await createUpdateRunAsync({ trigger: "cli", target: { kind: "package" } });
      await switchLink(serving);
      await writeTrial({
        v: 2,
        runId,
        phase: publication === "restored-package" ? "rolled-back" : "committed",
        target:
          publication === "restored-package"
            ? "releases/failed/openclaw"
            : path.relative(prefix, serving),
        previous:
          publication === "restored-package"
            ? path.relative(prefix, serving)
            : path.join(root, "npm-package"),
        version: servingVersion,
        createdAt: 0,
        attempts: 1,
      });
    }
    vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
    const { runId } = await createUpdateRunAsync({
      trigger: "cli",
      before: { version: servingVersion },
    });
    const built = vi.spyOn(prepareGitModule, "prepareGit").mockImplementation(async (params) => {
      expect(params).toMatchObject({ checkout, sha, runningRoot: await fs.realpath(serving) });
      expect(await readUpdateLock(prefix)).toMatchObject({ runId });
      releaseRoot = path.join(params.staging, "openclaw");
      await git("worktree", "add", "--detach", releaseRoot, sha);
      await fs.mkdir(path.join(releaseRoot, "dist"));
      await fs.writeFile(path.join(releaseRoot, overridden), candidateBytes);
      await fs.writeFile(
        path.join(releaseRoot, "dist", "build-info.json"),
        JSON.stringify({ buildId: "walker-build" }),
      );
      return { ok: true, releaseRoot, version: targetVersion };
    });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: serving,
      runningVersion: servingVersion,
      channel: "dev",
      firstDevSwitch: { reapplyLocalOverrides: true },
      node,
    });
    expect(built).toHaveBeenCalledOnce();
    const trial = await readTrial(prefix);
    if (trial) {
      releaseRoot = path.resolve(prefix, trial.target);
    }
    const record = await getUpdateRunAsync(runId);
    expect(record?.target).toMatchObject({ kind: "git", sha, version: targetVersion });
    const registered = (await git("worktree", "list", "--porcelain")).stdout;
    if (admit) {
      expect(outcome).toMatchObject({
        status: "pending",
        record: { runId, phase: "activating" },
      });
      expect(trial).toMatchObject({
        runId,
        phase: "pending",
        previous: await fs.realpath(serving),
        target: path.relative(prefix, releaseRoot),
        buildId: "walker-build",
      });
      expect(record?.after).toMatchObject({ sha, version: targetVersion, buildId: "walker-build" });
      assert(trial, "Missing pending trial");
      const selected = path.resolve(prefix, trial.target);
      expect(await fs.readFile(path.join(selected, overridden), "utf8")).toBe(
        publication === "no-inventory" || publication === "published-before-error"
          ? candidateBytes
          : localBytes,
      );
      if (publication === "published-before-error" || publication === "no-inventory") {
        const settled = await settleTrialHistory({
          ...trial,
          phase: "committed",
          outcome: { status: "succeeded", at: Date.now() },
        });
        expect(settled?.status).toBe("succeeded");
        assert(settled, "Missing settled run");
        const summary = renderUpdateRunSummary(toPublicUpdateRun(settled));
        expect(summary).toContain(
          publication === "no-inventory" ? "no content inventory" : overridden,
        );
        expect(summary).toContain("Recovery bundle:");
        await expect(fs.stat(path.join(selected, added))).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const { stdout } = await exec(node, ["-p", "require('./dist/operator.cjs')"], {
          cwd: selected,
        });
        expect(stdout.trim()).toBe("local");
      }
      expect(await fs.readFile(path.join(serving, overridden), "utf8")).toBe(localBytes);
      const recovery = path.join(root, "state", "update-recovery");
      const [bundle] = await fs.readdir(recovery);
      assert(bundle, "Missing recovery bundle");
      expect(await fs.readFile(path.join(recovery, bundle, "files", overridden), "utf8")).toBe(
        localBytes,
      );
      expect(registered).toContain(`worktree ${releaseRoot}\n`);
    } else {
      expect(outcome).toMatchObject({ status: "failed", reason: "release-check-failed" });
      expect(trial).toBeNull();
      expect(registered).not.toContain(releaseRoot);
      await expect(fs.stat(releaseRoot)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it("refuses full integrity on a forward switch without publishing or replaying edits", async () => {
  const serving = path.join(root, "npm-package");
  const state = path.join(root, "state");
  const config = path.join(root, "openclaw.json");
  const savedConfig = JSON.stringify({ update: { channel: "stable" } });
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", config);
  await fs.writeFile(config, savedConfig);
  await fs.mkdir(path.join(serving, "dist"), { recursive: true });
  await writeFixtureFiles(serving, {
    "package.json": JSON.stringify({ name: "openclaw", version: servingVersion }),
    "dist/local.cjs": "trusted edit",
  });
  const service = createMockGatewayService({ hasInstalledDefinition: async () => false });
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(service);
  vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(service);
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(serving);
  await repository(false, ">=1", true);
  const releaseRoot = path.join(resolvePrefix(), "releases");
  openOpenClawStateDatabase({ env: process.env });
  const before = await listUpdateRunsAsync();
  for (const reapplyLocalOverrides of [false, true]) {
    const opts = {
      channel: "dev",
      yes: true,
      restart: false,
      fullIntegrityCheck: true,
      reapplyLocalOverrides,
    };
    const error = await tryRunReleaseUpdateCommand(opts, await prepareUpdateCommand(opts)).catch(
      (cause: unknown) => cause,
    );
    assert(error instanceof Error, "Expected the forward switch to refuse full integrity");
    expect(error.message).toContain("Retry without --full-integrity-check");
    if (reapplyLocalOverrides) {
      expect(error.message).toContain("keep --reapply-local-overrides");
    }
    expect(error.message).toMatch(
      /after the dev Gateway starts.*openclaw doctor --fix --full-integrity-check.*remaining migrations/is,
    );
    expect(error.message).toContain("already-current database");
    expect(await listUpdateRunsAsync()).toEqual(before);
    expect(await fs.readFile(config, "utf8")).toBe(savedConfig);
    expect(await fs.readFile(path.join(serving, "dist/local.cjs"), "utf8")).toBe("trusted edit");
    expect(await readTrial()).toBeNull();
    for (const absent of [
      releaseRoot,
      path.join(state, "update-recovery"),
      path.join(resolvePrefix(), "openclaw"),
    ]) {
      await expect(fs.stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }
});

it.each(["unbuildable", "older-schema"] as const)(
  "refuses a first dev switch to an %s target without walking back or publishing",
  async (failure) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const service = createMockGatewayService({ hasInstalledDefinition: async () => false });
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(service);
    vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(service);
    const { checkout } = await repository(
      failure === "unbuildable",
      ">=1",
      true,
      failure === "older-schema" ? { state: 1, agent: 1 } : undefined,
    );
    vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
    const serving = path.join(root, "npm-package");
    await fs.mkdir(serving);
    await writeFixtureFiles(serving, {
      "package.json": JSON.stringify({ name: "openclaw", version: servingVersion }),
    });
    openOpenClawStateDatabase({ env: process.env });
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: serving,
      runningVersion: servingVersion,
      channel: "dev",
      firstDevSwitch: {},
      node,
    });
    expect(outcome).toMatchObject(
      failure === "unbuildable"
        ? {
            status: "failed",
            message: expect.stringContaining("Run `openclaw update --channel dev` again"),
          }
        : { status: "failed", reason: "database-schema-preflight" },
    );
    expect(await readTrial()).toBeNull();
    expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
  },
);

it.each([
  ["an unstarted first dev switch", "pending", false],
  ["an unstarted first dev switch whose package folder is gone", "pending", true],
  ["a rolled-back first dev switch whose package folder is gone", "rolled-back", true],
] as const)("replaces %s when the package switches to dev again", async (_name, phase, moved) => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const service = createMockGatewayService({ hasInstalledDefinition: async () => false });
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(service);
  vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(service);
  const { checkout, sha } = await repository(false, ">=1", true);
  vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
  let serving = path.join(await fs.realpath(root), "npm-package");
  const installPackage = async () => {
    await fs.mkdir(serving);
    await writeFixtureFiles(serving, {
      "package.json": JSON.stringify({ name: "openclaw", version: servingVersion }),
    });
  };
  await installPackage();
  openOpenClawStateDatabase({ env: process.env });
  vi.spyOn(prepareGitModule, "prepareGit").mockImplementation(async (params) => {
    if (runs.length === 2) {
      expect(await fs.realpath(slot)).toBe(serving);
      expect((await readTrial())?.runId).toBe(runs[0]);
    }
    const releaseRoot = path.join(params.staging, "openclaw");
    await exec("git", ["-C", checkout, "worktree", "add", "--detach", releaseRoot, sha]);
    return { ok: true, releaseRoot, version: targetVersion };
  });
  const runs: string[] = [];
  const slot = path.join(root, "state", "git-install", "openclaw");
  for (let attempt = 0; attempt < 2; attempt++) {
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    runs.push(runId);
    expect(
      await prepareUpdate({
        runId,
        runningRoot: serving,
        runningVersion: servingVersion,
        channel: "dev",
        firstDevSwitch: {},
        node,
      }),
    ).toMatchObject({ status: "pending" });
    if (attempt === 0 && moved) {
      const trial = (await readTrial())!;
      expect(await fs.realpath(slot)).toBe(serving);
      await fs.rm(serving, { recursive: true });
      serving = path.join(path.dirname(serving), "other-npm-package");
      await installPackage();
      await expect(fs.realpath(slot)).rejects.toMatchObject({ code: "ENOENT" });
      if (phase === "rolled-back") {
        await writeTrial({ ...trial, phase, outcome: { status: phase, at: Date.now() } });
      }
    }
  }
  expect(await fs.realpath(slot)).toBe(serving);
  expect(await readTrial()).toMatchObject({ runId: runs[1], phase: "pending" });
  if (phase === "pending") {
    expect(await getUpdateRunAsync(runs[0]!)).toMatchObject({
      status: "failed",
      reason: "interrupted",
    });
  }
});

describe("preparing the selected Git release", () => {
  it.each([false, true])(
    "leaves the saved dev channel untouched during exact-tag preparation (build fails: %s)",
    async (failBuild) => {
      const fixture = await selectedRelease(failBuild);
      const configPath = path.join(root, "state", "openclaw.json");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      const original = JSON.stringify({ update: { channel: "dev", checkOnStart: false } });
      await fs.writeFile(configPath, original);
      const before = await fs.stat(configPath);
      const tag = `v${targetVersion}`;
      await fixture.git("tag", tag, fixture.targetSha);
      await fixture.git("push", "origin", `refs/tags/${tag}`);
      const exitCode = process.exitCode;
      try {
        await runReleaseUpdateCli({
          runningRoot: fixture.serving,
          channel: "dev",
          storedChannel: "dev",
          gitTag: tag,
          yes: true,
          json: true,
          restart: false,
          timeoutMs: 60_000,
        });
      } finally {
        process.exitCode = exitCode;
      }
      const [record] = await listUpdateRunsAsync();
      expect(record?.target.sha).toBe(fixture.targetSha);
      if (failBuild) {
        expect(record?.status).toBe("failed");
        expect(record?.steps).toContainEqual(
          expect.objectContaining({ step: "prepare:build", status: "failed" }),
        );
        expect(await readTrial()).toBeNull();
      } else {
        const trial = await readTrial();
        expect(trial).toMatchObject({ runId: record?.runId, phase: "pending", attempts: 0 });
        const prepared = path.resolve(fixture.prefix, trial!.target);
        expect((await fixture.git("-C", prepared, "rev-parse", "HEAD")).stdout.trim()).toBe(
          fixture.targetSha,
        );
      }
      expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.serving);
      expect(await fs.readFile(configPath, "utf8")).toBe(original);
      expect((await fs.stat(configPath)).mtimeMs).toBe(before.mtimeMs);
    },
  );

  it.each([
    { target: "serving", restart: true, reason: "already-current" },
    { target: "newer", restart: true, reason: "gateway-credentials-unavailable" },
    { target: "newer", restart: false, reason: undefined },
  ])(
    "needs the Gateway credential only for a pin that restarts it ($target, restart=$restart)",
    async ({ target, restart, reason }) => {
      const fixture = await selectedRelease();
      const configPath = path.join(root, "state", "openclaw.json");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      vi.stubEnv("UPDATE_TEST_GATEWAY_TOKEN", undefined);
      const gateway = { auth: { mode: "token", token: "${UPDATE_TEST_GATEWAY_TOKEN}" } };
      const raw = `// kept\n${JSON.stringify({ gateway, update: { channel: "stable" } })}`;
      await fs.writeFile(configPath, raw);
      const refused = reason === "gateway-credentials-unavailable";
      const previousExit = process.exitCode;
      try {
        await runReleaseUpdateCli({
          runningRoot: fixture.serving,
          channel: "dev",
          storedChannel: "stable",
          sha: target === "serving" ? fixture.servingSha : fixture.targetSha,
          yes: true,
          json: true,
          restart,
          timeoutMs: 60_000,
        });
        expect(process.exitCode).toBe(refused ? 1 : 0);
      } finally {
        process.exitCode = previousExit;
      }
      const [record] = await listUpdateRunsAsync();
      expect(record?.reason ?? undefined).toBe(reason);
      expect(record?.steps.some(({ step }) => step.startsWith("prepare:"))).toBe(!restart);
      expect((await readTrial())?.phase).toBe(restart ? undefined : "pending");
      const config = await fs.readFile(configPath, "utf8");
      if (refused) {
        expect(config).toBe(raw);
        expect(await fs.readdir(path.join(fixture.prefix, "releases"))).toEqual(["serving"]);
        expect(record?.origin.nextAction).toContain("UPDATE_TEST_GATEWAY_TOKEN");
      } else {
        expect(JSON.parse(config)).toMatchObject({ gateway, update: { channel: "dev" } });
      }
    },
  );

  it("records a timeout from the admission check before it prepares a release", async () => {
    const fixture = await selectedRelease();
    const run = await createUpdateRunAsync({ trigger: "cli" });

    const outcome = await prepareUpdate({
      runId: run.runId,
      runningRoot: fixture.serving,
      runningVersion: servingVersion,
      channel: "dev",
      node,
      admitTarget: async () => {
        throw new UpdatePreMutationError("timeout", "Out of time.");
      },
    });

    expect(outcome).toMatchObject({
      status: "failed",
      reason: "timeout",
      message: "The update timed out. No new version was activated. Run the update again.",
    });
    expect(await fs.readdir(path.join(fixture.prefix, "releases"))).toEqual(["serving"]);
  });

  it("records the checkout version after resolving a first local pin", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("GIT_COMMIT", "a".repeat(40));
    const { checkout, sha } = await repository(false, ">=1", true);
    openOpenClawStateDatabase({ env: process.env });
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const result = await prepareUpdate({
      runId,
      runningRoot: checkout,
      runningVersion: servingVersion,
      channel: "dev",
      sha,
      gitPin: { ref: sha, yes: true, json: true },
      node,
    });
    expect(result.status).toBe("pending");
    expect((await getUpdateRunAsync(runId))?.before.version).toBe(servingVersion);
  });

  it("requires consent before preparing an older SHA, with or without restart or a channel", async () => {
    const fixture = await selectedRelease();
    const newer = path.join(fixture.prefix, "releases", "newer", "openclaw");
    await fixture.git("worktree", "add", "--detach", newer, fixture.targetSha);
    await switchLink(path.relative(fixture.prefix, newer));
    await fixture.git("-C", fixture.updater, "switch", "-c", "operator");
    const previousExit = process.exitCode;
    try {
      const options = {
        runningRoot: fixture.updater,
        restart: false,
        json: true,
        storedChannel: "dev",
      } as const;
      await fixture.git("tag", "-a", "older", "-m", "release", fixture.servingSha);
      const tag = (await fixture.git("rev-parse", "refs/tags/older")).stdout.trim();
      for (const sha of ["a".repeat(40), tag]) {
        await runReleaseUpdateCli({ ...options, sha });
        const [rejected] = await listUpdateRunsAsync();
        expect(rejected?.reason).toBe("no-target");
        expect(rejected?.before.version).toBeUndefined();
      }
      const routes = [
        { restart: false },
        { restart: true },
        { restart: true, channel: "dev" },
      ] as const;
      for (const route of routes) {
        await runReleaseUpdateCli({ ...options, ...route, sha: fixture.servingSha });
        expect((await listUpdateRunsAsync())[0]).toMatchObject({
          reason: "downgrade-confirmation-required",
          before: { version: targetVersion },
        });
        expect(await readTrial()).toBeNull();
      }
    } finally {
      process.exitCode = previousExit;
    }
  });

  it("updates from the selected release when a finished trial names another one", async () => {
    const fixture = await selectedRelease();
    const previous = await createUpdateRunAsync({ trigger: "cli" });
    await writeTrial({
      v: 2,
      runId: previous.runId,
      phase: "rolled-back",
      target: path.relative(fixture.prefix, fixture.updater),
      previous: path.relative(fixture.prefix, fixture.updater),
      version: targetVersion,
      buildId: "candidate-build",
      createdAt: 0,
      attempts: 2,
      reported: true,
      outcome: { status: "rolled-back", reason: "candidate failed to start", at: Date.now() },
    });
    const run = await createUpdateRunAsync({ trigger: "cli" });

    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: fixture.updater,
        runningVersion: targetVersion,
        channel: "dev",
        sha: fixture.targetSha,
        node,
      }),
    ).toMatchObject({ status: "pending" });
    expect(await readTrial()).toMatchObject({
      runId: run.runId,
      phase: "pending",
      previous: fixture.serving,
    });
  });

  it.each(["committed", "rolled-back"] as const)(
    "settles a %s trial before replacing its only receipt",
    async (phase) => {
      const fixture = await selectedRelease();
      const committed = phase === "committed";
      const previous = await createUpdateRunAsync({
        trigger: "cli",
        after: { version: committed ? servingVersion : targetVersion, buildId: "candidate-build" },
      });
      await writeTrial({
        v: 2,
        runId: previous.runId,
        phase,
        target: path.relative(fixture.prefix, committed ? fixture.serving : fixture.updater),
        previous: path.relative(fixture.prefix, fixture.serving),
        version: committed ? servingVersion : targetVersion,
        buildId: committed ? "serving-build" : "candidate-build",
        createdAt: 0,
        attempts: 1,
        reported: true,
        outcome: {
          status: committed ? "succeeded" : "rolled-back",
          reason: committed ? undefined : "candidate failed to start",
          stderrTail: committed ? undefined : "candidate startup failed",
          at: Date.now(),
        },
      });
      const run = await createUpdateRunAsync({ trigger: "cli" });

      expect(
        await prepareUpdate({
          runId: run.runId,
          runningRoot: fixture.updater,
          runningVersion: targetVersion,
          channel: "dev",
          sha: fixture.targetSha,
          node,
        }),
      ).toMatchObject({ status: "pending" });

      expect(await readTrial()).toMatchObject({ runId: run.runId, phase: "pending" });
      const finished = await getUpdateRunAsync(previous.runId);
      expect(finished).toMatchObject({
        status: committed ? "succeeded" : "failed",
        phase: "finished",
        after: {
          version: committed ? servingVersion : targetVersion,
          buildId: committed ? "serving-build" : "candidate-build",
        },
      });
      expect(finished?.verification.booted).toBeUndefined();
      expect(finished?.verification.serviceRunning).toBeUndefined();
      expect(finished?.verification.coreReady).toBeUndefined();
      if (!committed) {
        expect(finished?.reason).toContain("candidate failed to start");
        expect(finished?.steps).toContainEqual(
          expect.objectContaining({
            step: "diagnostic:startup",
            detail: "candidate startup failed",
          }),
        );
      }
      expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.serving);
      expect(await fs.readFile(path.join(fixture.checkout, "local-work.txt"), "utf8")).toBe(
        "uncommitted owner work\n",
      );
    },
  );

  it.each(["implicit", "merge", "conflicting tip", "pinned"] as const)(
    "prepares the %s dev target without rewriting local branches",
    async (selection) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const { checkout, source, sha: base } = await repository(false, ">=999", true);
      const git = async (cwd: string, ...args: string[]) =>
        (await exec("git", ["-C", cwd, ...args])).stdout.trim();
      await fs.writeFile(path.join(source, "upstream.txt"), "upstream change");
      await git(source, "add", ".");
      await git(source, "commit", "-m", "upstream change");
      const candidate = await git(source, "rev-parse", "HEAD");
      await git(checkout, "config", "user.name", "Prepare Fixture");
      await git(checkout, "config", "user.email", "prepare@example.invalid");
      if (selection === "conflicting tip") {
        const manifest = path.join(checkout, "package.json");
        const metadata = JSON.parse(await fs.readFile(manifest, "utf8"));
        await fs.writeFile(manifest, JSON.stringify({ ...metadata, engines: { node: ">=2" } }));
        vi.stubEnv("GIT_COMMITTER_DATE", "2020-01-01T00:00:00Z");
        await git(checkout, "commit", "-am", "first local engine change");
        await git(source, "fetch", checkout, "main");
        await git(
          source,
          "merge",
          "--no-ff",
          "-s",
          "ours",
          "-m",
          "keep upstream engine",
          "FETCH_HEAD",
        );
      }
      await git(source, "push", path.join(root, "remote.git"), "HEAD:main");
      const upstream = await git(source, "rev-parse", "HEAD");

      await git(checkout, "config", "rebase.updateRefs", "true");
      const manifest = path.join(checkout, "package.json");
      const metadata = JSON.parse(await fs.readFile(manifest, "utf8"));
      await fs.writeFile(manifest, JSON.stringify({ ...metadata, engines: { node: ">=1" } }));
      await fs.appendFile(
        path.join(checkout, "build.cjs"),
        ";fs.copyFileSync('upstream.txt', 'dist/combined');" +
          "fs.writeFileSync('dist/build-info.json', JSON.stringify({buildId:'fixture-build'," +
          "commit:process.env.GIT_COMMIT}));",
      );
      await git(checkout, "commit", "-am", "local main build");
      if (selection === "merge") {
        await git(checkout, "switch", "-c", "side", base);
        await fs.writeFile(path.join(checkout, "side.txt"), " + side");
        await git(checkout, "add", "side.txt");
        await git(checkout, "commit", "-m", "side customization");
        await git(checkout, "switch", "main");
        await git(checkout, "merge", "--no-ff", "--no-commit", "side");
        await fs.appendFile(
          path.join(checkout, "build.cjs"),
          "fs.appendFileSync('dist/combined', fs.readFileSync('side.txt') + ' + merge only');",
        );
        await git(checkout, "commit", "-am", "integrate side customization into the build");
      }
      await git(checkout, "switch", "-c", "private");
      await fs.writeFile(path.join(checkout, "private.txt"), "not part of the update");
      await git(checkout, "add", ".");
      await git(checkout, "commit", "-m", "private work");
      const ownerRefs = await git(checkout, "show-ref", "--heads");
      const noIdentity = selection === "merge" || selection === "implicit";
      isolateGitIdentity();
      vi.stubEnv("EMAIL", undefined);
      if (noIdentity) {
        vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "empty-gitconfig"));
        vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
        await git(checkout, "config", "--unset", "user.name");
        await git(checkout, "config", "--unset", "user.email");
        await git(checkout, "config", "user.useConfigOnly", "true");
        await expect(git(checkout, "var", "GIT_COMMITTER_IDENT")).rejects.toMatchObject({
          code: 128,
        });
      }

      vi.stubEnv("GIT_COMMIT", selection === "pinned" ? base : upstream);
      vi.stubEnv("GIT_COMMITTER_DATE", "2026-11-29T01:00:00Z");
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const update = {
        runningRoot: checkout,
        runningVersion: targetVersion,
        channel: "dev" as const,
        node,
      };
      const result = await prepareUpdate({
        ...update,
        runId: run.runId,
        ...(selection === "pinned" ? { sha: upstream } : {}),
      });
      expect(await git(checkout, "show-ref", "--heads")).toBe(ownerRefs);
      expect(await git(checkout, "status", "--porcelain")).toBe("");
      if (selection === "pinned") {
        expect(result).toMatchObject({ status: "failed", reason: "node-engine-mismatch" });
        expect((await getUpdateRunAsync(run.runId))?.target?.sha).toBe(upstream);
        expect(await readTrial()).toBeNull();
        return;
      }
      expect(result.status).toBe("pending");
      const release = path.resolve(resolvePrefix(), (await readTrial())!.target);
      expect(await fs.readFile(path.join(release, "dist", "combined"), "utf8")).toBe(
        selection === "merge" ? "upstream change + side + merge only" : "upstream change",
      );
      await expect(fs.access(path.join(release, "private.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const head = await git(release, "rev-parse", "HEAD");
      expect(await git(release, "show", "-s", "--format=%cn <%ce>", head)).toBe(
        noIdentity ? "OpenClaw <openclaw@localhost>" : "Prepare Fixture <prepare@example.invalid>",
      );
      if (noIdentity) {
        await expect(git(checkout, "var", "GIT_COMMITTER_IDENT")).rejects.toMatchObject({
          code: 128,
        });
      }
      if (selection !== "conflicting tip") {
        expect(await git(release, "rev-parse", "HEAD^1")).toBe(candidate);
      }
      if (selection === "merge") {
        expect(await git(release, "rev-parse", "HEAD^2")).toBe(
          await git(checkout, "rev-parse", "main"),
        );
      }
      if (selection === "conflicting tip") {
        expect(await git(release, "merge-base", upstream, head)).toBe(candidate);
      }
      expect((await getUpdateRunAsync(run.runId))?.target?.sha).toBe(head);

      if (selection !== "implicit") {
        return;
      }

      vi.stubEnv("GIT_COMMITTER_DATE", "2026-11-30T01:00:00Z");
      const trial = (await readTrial())!;
      await switchLink(trial.target);
      await writeTrial({ ...trial, phase: "committed" });
      const repeat = await createUpdateRunAsync({ trigger: "cli" });
      expect(await prepareUpdate({ ...update, runId: repeat.runId })).toMatchObject({
        status: "current",
      });
      const repeated = await getUpdateRunAsync(repeat.runId);
      expect(repeated?.target.sha).not.toBe(head);
      expect(repeated?.steps.some(({ step }) => step === "prepare:install")).toBe(false);
    },
  );

  const pinScenarios = ["switched", "unreadable", "confirmed", "late answer", "slow channel write"];
  it.each([...pinScenarios, "slow channel write without --timeout"])(
    "decides Git pin consent after the locked tag lookup (%s)",
    async (scenario) => {
      const fixture = await selectedRelease();
      const configPath = path.join(root, "state", "openclaw.json");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      await fs.writeFile(configPath, JSON.stringify({ update: { channel: "stable" } }));
      const tag = `v${servingVersion}`;
      await fixture.git("tag", tag, fixture.servingSha);
      await fixture.git("push", "origin", `refs/tags/${tag}`);
      const next = path.join(fixture.prefix, "releases", "next", "openclaw");
      let lockedRunId: string | undefined;
      const slowWrite = scenario.startsWith("slow channel write");
      const timeoutMs = scenario.endsWith("without --timeout") ? undefined : 60_000;
      const limitMs = timeoutMs ?? 45 * 60_000;
      const now = Date.now;
      const expire = () => vi.spyOn(Date, "now").mockImplementation(() => now() + limitMs + 1);
      const mutate = configMutation.mutateConfigFileWithRetry;
      const channelWrite = vi.spyOn(configMutation, "mutateConfigFileWithRetry");
      if (scenario === "late answer") {
        vi.spyOn(shared, "requestUpdateDowngradeConfirmation").mockImplementationOnce(async () => {
          expire();
          return "confirmed";
        });
      } else if (slowWrite) {
        channelWrite.mockImplementationOnce(async (...args) => {
          const result = await mutate(...args);
          expire();
          return result;
        });
      }
      const actual = processExec.runCommandWithTimeout;
      if (scenario === "switched") {
        await fixture.git("worktree", "add", "--detach", next, fixture.targetSha);
      } else {
        vi.spyOn(installationIdentity, "readGitPinInstallation").mockResolvedValue({
          root: fixture.serving,
          version: null,
        });
      }
      const allocate = vi.spyOn(updateStore, "allocateStaging");
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (...args) => {
        const result = await actual(...args);
        if (args[0].includes("ls-remote")) {
          lockedRunId = (await readUpdateLock())?.runId;
          if (scenario === "switched") {
            await switchLink(next);
          }
        }
        return result;
      });
      const exitCode = process.exitCode;
      try {
        await runReleaseUpdateCli({
          runningRoot: fixture.checkout,
          channel: "dev",
          storedChannel: "stable",
          gitTag: tag,
          yes: scenario === "confirmed" || slowWrite,
          json: true,
          restart: false,
          timeoutMs,
        });
      } finally {
        process.exitCode = exitCode;
      }
      assert(lockedRunId, "Expected the release tag lookup to hold the update lock");
      if (scenario === "confirmed") {
        expect(await readTrial()).toMatchObject({ runId: lockedRunId, phase: "pending" });
        expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe("dev");
        return;
      }
      if (slowWrite) {
        const config = JSON.parse(await fs.readFile(configPath, "utf8"));
        expect(config.update.channel).toBe("stable");
      } else {
        expect(channelWrite).not.toHaveBeenCalled();
      }
      expect(allocate).not.toHaveBeenCalled();
      const record = await getUpdateRunAsync(lockedRunId);
      if (scenario === "unreadable") {
        expect(record?.before.version).toBeNull();
      }
      expect(record?.reason).toBe(
        scenario === "late answer" || slowWrite ? "timeout" : "downgrade-confirmation-required",
      );
      expect(await readTrial()).toBeNull();
    },
  );

  it.each(["serving", "updater", "checkout"] as const)(
    "preserves the dirty repository and running release when invoked by %s",
    async (invoker) => {
      const fixture = await selectedRelease();
      vi.stubEnv("GIT_COMMIT", invoker === "serving" ? fixture.servingSha : fixture.targetSha);
      const entry = path.join(fixture.checkout, "dist", "entry.mjs");
      if (invoker === "checkout") {
        await fs.mkdir(path.dirname(entry));
        await fs.copyFile(
          new URL("../../release-launcher-forward.mjs", import.meta.url),
          path.join(fixture.checkout, "release-launcher-forward.mjs"),
        );
        await fs.writeFile(
          entry,
          'import { forwardToReleaseLauncher } from "../release-launcher-forward.mjs";\n' +
            'if (!(await forwardToReleaseLauncher(new URL("../", import.meta.url)))) console.log("source-checkout");\n',
        );
        await fs.writeFile(
          path.join(fixture.serving, "dist", "entry.js"),
          'console.log("selected-release");\n',
        );
      }
      const ownerContents = await fs.readFile(fixture.packagePath);
      const ownerStatus = (await fixture.git("status", "--porcelain")).stdout;
      const run = await createUpdateRunAsync({
        trigger: "cli",
        before: { version: invoker === "serving" ? servingVersion : targetVersion },
      });

      const update = {
        runId: run.runId,
        runningRoot: fixture[invoker],
        runningVersion: invoker === "serving" ? servingVersion : targetVersion,
        channel: "dev",
        sha: fixture.targetSha,
        node,
      } satisfies Parameters<typeof prepareUpdate>[0];
      const result = await prepareUpdate(update);

      expect(result.status).toBe("pending");
      expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.serving);
      const trial = await readTrial();
      expect(trial).toMatchObject({ phase: "pending", version: targetVersion });
      expect(path.resolve(fixture.prefix, trial!.previous)).toBe(fixture.serving);
      expect((await getUpdateRunAsync(run.runId))?.before).toMatchObject({
        version: servingVersion,
        sha: fixture.servingSha,
        buildId: "serving-build",
      });
      expect(await fs.readFile(fixture.packagePath)).toEqual(ownerContents);
      expect((await fixture.git("status", "--porcelain")).stdout).toBe(ownerStatus);
      expect(await fs.readFile(path.join(fixture.checkout, "local-work.txt"), "utf8")).toBe(
        "uncommitted owner work\n",
      );
      const worktrees = (await fixture.git("worktree", "list", "--porcelain")).stdout;
      expect(worktrees).toContain(`worktree ${fixture.serving}\n`);
      expect(worktrees).toContain(`worktree ${fixture.updater}\n`);
      if (invoker === "checkout") {
        expect((await exec(node, [entry, "--version"])).stdout.trim()).toBe("selected-release");
        const pin = await createUpdateRunAsync({ trigger: "cli" });
        await prepareUpdate({
          ...update,
          runId: pin.runId,
          sha: fixture.servingSha,
          gitPin: { ref: fixture.servingSha, yes: true, json: true },
        });
        const next = path.resolve(fixture.prefix, (await readTrial())!.target);
        expect((await fixture.git("-C", next, "rev-parse", "HEAD")).stdout.trim()).toBe(
          fixture.servingSha,
        );
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "refuses a release-pinned systemd ExecStart before preparing until the launcher is restored",
    async () => {
      const { prefix, serving, updater, targetSha } = await selectedRelease();
      const stateAlias = path.join(root, "state-alias");
      await fs.symlink(path.dirname(prefix), stateAlias);
      vi.stubEnv("OPENCLAW_STATE_DIR", stateAlias);
      const launcher = path.join(resolvePrefix(), "openclaw-launcher.mjs");
      await fs.writeFile(launcher, "// resident launcher fixture\n");
      const current = path.relative(prefix, serving);
      await writeTrial({
        v: 2,
        runId: "prior",
        phase: "committed",
        target: current,
        previous: current,
        version: servingVersion,
        createdAt: 1,
        attempts: 1,
      });
      const previousTrial = await readTrial();
      const releases = path.join(prefix, "releases");
      const previousReleases = await fs.readdir(releases);
      const pinned = path.join(serving, "dist", "index.js");
      await fs.writeFile(pinned, "");
      const alias = path.join(root, "gateway-entry");
      await fs.symlink(pinned, alias);
      const sourcePath = path.join(root, ".config/systemd/user/openclaw-gateway.service");
      const dropIn = sourcePath + ".d/operator.conf";
      const override = `[Service]\nExecStart=\nExecStart=${node} ${alias} gateway\n`;
      await fs.mkdir(path.dirname(dropIn), { recursive: true });
      const baseUnit = `[Service]\nExecStart=${node} ${launcher} gateway\n`;
      await fs.writeFile(sourcePath, baseUnit);
      await fs.writeFile(dropIn, override);
      const readLocation = vi.spyOn(serviceFiles, "readSystemdServiceCommandLocation");
      const update = async (entry: string) => {
        readLocation.mockResolvedValue({
          kind: "command",
          command: { sourcePath, programArguments: [node, entry, "gateway"] },
        });
        const { runId } = await createUpdateRunAsync({ trigger: "cli" });
        const result = await prepareUpdate({
          runId,
          runningRoot: updater,
          runningVersion: targetVersion,
          channel: "dev",
          sha: targetSha,
          node,
        });
        return { result, record: await getUpdateRunAsync(runId) };
      };
      const blocked = await update(alias);
      expect(blocked.result).toMatchObject({ status: "failed", reason: "service-pins-release" });
      expect(blocked.record).toMatchObject({
        status: "failed",
        phase: "finished",
        origin: { nextAction: expect.stringContaining("ExecStart") },
      });
      expect(blocked.result).toMatchObject({ message: expect.stringContaining(launcher) });
      expect(blocked.record?.origin.nextAction).toContain(
        "~/state-alias/git-install/openclaw-launcher.mjs",
      );
      expect(blocked.record?.origin.nextAction).toContain("drop-in");
      expect(blocked.record?.steps.filter(({ step }) => step.startsWith("prepare:"))).toEqual([]);
      expect(await fs.readdir(releases)).toEqual(previousReleases);
      expect(await readTrial()).toEqual(previousTrial);
      expect(await fs.readFile(sourcePath, "utf8")).toBe(baseUnit);
      expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(serving);
      expect(await fs.readFile(dropIn, "utf8")).toBe(override);
      expect((await update(launcher)).result.status).toBe("pending");
      expect(await readTrial()).toMatchObject({
        phase: "pending",
        attempts: 0,
        version: targetVersion,
      });
    },
  );

  it.skipIf(process.platform !== "linux").each(["before staging", "at publication"] as const)(
    "refuses a live sibling Gateway on the release slot %s until it stops",
    async (observed) => {
      const { prefix, serving, updater, targetSha } = await selectedRelease();
      const slot = path.join(prefix, "openclaw");
      await fs.writeFile(path.join(serving, "dist", "index.js"), "");
      const sibling = mockSiblingSystemdGateway({
        prefix,
        unitDir: path.join(root, ".config/systemd/user"),
      });
      sibling.live = observed === "before staging";
      const publish = updateStore.publishStaging;
      vi.spyOn(updateStore, "publishStaging").mockImplementation(async (staging) => {
        const published = await publish(staging);
        sibling.live ||= observed === "at publication";
        return published;
      });
      const releases = path.join(prefix, "releases");
      const previousReleases = await fs.readdir(releases);
      const update = async () => {
        const { runId } = await createUpdateRunAsync({ trigger: "cli" });
        const result = await prepareUpdate({
          runId,
          runningRoot: updater,
          runningVersion: targetVersion,
          channel: "dev",
          sha: targetSha,
          node,
        });
        return { result, record: await getUpdateRunAsync(runId) };
      };

      const blocked = await update();
      expect(blocked.result).toMatchObject({
        status: "failed",
        reason: "runtime-artifact-publication",
        message: expect.stringContaining('Gateway "sibling" still uses this installation.'),
      });
      if (observed === "before staging") {
        expect(blocked.record?.steps.filter(({ step }) => step.startsWith("prepare:"))).toEqual([]);
      }
      expect(await readTrial()).toBeNull();
      expect(await fs.readdir(releases)).toEqual(previousReleases);
      expect(await fs.realpath(slot)).toBe(serving);

      sibling.live = false;
      vi.mocked(updateStore.publishStaging).mockImplementation(publish);
      expect((await update()).result).toMatchObject({ status: "pending" });
      expect(await readTrial()).toMatchObject({ phase: "pending", version: targetVersion });
      expect(await fs.realpath(slot)).toBe(serving);
    },
  );

  it("refuses changes in the selected running release", async () => {
    const fixture = await selectedRelease();
    vi.stubEnv("GIT_COMMIT", fixture.targetSha);
    await fs.appendFile(path.join(fixture.serving, "package.json"), "\n ");
    const run = await createUpdateRunAsync({ trigger: "cli", before: { version: targetVersion } });

    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: fixture.updater,
        runningVersion: targetVersion,
        channel: "dev",
        sha: fixture.targetSha,
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "dirty" });
    expect(await readTrial()).toBeNull();
    expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.serving);
  });

  it.each([
    "owned-marker",
    "foreign-marker",
    "missing-slot",
    "missing-previous",
    "first-pending",
  ] as const)("handles a source rollback with %s without adopting the updater", async (state) => {
    const fixture = await selectedRelease();
    vi.stubEnv("GIT_COMMIT", fixture.targetSha);
    let restored = path.join(root, "restored");
    await fixture.git("worktree", "add", "--detach", restored, fixture.servingSha);
    restored = await fs.realpath(restored);
    await fs.cp(path.join(fixture.serving, "dist"), path.join(restored, "dist"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(restored, ".openclaw-launcher"),
      `${path.join(fixture.prefix, state === "foreign-marker" ? "other-launcher.mjs" : "openclaw-launcher.mjs")}\n`,
    );
    await switchLink(path.relative(fixture.prefix, restored));
    await writeTrial({
      v: 2,
      runId: "rolled-back-update",
      phase: state === "first-pending" ? "pending" : "rolled-back",
      target: path.relative(fixture.prefix, fixture.serving),
      previous: path.relative(
        fixture.prefix,
        state === "missing-previous" ? `${restored}-gone` : restored,
      ),
      version: targetVersion,
      createdAt: 0,
      attempts: state === "first-pending" ? 0 : 1,
    });
    const previousTrial = await readTrial();
    if (state === "missing-slot") {
      await fs.unlink(path.join(fixture.prefix, "openclaw"));
    }
    if (state === "owned-marker") {
      const gateway = await createUpdateRunAsync({ trigger: "api" });
      const current = await prepareUpdate({
        runId: gateway.runId,
        runningRoot: restored,
        runningVersion: servingVersion,
        channel: "dev",
        sha: fixture.servingSha,
        node,
      });
      expect(current.status).toBe("current");
      expect((await getUpdateRunAsync(gateway.runId))?.reason).toBe("already-current");
      expect(await readTrial()).toEqual(previousTrial);
    }
    const run = await createUpdateRunAsync({
      trigger: "cli",
      before: { version: targetVersion },
    });

    const requested = state === "owned-marker" ? fixture.servingSha : fixture.targetSha;
    const result = await prepareUpdate({
      runId: run.runId,
      runningRoot: fixture.updater,
      runningVersion: targetVersion,
      channel: "dev",
      sha: requested,
      gitPin: state === "owned-marker" ? { ref: requested, yes: true, json: true } : undefined,
      node,
    });

    if (state === "owned-marker" || state === "first-pending") {
      expect(result.status).toBe("pending");
      const pending = (await readTrial())!;
      expect(path.resolve(fixture.prefix, pending.previous)).toBe(restored);
      const next = path.resolve(fixture.prefix, pending.target);
      expect((await fixture.git("-C", next, "rev-parse", "HEAD")).stdout.trim()).toBe(requested);
    } else {
      expect(result).toMatchObject({
        status: "failed",
        reason: state === "foreign-marker" ? "dirty" : "update-failed",
      });
      expect(await readTrial()).toEqual(previousTrial);
    }
    if (state !== "missing-slot") {
      expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(restored);
    } else {
      expect(await fs.lstat(path.join(fixture.prefix, "openclaw")).catch(() => null)).toBeNull();
    }
  });

  it.each([
    { ends: "Windows never unlocks the new one", cancelled: false, reason: "update-failed" },
    {
      ends: "it is cancelled while Windows locks the new one",
      cancelled: true,
      reason: "interrupted",
    },
  ])("keeps the serving release selected when $ends", async ({ cancelled, reason }) => {
    const fixture = await selectedRelease();
    const controller = new AbortController();
    const attach = vi.spyOn(launcherAttachment, "attachLauncher");
    vi.stubEnv("GIT_COMMIT", fixture.targetSha);
    const publish = packageFilesystem.renameStagedNpmPackageRoot;
    let deadline: number | undefined;
    vi.spyOn(packageFilesystem, "renameStagedNpmPackageRoot").mockImplementation(
      async (from, to, _platform, wait) => {
        deadline = wait?.deadlineAtMs;
        await publish(from, to, "win32", {
          ...wait,
          ...(cancelled ? {} : { deadlineAtMs: Date.now() + 300 }),
        });
      },
    );
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (path.basename(String(from)).startsWith(".staging-") && !controller.signal.aborted) {
        if (cancelled) {
          controller.abort();
        }
        throw Object.assign(new Error("EPERM: folder is in use"), { code: "EPERM" });
      }
      await rename(from, to);
    });
    const releases = path.join(fixture.prefix, "releases");
    const before = await fs.readdir(releases);
    const run = await createUpdateRunAsync({ trigger: "cli", before: { version: targetVersion } });

    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: fixture.updater,
        runningVersion: targetVersion,
        channel: "dev",
        sha: fixture.targetSha,
        node,
        signal: controller.signal,
      }),
    ).toMatchObject({ status: "failed", reason });
    if (!cancelled) {
      const record = await getUpdateRunAsync(run.runId);
      expect(record?.steps.find((step) => step.step === "outcome")?.detail).toContain(
        "EPERM: folder is in use",
      );
    }
    expect(attach).not.toHaveBeenCalled();
    expect(deadline).toBeGreaterThan(Date.now());
    expect(await readTrial()).toBeNull();
    expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.serving);
    expect(await fs.readdir(releases)).toEqual(before);
  });

  it("preserves an external selection change instead of publishing a stale rollback target", async () => {
    const fixture = await selectedRelease();
    vi.stubEnv("GIT_COMMIT", fixture.targetSha);
    const rename = fs.rename.bind(fs);
    let switched = false;
    vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      if (!switched && path.basename(String(source)).startsWith(".staging-")) {
        switched = true;
        await switchLink(path.relative(fixture.prefix, fixture.updater));
      }
      return rename(source, destination);
    });
    const run = await createUpdateRunAsync({ trigger: "cli", before: { version: targetVersion } });

    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: fixture.updater,
        runningVersion: targetVersion,
        channel: "dev",
        sha: fixture.targetSha,
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "update-failed" });
    expect(switched).toBe(true);
    expect(await readTrial()).toBeNull();
    expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.updater);
  });

  it("clears a superseded pending trial when the requested target is already serving", async () => {
    const fixture = await selectedRelease();
    const pendingRun = await createUpdateRunAsync({
      trigger: "cli",
      before: { version: servingVersion },
    });
    await writeTrial({
      v: 2,
      runId: pendingRun.runId,
      phase: "pending",
      target: path.relative(fixture.prefix, fixture.updater),
      previous: path.relative(fixture.prefix, fixture.serving),
      version: targetVersion,
      createdAt: 0,
      attempts: 0,
    });
    const run = await createUpdateRunAsync({
      trigger: "cli",
      before: { version: servingVersion },
    });

    const result = await prepareUpdate({
      runId: run.runId,
      runningRoot: fixture.serving,
      runningVersion: servingVersion,
      channel: "dev",
      sha: fixture.servingSha,
      node,
    });

    expect(result).toMatchObject({ status: "current", version: servingVersion });
    expect(await readTrial(fixture.prefix)).toBeNull();
    expect(await getUpdateRunAsync(pendingRun.runId)).toMatchObject({
      status: "failed",
      reason: "interrupted",
    });
    expect(await getUpdateRunAsync(run.runId)).toMatchObject({
      status: "skipped",
      reason: "already-current",
    });
  });

  it("still admits a package-to-dev switch after clearing a superseded pending trial on a selected package", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const uninstalled = createMockGatewayService({ hasInstalledDefinition: async () => false });
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(uninstalled);
    vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(uninstalled);
    const { checkout, sha } = await repository(false, ">=1", { ok: true, surfaces: [] });
    const prefix = resolvePrefix();
    const serving = path.join(prefix, "releases", "package", "openclaw");
    await fs.mkdir(serving, { recursive: true });
    await fs.writeFile(
      path.join(serving, "package.json"),
      JSON.stringify({ name: "openclaw", version: servingVersion }),
    );
    openOpenClawStateDatabase({ env: process.env });
    await switchLink(serving);
    const pendingRun = await createUpdateRunAsync({
      trigger: "cli",
      before: { version: servingVersion },
    });
    await writeTrial({
      v: 2,
      runId: pendingRun.runId,
      phase: "pending",
      target: "releases/staged-dev/openclaw",
      previous: path.relative(prefix, serving),
      version: targetVersion,
      createdAt: 0,
      attempts: 0,
    });
    vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
    await executable("npm", "console.log('10.0.0');");
    vi.spyOn(targetModule, "resolveTarget").mockResolvedValueOnce({
      kind: "package",
      version: servingVersion,
      spec: `openclaw@${servingVersion}`,
    });
    const backRun = await createUpdateRunAsync({
      trigger: "cli",
      before: { version: servingVersion },
    });
    const backResult = await prepareUpdate({
      runId: backRun.runId,
      runningRoot: serving,
      runningVersion: servingVersion,
      channel: "stable",
      tag: servingVersion,
      node,
    });
    expect(backResult).toMatchObject({ status: "current", version: servingVersion });
    expect(await readTrial(prefix)).toBeNull();

    const devRun = await createUpdateRunAsync({
      trigger: "cli",
      before: { version: servingVersion },
    });
    const built = vi.spyOn(prepareGitModule, "prepareGit").mockImplementation(async (params) => {
      const releaseRoot = path.join(params.staging, "openclaw");
      await exec("git", ["-C", checkout, "worktree", "add", "--detach", releaseRoot, sha]);
      return { ok: true, releaseRoot, version: targetVersion };
    });
    const devResult = await prepareUpdate({
      runId: devRun.runId,
      runningRoot: serving,
      runningVersion: servingVersion,
      channel: "dev",
      firstDevSwitch: {},
      node,
    });
    expect(built).toHaveBeenCalledOnce();
    expect(devResult).toMatchObject({ status: "pending" });
    expect(await readTrial(prefix)).toMatchObject({
      runId: devRun.runId,
      phase: "pending",
      version: targetVersion,
    });
  });
});
