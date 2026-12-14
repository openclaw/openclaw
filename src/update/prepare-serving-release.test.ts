import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writePackageDistInventory } from "../../scripts/lib/package-dist-inventory.ts";
import { stopChildProcess } from "../../test/helpers/stop-child-process.js";
import * as shared from "../cli/update-cli/shared.js";
import { tryRunReleaseUpdateCommand } from "../cli/update-cli/update-command-admission-report.js";
import { prepareUpdateCommand } from "../cli/update-cli/update-command-run.js";
import * as configMutation from "../config/mutate.js";
import * as nodeService from "../daemon/node-service.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import * as serviceFiles from "../daemon/systemd-service-files.js";
import * as lockProcess from "../infra/gateway-lock-process.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { publishGitRelease } from "../infra/git-release.js";
import * as openclawRoot from "../infra/openclaw-root.js";
import { packageReleaseLinkTarget } from "../infra/package-release-slot.js";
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
import { runReleaseUpdateCli } from "./cli.js";
import * as installationIdentity from "./installation-identity.js";
import { legacyLauncherSource } from "./legacy-launcher.test-support.js";
import * as prepareGitModule from "./prepare-git.js";
import { node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { readTrial, readUpdateLock, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as updateStore from "./store.js";

const exec = promisify(execFile);
const servingVersion = "2026.11.20";
const targetVersion = "2026.11.21";

async function selectedRelease(layout = "openclaw", releaseAware = true) {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const fixture = await repository(
    false,
    ">=1",
    releaseAware,
    undefined,
    releaseAware ? undefined : "throw new Error('unknown command plugins');",
    servingVersion,
  );
  const git = (...args: string[]) => exec("git", ["-C", fixture.checkout, ...args]);
  await git("config", "user.email", "prepare@example.invalid");
  await git("config", "user.name", "Prepare Fixture");
  await fs.writeFile(
    path.join(fixture.checkout, ".gitignore"),
    "dist/\nsteps.txt\nui-builds.txt\n",
  );
  const build = path.join(fixture.checkout, "build.cjs");
  await fs.writeFile(
    build,
    (await fs.readFile(build, "utf8")).replace(
      "buildId:'fixture-build'",
      "buildId:'fixture-build',commit:require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()",
    ),
  );
  await git("add", ".gitignore", "build.cjs");
  await git("commit", "-m", "ignore generated build files");
  const servingSha = (await git("rev-parse", "HEAD")).stdout.trim();
  const prefix = resolvePrefix();
  let serving = path.join(prefix, "releases", "serving", layout);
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
  const slot = path.join(prefix, layout);
  if (layout === "openclaw") {
    await switchLink(path.relative(prefix, serving));
  } else {
    await fs.mkdir(path.dirname(slot), { recursive: true });
    await fs.symlink(packageReleaseLinkTarget(slot, serving), slot, "junction");
  }
  await fs.appendFile(packagePath, "\n ");
  await fs.writeFile(path.join(fixture.checkout, "local-work.txt"), "uncommitted owner work\n");
  openOpenClawStateDatabase({ env: process.env });
  return { ...fixture, git, packagePath, prefix, slot, serving, servingSha, updater, targetSha };
}

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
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
      return { ok: true, releaseRoot, version: targetVersion, buildId: "walker-build" };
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

it("replaces an unstarted first dev switch when the package switches to dev again", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const service = createMockGatewayService({ hasInstalledDefinition: async () => false });
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(service);
  vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(service);
  const { checkout, sha } = await repository(false, ">=1", true);
  vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
  const serving = path.join(root, "npm-package");
  await fs.mkdir(serving);
  await writeFixtureFiles(serving, {
    "package.json": JSON.stringify({ name: "openclaw", version: servingVersion }),
  });
  openOpenClawStateDatabase({ env: process.env });
  vi.spyOn(prepareGitModule, "prepareGit").mockImplementation(async (params) => {
    const releaseRoot = path.join(params.staging, "openclaw");
    await exec("git", ["-C", checkout, "worktree", "add", "--detach", releaseRoot, sha]);
    return { ok: true, releaseRoot, version: targetVersion, buildId: params.staging };
  });
  const runs = [];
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
  }
  expect(await readTrial()).toMatchObject({ runId: runs[1], phase: "pending" });
  expect(await getUpdateRunAsync(runs[0]!)).toMatchObject({
    status: "failed",
    reason: "interrupted",
  });
});

describe("preparing the selected Git release", () => {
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

  it.each(["switched", "unreadable", "confirmed", "late answer", "slow channel write"])(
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
      const timeoutMs = 60_000;
      const now = Date.now;
      const expire = () => vi.spyOn(Date, "now").mockImplementation(() => now() + timeoutMs + 1);
      const mutate = configMutation.mutateConfigFileWithRetry;
      const channelWrite = vi.spyOn(configMutation, "mutateConfigFileWithRetry");
      if (scenario === "late answer") {
        vi.spyOn(shared, "requestUpdateDowngradeConfirmation").mockImplementationOnce(async () => {
          expire();
          return "confirmed";
        });
      } else if (scenario === "slow channel write") {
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
          yes: scenario === "confirmed" || scenario === "slow channel write",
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
        return;
      }
      if (scenario === "slow channel write") {
        const config = JSON.parse(await fs.readFile(configPath, "utf8"));
        expect(config.update.channel).toBe("stable");
      } else {
        expect(channelWrite).not.toHaveBeenCalled();
      }
      expect(allocate).not.toHaveBeenCalled();
      expect((await getUpdateRunAsync(lockedRunId))?.reason).toBe(
        scenario === "late answer" || scenario === "slow channel write"
          ? "timeout"
          : "downgrade-confirmation-required",
      );
      expect(await readTrial()).toBeNull();
    },
  );

  it.each(["first install", "reinstall", "foreign launcher", "nested foreign launcher"])(
    "refuses blocked forwarding on %s",
    async (mode) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      vi.stubEnv("HOME", root);
      const selected =
        mode === "first install"
          ? undefined
          : await selectedRelease(
              mode === "nested foreign launcher" ? "lib/node_modules/openclaw" : "openclaw",
            );
      const { checkout } = selected ?? (await repository(false, ">=1", true));
      const marker = path.join(checkout, ".git", "openclaw-launcher");
      const other = path.join(root, "other-launcher.mjs");
      if (mode.endsWith("foreign launcher")) {
        await fs.writeFile(other, "");
        await fs.writeFile(marker, other);
        vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(
          createMockGatewayService({
            readCommand: async () => ({
              programArguments: [node, path.join(checkout, "openclaw.mjs"), "gateway"],
            }),
          }),
        );
      } else {
        await fs.mkdir(marker);
      }
      if (!selected) {
        openOpenClawStateDatabase({ env: process.env });
      }
      const { runId } = await createUpdateRunAsync({ trigger: "cli" });
      const result = await prepareUpdate({
        runId,
        runningRoot: checkout,
        runningVersion: targetVersion,
        channel: "dev",
        sha: selected?.targetSha,
        node,
      });
      if (mode.endsWith("foreign launcher")) {
        expect(await fs.readFile(marker, "utf8")).toBe(other);
      }
      expect(result.status).toBe("failed");
      expect(await readTrial()).toBeNull();
      expect(
        (await getUpdateRunAsync(runId))?.steps.find((s) => s.step === "outcome")?.detail,
      ).toContain("openclaw-launcher");
    },
  );

  it("accepts a checkout marker naming the same launcher through a state alias", async () => {
    const { prefix, checkout, targetSha } = await selectedRelease();
    const alias = path.join(root, "install-alias");
    await fs.symlink(prefix, alias, "junction");
    await fs.writeFile(path.join(prefix, "openclaw-launcher.mjs"), "");
    await fs.writeFile(
      path.join(checkout, ".git/openclaw-launcher"),
      path.join(alias, "openclaw-launcher.mjs"),
    );
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const result = await prepareUpdate({
      runId,
      runningRoot: checkout,
      runningVersion: targetVersion,
      channel: "dev",
      sha: targetSha,
      node,
    });
    expect(result.status).toBe("pending");
  });

  it("refuses a local SHA pin when a different foreground checkout owns the state", async () => {
    const { checkout, source, servingSha } = await selectedRelease();
    vi.spyOn(openclawRoot, "resolveOpenClawPackageRoot").mockResolvedValue(checkout);
    vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue({
      pid: 123,
      port: 18789,
      createdAt: new Date().toISOString(),
    });
    vi.spyOn(lockProcess, "readGatewayLockProcessCmdline").mockReturnValue([
      node,
      path.join(source, "openclaw.mjs"),
      "gateway",
    ]);
    await expect(
      runReleaseUpdateCli({ runningRoot: checkout, sha: servingSha, restart: true, json: true }),
    ).rejects.toThrow("not the invoking installation");
    expect(await listUpdateRunsAsync()).toHaveLength(0);
    expect(await readTrial()).toBeNull();
  });

  it.each([
    "cancel",
    "cancel equivalent path",
    "cancel state alias",
    "blocked marker",
    "failed publication",
  ])(
    "keeps the historical canonical trial usable until replacement succeeds (%s)",
    async (scenario) => {
      const { prefix, git, updater, serving, servingSha, slot, checkout } = await selectedRelease();
      const releaseRoot = path.join(prefix, "releases/deferred/openclaw");
      await fs.mkdir(path.dirname(releaseRoot));
      await git("worktree", "move", updater, releaseRoot);
      await publishGitRelease({ prefix, releaseRoot, trial: true, pending: true });
      const launcher = path.join(prefix, "openclaw-launcher.mjs");
      if (scenario === "cancel state alias") {
        const alias = path.join(root, "state-alias");
        await fs.symlink(path.dirname(prefix), alias, "junction");
        vi.stubEnv("OPENCLAW_STATE_DIR", alias);
        await fs.mkdir(path.join(serving, ".openclaw-launcher"));
      }
      const original = await fs.readFile(launcher, "utf8");
      if (scenario === "cancel equivalent path") {
        const file = path.join(prefix, "releases/.trial");
        const historical = JSON.parse(await fs.readFile(file, "utf8"));
        await fs.writeFile(
          file,
          JSON.stringify({ ...historical, previous: path.relative(path.dirname(slot), serving) }),
        );
      }
      const deferred = await readTrial();
      let sha = servingSha;
      if (!scenario.startsWith("cancel")) {
        await git("commit", "--allow-empty", "-m", "replacement");
        await git("push", "origin", "HEAD:main");
        sha = (await git("rev-parse", "HEAD")).stdout.trim();
        if (scenario === "blocked marker") {
          await fs.mkdir(path.join(checkout, ".git/openclaw-launcher"));
        } else {
          vi.spyOn(updateStore, "createTrialPending").mockRejectedValueOnce(
            new Error("publish failed"),
          );
        }
      }
      const { runId } = await createUpdateRunAsync({ trigger: "cli" });
      const result = await prepareUpdate({
        runId,
        runningRoot: checkout,
        runningVersion: targetVersion,
        channel: "dev",
        sha,
        node,
      });
      expect(await fs.realpath(slot)).toBe(serving);
      if (scenario.startsWith("cancel")) {
        expect(result.status).toBe("current");
        expect(await readTrial()).toBeNull();
        return;
      }
      assert(result.status === "failed");
      expect(result.record.steps.find((step) => step.step === "outcome")?.detail).toContain(
        scenario === "blocked marker" ? "openclaw-launcher" : "publish failed",
      );
      expect(await readTrial()).toEqual(deferred);
      expect((await fs.readFile(launcher, "utf8")) === original).toBe(true);
      await fs.writeFile(path.join(releaseRoot, "dist/index.js"), "");
      await exec(node, [launcher, "gateway"], { timeout: 5_000 });
      expect(await fs.realpath(slot)).toBe(await fs.realpath(releaseRoot));
    },
  );

  it.each([false, true])(
    "keeps the candidate when the nested launcher starts after publication (deferred: %s)",
    async (deferred) => {
      const { prefix, serving, checkout, targetSha, slot } = await selectedRelease(
        "lib/node_modules/openclaw",
      );
      const launcher = path.join(prefix, "openclaw-launcher.mjs");
      await fs.writeFile(
        launcher,
        legacyLauncherSource.replace(
          'path.join(prefix, "openclaw")',
          'path.join(prefix, "lib", "node_modules", "openclaw")',
        ),
      );
      await fs.writeFile(path.join(serving, "dist/index.js"), "console.log('old');");
      if (deferred) {
        await fs.writeFile(
          path.join(prefix, "releases/.trial"),
          JSON.stringify({
            pending: true,
            previous: await fs.readlink(slot),
            target: "../../releases/deferred/lib/node_modules/openclaw",
            version: servingVersion,
            createdAt: Date.now(),
            attempts: 0,
          }),
        );
      }
      const publish = updateStore.createTrialPending;
      let candidate = "";
      vi.spyOn(updateStore, "createTrialPending").mockImplementationOnce(async (...args) => {
        const trial = await publish(...args);
        candidate = path.resolve(prefix, trial.target);
        await fs.writeFile(
          path.join(candidate, "dist/index.js"),
          "process.on('message', () => process.exit(0)); console.log('new');",
        );
        const gateway = spawn(node, [launcher, "gateway"]);
        try {
          await once(gateway.stdout, "data", { signal: AbortSignal.timeout(10_000) });
        } finally {
          await stopChildProcess(gateway, 5_000);
        }
        return trial;
      });
      const { runId } = await createUpdateRunAsync({ trigger: "cli" });
      const result = await prepareUpdate({
        runId,
        runningRoot: checkout,
        runningVersion: targetVersion,
        channel: "dev",
        sha: targetSha,
        node,
      });
      expect(result.status).toBe("pending");
      expect(await readTrial()).toMatchObject({ runId, phase: "trial", attempts: 1 });
      expect(await fs.realpath(slot)).toBe(await fs.realpath(candidate));
    },
  );

  it("retains a pending nested update if cancellation cannot attach the service checkout", async () => {
    const { prefix, checkout, servingSha, slot } = await selectedRelease(
      "lib/node_modules/openclaw",
    );
    const other = path.join(root, "other-launcher.mjs");
    const marker = path.join(checkout, ".git/openclaw-launcher");
    await fs.writeFile(other, "");
    await fs.writeFile(marker, other);
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(
      createMockGatewayService({
        readCommand: async () => ({
          programArguments: [node, path.join(checkout, "openclaw.mjs"), "gateway"],
        }),
      }),
    );
    const trial = {
      pending: true,
      previous: await fs.readlink(slot),
      target: "../../releases/deferred/lib/node_modules/openclaw",
      version: targetVersion,
      attempts: 0,
      createdAt: Date.now(),
    };
    await fs.writeFile(path.join(prefix, "releases/.trial"), JSON.stringify(trial));
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const result = await prepareUpdate({
      runId,
      runningRoot: checkout,
      runningVersion: targetVersion,
      channel: "dev",
      sha: servingSha,
      node,
    });
    expect(result.status).toBe("failed");
    expect(await readTrial()).toEqual(trial);
    expect(await fs.readFile(marker, "utf8")).toBe(other);
  });

  const servingScenarios = [
    "serving",
    "updater",
    "checkout",
    "nested",
    "deferred",
    "failed",
    "keep",
    "cancel",
    "cancel-canonical",
  ] as const;
  it.each(servingScenarios)(
    "preserves the dirty repository and running release (%s)",
    async (scenario) => {
      const deferred = scenario === "deferred" || scenario === "failed" || scenario === "keep";
      const nested = scenario === "nested" || deferred || scenario === "cancel";
      const invoker = nested || scenario === "cancel-canonical" ? "updater" : scenario;
      const fixture = await selectedRelease(
        nested ? "lib/node_modules/openclaw" : "openclaw",
        scenario !== "keep",
      );
      const launcher = path.join(fixture.prefix, "openclaw-launcher.mjs");
      const marker = path.join(fixture.checkout, ".git", "openclaw-launcher");
      const otherLauncher = path.join(root, "other-launcher.mjs");
      if (scenario === "cancel") {
        await fs.writeFile(otherLauncher, "");
        await fs.writeFile(marker, otherLauncher + "\n");
      }
      if (deferred) {
        await fs.writeFile(launcher, "// legacy launcher");
        await fs.writeFile(
          path.join(fixture.prefix, "releases", ".trial"),
          JSON.stringify({
            pending: true,
            previous: await fs.readlink(fixture.slot),
            target: "../../releases/deferred/lib/node_modules/openclaw",
            version: servingVersion,
            createdAt: Date.now(),
            attempts: 0,
          }),
        );
      }
      if (scenario === "keep") {
        await fixture.git("tag", `v${servingVersion}`, fixture.servingSha);
        const deferredTrial = await readTrial();
        const { runId } = await createUpdateRunAsync({ trigger: "cli" });
        const implicit = await prepareUpdate({
          runId,
          runningRoot: fixture.updater,
          runningVersion: targetVersion,
          channel: "stable",
          node,
        });
        expect(implicit.status).toBe("current");
        expect(await readTrial()).toEqual(deferredTrial);
        expect(await fs.readFile(launcher, "utf8")).toBe("// legacy launcher");
      }
      if (scenario === "failed") {
        vi.spyOn(updateStore, "createTrialPending").mockRejectedValueOnce(
          new Error("publish failed"),
        );
      }
      vi.stubEnv("GIT_COMMIT", invoker === "serving" ? fixture.servingSha : fixture.targetSha);
      const entry = path.join(fixture.checkout, "dist", "entry.mjs");
      if (
        invoker === "checkout" ||
        scenario === "failed" ||
        scenario === "cancel" ||
        scenario === "cancel-canonical"
      ) {
        await fs.mkdir(path.dirname(entry));
        await fs.copyFile(
          new URL("../../cli-root-options.mjs", import.meta.url),
          path.join(fixture.checkout, "cli-root-options.mjs"),
        );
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

      const result = await prepareUpdate({
        runId: run.runId,
        runningRoot: fixture[invoker],
        runningVersion: invoker === "serving" ? servingVersion : targetVersion,
        channel: "dev",
        sha: scenario === "keep" ? fixture.servingSha : fixture.targetSha,
        node,
      });

      expect(await fs.realpath(fixture.slot)).toBe(fixture.serving);
      if (scenario === "failed") {
        assert(result.status === "failed");
        expect(result.record.steps.find((step) => step.step === "outcome")?.detail).toContain(
          "publish failed",
        );
        expect(await readTrial()).toMatchObject({
          pending: true,
          previous: await fs.readlink(fixture.slot),
        });
        expect(await fs.readFile(launcher, "utf8")).toBe("// legacy launcher");
        expect((await exec(node, [entry, "--version"])).stdout.trim()).toBe("source-checkout");
        return;
      }
      const fallback = await fs.realpath(path.join(fixture.prefix, "openclaw"));
      if (nested) {
        expect(fallback.split(path.sep)).not.toContain("node_modules");
        expect((await fixture.git("-C", fallback, "rev-parse", "HEAD")).stdout.trim()).toBe(
          fixture.servingSha,
        );
      }
      if (deferred) {
        expect(await fs.readFile(launcher, "utf8")).not.toBe("// legacy launcher");
      }
      if (scenario === "cancel" || scenario === "cancel-canonical") {
        if (scenario === "cancel") {
          expect((await fs.readFile(marker, "utf8")).trim()).toBe(otherLauncher);
          await fs.writeFile(marker, launcher + "\n");
        }
        await fs.writeFile(
          path.join(fallback, "dist", "entry.js"),
          'console.log("rebuilt-release");\n',
        );
        expect(
          (
            await exec(node, [
              entry,
              "update",
              "--sha",
              fixture.servingSha,
              "--no-restart",
              "--yes",
            ])
          ).stdout.trim(),
        ).toBe("source-checkout");
        expect(
          (await exec(node, [entry, "update", "--tag", servingVersion, "--yes"])).stdout.trim(),
        ).toBe("source-checkout");
        const { runId } = await createUpdateRunAsync({ trigger: "cli" });
        expect(
          (
            await prepareUpdate({
              runId,
              runningRoot: fixture.checkout,
              runningVersion: targetVersion,
              channel: "dev",
              sha: fixture.servingSha,
              node,
            })
          ).status,
        ).toBe("current");
        expect(await readTrial()).toBeNull();
        expect(await getUpdateRunAsync(run.runId)).toMatchObject({
          status: "failed",
          reason: "interrupted",
        });
        expect((await exec(node, [entry, "update", "status"])).stdout.trim()).toBe(
          "rebuilt-release",
        );
        expect(
          (await exec(node, [entry, "update", "--sha", fixture.targetSha])).stdout.trim(),
        ).toBe("source-checkout");
        return;
      }
      if (scenario === "keep") {
        expect(result.status).toBe("current");
        expect(await readTrial()).toBeNull();
        const record = await getUpdateRunAsync(run.runId);
        expect(record?.steps.find((step) => step.step === "plugins")).toMatchObject({
          status: "skipped",
        });
        return;
      }
      expect(result.status).toBe("pending");
      const trial = await readTrial();
      expect(trial).toMatchObject({ phase: "pending", version: targetVersion });
      const prepared = path.resolve(fixture.prefix, trial!.target);
      expect((await fixture.git("-C", prepared, "rev-parse", "HEAD")).stdout.trim()).toBe(
        fixture.targetSha,
      );
      expect(path.resolve(fixture.prefix, trial!.previous)).toBe(fallback);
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
      }
    },
  );

  it.runIf(process.platform === "linux").each(["openclaw", "lib/node_modules/openclaw"])(
    "refuses a release-pinned systemd ExecStart until the launcher is restored (%s)",
    async (layout) => {
      const { prefix, serving, updater, targetSha, slot } = await selectedRelease(layout);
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
      expect(await fs.realpath(slot)).toBe(serving);
      expect(await fs.readFile(dropIn, "utf8")).toBe(override);
      expect((await update(launcher)).result.status).toBe("pending");
      expect(await readTrial()).toMatchObject({
        phase: "pending",
        attempts: 0,
        version: targetVersion,
      });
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

  it.each(["owned-marker", "foreign-marker", "missing-slot"] as const)(
    "handles a source rollback with %s without adopting the updater",
    async (state) => {
      const fixture = await selectedRelease();
      vi.stubEnv("GIT_COMMIT", fixture.targetSha);
      let restored = path.join(root, "restored");
      await fixture.git("worktree", "add", "--detach", restored, fixture.servingSha);
      restored = await fs.realpath(restored);
      await fs.writeFile(
        path.join(restored, ".openclaw-launcher"),
        `${path.join(fixture.prefix, state === "foreign-marker" ? "other-launcher.mjs" : "openclaw-launcher.mjs")}\n`,
      );
      await switchLink(path.relative(fixture.prefix, restored));
      await writeTrial({
        v: 2,
        runId: "rolled-back-update",
        phase: "rolled-back",
        target: path.relative(fixture.prefix, fixture.serving),
        previous: path.relative(fixture.prefix, restored),
        version: targetVersion,
        createdAt: 0,
        attempts: 1,
      });
      const previousTrial = await readTrial();
      if (state === "missing-slot") {
        await fs.unlink(path.join(fixture.prefix, "openclaw"));
      }
      const run = await createUpdateRunAsync({
        trigger: "cli",
        before: { version: targetVersion },
      });

      const result = await prepareUpdate({
        runId: run.runId,
        runningRoot: fixture.updater,
        runningVersion: targetVersion,
        channel: "dev",
        sha: fixture.targetSha,
        node,
      });

      if (state === "owned-marker") {
        expect(result.status).toBe("pending");
        expect(path.resolve(fixture.prefix, (await readTrial())!.previous)).toBe(restored);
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
    },
  );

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
});
