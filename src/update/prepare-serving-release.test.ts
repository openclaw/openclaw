import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writePackageDistInventory } from "../../scripts/lib/package-dist-inventory.ts";
import * as shared from "../cli/update-cli/shared.js";
import { tryRunReleaseUpdateCommand } from "../cli/update-cli/update-command-admission-report.js";
import { prepareUpdateCommand } from "../cli/update-cli/update-command-run.js";
import * as nodeService from "../daemon/node-service.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import * as serviceFiles from "../daemon/systemd-service-files.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { toPublicUpdateRun } from "../infra/update-run-record.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import { buildUpdateCommandRunner } from "../infra/update-runner-command.js";
import {
  isolateGitIdentity,
  writeFixtureFiles,
} from "../infra/update-runner-git-candidate.test-support.js";
import { updateGitRelease } from "../infra/update-runner-git-release.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import * as devSwitch from "./build-dev-switch.js";
import { bin, node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { readTrial, readUpdateLock, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as updateStore from "./store.js";

const exec = promisify(execFile);
const servingVersion = "2026.11.20";
const targetVersion = "2026.11.21";

async function selectedRelease() {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const fixture = await repository(false, ">=1", true, undefined, undefined, servingVersion);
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
  // These belong to the repository owner, not the selected running release.
  await fs.appendFile(packagePath, "\n ");
  await fs.writeFile(path.join(fixture.checkout, "local-work.txt"), "uncommitted owner work\n");
  openOpenClawStateDatabase({ env: process.env });
  return { ...fixture, git, packagePath, prefix, serving, servingSha, updater, targetSha };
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
    // This fixture runs the CLI without a registered service, regardless of the test host.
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
    const releaseRoot = path.join(prefix, "releases", "walker-winner", "openclaw");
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
    const runId = randomUUID();
    const start = vi.fn(async () => {
      await createUpdateRunAsync({ runId, trigger: "cli", before: { version: servingVersion } });
    });
    const built = vi.spyOn(devSwitch, "buildDevSwitch").mockImplementation(async (params) => {
      expect(params.serving.root).toBe(await fs.realpath(serving));
      expect(await readUpdateLock(prefix)).toMatchObject({ runId });
      expect(start).not.toHaveBeenCalled();
      await params.checkCandidate({ kind: "git", checkout, sha, version: targetVersion });
      await fs.mkdir(path.dirname(releaseRoot), { recursive: true });
      await git("worktree", "add", "--detach", releaseRoot, sha);
      await fs.mkdir(path.join(releaseRoot, "dist"));
      await fs.writeFile(path.join(releaseRoot, overridden), candidateBytes);
      return {
        ok: true,
        kind: "git",
        checkout,
        sha,
        releaseRoot,
        version: targetVersion,
        buildId: "walker-build",
      };
    });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: serving,
      runningVersion: servingVersion,
      channel: "dev",
      firstDevSwitch: { start, reapplyLocalOverrides: true },
      node,
    });
    expect(built).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    const trial = await readTrial(prefix);
    const record = await getUpdateRunAsync(runId);
    expect(record?.target).toMatchObject({ kind: "git", sha, version: targetVersion });
    const registered = (await git("worktree", "list", "--porcelain")).stdout;
    if (admit) {
      expect(outcome).toMatchObject({
        status: "pending",
        releaseRoot,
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
  const { checkout, sha } = await repository(false, ">=1", true);
  const releaseRoot = path.join(resolvePrefix(), "releases", "winner", "openclaw");
  vi.spyOn(devSwitch, "buildDevSwitch").mockImplementation(async () => {
    await fs.mkdir(path.dirname(releaseRoot), { recursive: true });
    await exec("git", ["-C", checkout, "worktree", "add", "--detach", releaseRoot, sha]);
    return {
      ok: true,
      kind: "git",
      checkout,
      sha,
      releaseRoot,
      version: targetVersion,
      buildId: "winner",
    };
  });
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

it("continues an implicit historical switch past a failed build without dropping local commits", async () => {
  const { source, checkout } = await repository();
  const git = (dir: string, ...args: string[]) => exec("git", ["-C", dir, ...args]);
  const bare = path.join(root, "remote.git");
  const log = path.join(root, "builds");
  vi.stubEnv("GIT_COMMIT", "a".repeat(40));
  const manifest = JSON.parse(await fs.readFile(path.join(source, "package.json"), "utf8"));
  await writeFixtureFiles(source, {
    "package.json": JSON.stringify({ ...manifest, packageManager: "pnpm@10.0.0" }),
    ".gitignore": "dist/\nsteps.txt\nui-builds.txt\n",
    generation: "parent",
    "openclaw.mjs": `console.log(${JSON.stringify(manifest.version)})`,
    "build.cjs": `const fs=require('node:fs'); const gen=fs.readFileSync('generation','utf8'); fs.appendFileSync(${JSON.stringify(log)}, gen + ':' + fs.existsSync('local') + '\\n'); if(gen==='tip') process.exit(42); if(process.env.GIT_COMMIT !== require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()) process.exit(43); fs.mkdirSync('dist/control-ui/assets',{recursive:true}); fs.writeFileSync('dist/control-ui/index.html','<script type="module" src="./assets/ui.js"></script>'); fs.writeFileSync('dist/control-ui/assets/ui.js','export {};');`,
  });
  await git(source, "add", ".");
  await git(source, "commit", "-m", "historical parent");
  await git(source, "push", bare, "HEAD:main");
  await git(checkout, "pull", "--ff-only", "origin", "main");
  await git(checkout, "config", "user.name", "Fixture");
  await git(checkout, "config", "user.email", "fixture@example.invalid");
  await fs.writeFile(path.join(checkout, "local"), "operator change");
  await git(checkout, "add", "local");
  await git(checkout, "commit", "-m", "local change");
  await fs.writeFile(path.join(source, "generation"), "tip");
  await git(source, "commit", "-am", "unbuildable historical tip");
  await git(source, "push", bare, "HEAD:main");
  const pkg = path.join(root, "npm-package");
  await fs.mkdir(pkg);
  await writeFixtureFiles(pkg, {
    "package.json": JSON.stringify({ name: "openclaw", version: "2026.12.3" }),
  });
  vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_UPDATE_DEV_TARGET_REF", undefined);
  const service = createMockGatewayService({ hasInstalledDefinition: async () => false });
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(service);
  vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(service);
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(pkg);
  openOpenClawStateDatabase({ env: process.env });
  const opts = { channel: "dev", yes: true, restart: false, fullIntegrityCheck: true };
  const prepared = await prepareUpdateCommand(opts);
  expect(await tryRunReleaseUpdateCommand(opts, prepared)).toBe(false);
  await expect(fs.access(log)).rejects.toMatchObject({ code: "ENOENT" });
  // The branch is moving; the accepted walk and local replay base must be immutable.
  await git(source, "commit", "--allow-empty", "-m", "unrelated new upstream tip");
  await git(source, "push", bare, "HEAD:main");
  const runner = await buildUpdateCommandRunner();
  const result = await updateGitRelease({
    ...runner,
    // Service Node discovery can put a system pnpm ahead of the fixture. Use the fixture tool, which runs the actual build script.
    runCommand: (argv, options) =>
      runner.runCommand(
        argv[0] === "pnpm" ? [path.join(bin, "pnpm"), ...argv.slice(1)] : argv,
        options,
      ),
    gitRoot: checkout,
    previousPackageRoot: pkg,
    timeoutMs: 30_000,
    startedAt: Date.now(),
    opts: {
      channel: "dev",
      devTarget: prepared.devTarget,
      deferReleaseActivation: true,
      inspectGitTarget: async () => {},
      beforeGitMutation: async () => {},
      validateCandidate: async () => [],
    },
  });
  const failures = result.steps
    .filter((step) => step.exitCode !== 0)
    .map((step) => [step.name, step.exitCode, step.stderrTail, step.stdoutTail]);
  expect(result.status, JSON.stringify(failures)).toBe("ok");
  expect((await fs.readFile(log, "utf8")).trim().split("\n")).toEqual(["tip:true", "parent:true"]);
  const winner = result.after?.sha;
  expect((await git(checkout, "show", `${winner}:local`)).stdout).toBe("operator change");
  expect((await git(checkout, "show", `${winner}:generation`)).stdout).toBe("parent");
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
        // Upstream recorded the first local commit as merged but kept its own manifest.
        // The tip and its first parent have identical blobs but replay different patches.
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
        // Neither parent contains the build customization introduced by this merge.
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

      // An upstream-only build is not current if local main adds a patch.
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
        // The exact target has the incompatible upstream engine, not the local override.
        expect(result).toMatchObject({ status: "failed", reason: "node-engine-mismatch" });
        expect((await getUpdateRunAsync(run.runId))?.target?.sha).toBe(upstream);
        expect(await readTrial()).toBeNull();
        return;
      }
      expect(result.status).toBe("pending");
      if (result.status !== "pending") {
        throw new Error("Expected a prepared Git release");
      }
      const release = result.releaseRoot;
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

      // A later replay can assign a different commit ID to the very same built tree.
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

  it.each(["serving", "updater"] as const)(
    "preserves the dirty repository and running release when invoked by %s",
    async (invoker) => {
      const fixture = await selectedRelease();
      vi.stubEnv("GIT_COMMIT", invoker === "serving" ? fixture.servingSha : fixture.targetSha);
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
        sha: fixture.targetSha,
        node,
      });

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
