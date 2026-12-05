import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { writeJsonFile } from "../../test/helpers/temp-repo.js";
import * as updateShared from "../cli/update-cli/shared.js";
import { tryRunReleaseUpdateCommand } from "../cli/update-cli/update-command-admission-report.js";
import { readUpdateChannelConfig } from "../cli/update-cli/update-command-config.js";
import { prepareUpdateCommand } from "../cli/update-cli/update-command-run.js";
import * as nodeService from "../daemon/node-service.js";
import * as runtimePaths from "../daemon/runtime-paths.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import { readGatewayLockProcessStartTime } from "../infra/gateway-lock-process.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import * as openclawRoot from "../infra/openclaw-root.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import {
  CONTROL_PLANE_UPDATE_SENTINEL_META_ENV,
  UPDATE_RUN_ID_ENV,
} from "../infra/update-control-plane-sentinel.js";
import { applyDevUpdateTargetEnv } from "../infra/update-dev-target.js";
import { prepareManagedHandoffLeaseStore } from "../infra/update-managed-service-handoff-lease.js";
import {
  getUpdateRunAsync,
  getUpdateRunStatusAsync,
  listUpdateRunsAsync,
} from "../infra/update-run-reader.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import { buildUpdateCommandRunner } from "../infra/update-runner-command.js";
import { updateGitRelease } from "../infra/update-runner-git-release.js";
import { pluginProcessRuntimeEntrypoints } from "../plugins/process-runtime.test-support.js";
import * as commands from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { stateNativeProcessEntrypoints } from "../state/native-process-runtime.test-support.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { VERSION } from "../version.js";
import { runReleaseUpdateCli } from "./cli.js";
import * as serviceConversion from "./convert-service.js";
import { announceReady } from "./gateway-trial.js";
import { preflight } from "./preflight.js";
import { registerAlreadyCurrentUpdateTests } from "./prepare-current.test-support.js";
import { prepareGit } from "./prepare-git.js";
import {
  irohBinary,
  irohCrate,
  irohRepository,
  registerIrohPreparationTests,
} from "./prepare-iroh.test-support.js";
import { preparePackage } from "./prepare-package.js";
import {
  bin,
  executable,
  node,
  registerGitBuildContextTests,
  repository,
  root,
} from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { readTrial, readUpdateLock, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as targets from "./target.js";
import { resolveTarget } from "./target.js";

const exec = promisify(execFile);

function mockNodeOnlyInstallation() {
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(
    createMockGatewayService({ hasInstalledDefinition: async () => false }),
  );
  vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(
    createMockGatewayService({ hasInstalledDefinition: async () => true }),
  );
}

describe("Git prepared release iroh binding", () => {
  it.each(["checkout", "running", "both"] as const)(
    "copies compatible native bytes from %s without compiling",
    async (artifact) => {
      const target = await irohRepository({ artifact });
      expect(await prepareGit(target)).toMatchObject({ ok: true });
      expect(await fs.readFile(path.join(target.release, irohCrate, irohBinary), "utf8")).toBe(
        artifact === "checkout" ? "checkout bytes" : "running bytes",
      );
      expect(await fs.readFile(path.join(target.release, "steps.txt"), "utf8")).not.toContain(
        "build:iroh",
      );
    },
  );

  registerIrohPreparationTests();
});

describe("release preparation", () => {
  it("keeps the repository HEAD recognizable as release-aware", async () => {
    const checkout = await fs.realpath(new URL("../../", import.meta.url));
    expect(await targets.gitTargetSupportsReleaseUpdates({ checkout, sha: "HEAD" }, 30_000)).toBe(
      true,
    );
  });

  registerGitBuildContextTests();

  it("rejects a tracked pin after its upstream rewinds, but still accepts an explicit detached pin", async () => {
    const { checkout, remote, git } = await repository();
    await git("commit", "--allow-empty", "-m", "published then withdrawn");
    await git("push", remote, "HEAD:refs/heads/main");
    const upstreamSha = (await git("rev-parse", "HEAD")).stdout.trim();
    const options = { kind: "git", channel: "dev", checkout } as const;
    const branch = await resolveTarget({
      ...options,
      devTarget: { mode: "detached", ref: "refs/heads/main" },
    });
    expect(branch).toMatchObject({ sha: upstreamSha });
    const devTarget = { mode: "tracked", upstreamRef: "origin/main", upstreamSha } as const;
    expect(await resolveTarget({ ...options, devTarget })).toMatchObject({ sha: upstreamSha });
    await git("push", "--force", remote, "HEAD^:refs/heads/main");
    await expect(resolveTarget({ ...options, devTarget })).rejects.toMatchObject({
      reason: "tracked-upstream-invalid",
    });
    expect(
      await resolveTarget({ ...options, devTarget: { mode: "detached", ref: upstreamSha } }),
    ).toMatchObject({ sha: upstreamSha });
  });

  it("distinguishes same-version dev releases across stable and main history", async () => {
    const { source: checkout, sha, git } = await repository();
    const commit = async (parent: string, message: string) =>
      (await git("commit-tree", `${sha}^{tree}`, "-p", parent, "-m", message)).stdout.trim();
    const stable = await commit(sha, "stable");
    const main = await commit(sha, "main");
    const serving = { version: "2026.12.2", sha: stable, schemas: { state: 41, agent: 43 } };
    const forward = (revision: string, state: number, agent: number) =>
      targets.devSwitchRoute(
        {
          kind: "git",
          checkout,
          sha: revision,
          version: serving.version,
          engines: {},
          schemaVersions: { state, agent },
        },
        serving,
        5000,
      );
    expect(await forward(main, 42, 45)).toBe("requires-trial");
    expect(await forward(main, 41, 43)).toBe("in-place");
    expect(await forward(main, 40, 45)).toBe("requires-trial");
    expect(await forward(sha, 41, 43)).toBe("in-place");
    expect(await forward(await commit(stable, "successor"), 41, 43)).toBe("prefers-trial");
  });

  describe("first package-to-dev switch", () => {
    const opts = { channel: "dev", yes: true, restart: false };
    const schemas = { state: OPENCLAW_STATE_SCHEMA_VERSION, agent: OPENCLAW_AGENT_SCHEMA_VERSION };
    let pkg: string;
    beforeEach(() => {
      pkg = path.join(root, "package");
      writeJsonFile(path.join(pkg, "package.json"), {
        name: "openclaw",
        version: VERSION,
        openclaw: { schemaVersions: schemas },
      });
      vi.spyOn(updateShared, "resolveUpdateRoot").mockResolvedValue(pkg);
      vi.stubEnv("OPENCLAW_GIT_DIR", path.join(root, "checkout"));
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
      openOpenClawStateDatabase({ env: process.env });
    });
    afterEach(async () => {
      process.exitCode = undefined;
      await closeStateDatabaseForTest();
    });

    it.each(["plain", "detached", "tracked"] as const)(
      "selects the compatible parent only for plain dev (%s)",
      async (mode) => {
        const { source, sha, git, remote } = await repository(false, ">=24.0.0");
        const manifest = path.join(source, "package.json");
        writeJsonFile(manifest, {
          ...JSON.parse(await fs.readFile(manifest, "utf8")),
          engines: { node: ">=999.0.0" },
        });
        await git("commit", "-am", "require newer Node");
        await git("push", remote, "HEAD:main");
        const tip = (await git("rev-parse", "HEAD")).stdout.trim();
        const prepared = await prepareUpdateCommand(opts);
        if (mode === "plain") {
          expect(await tryRunReleaseUpdateCommand(opts, prepared)).toBe(false);
          expect(prepared.devTarget).toEqual({ mode: "detached", ref: sha });
        } else {
          prepared.devTarget =
            mode === "detached"
              ? { mode, ref: tip }
              : { mode, upstreamRef: "origin/main", upstreamSha: tip };
          await expect(tryRunReleaseUpdateCommand(opts, prepared)).rejects.toMatchObject({
            reason: "preflight-node-runtime-incompatible",
          });
        }
        expect(await listUpdateRunsAsync()).toEqual([]);
      },
    );

    const candidateModes = [
      "plain",
      "lockfile",
      "unpinned",
      "missing-manager",
      "detached",
      "tracked",
      "ENOSPC",
    ] as const;
    it.each(candidateModes)(
      "publishes the first buildable worktree only for plain dev (%s)",
      async (mode) => {
        const { source, git, remote } = await repository(
          false,
          ">=24.0.0",
          true,
          schemas,
          undefined,
          "2099.1.1",
        );
        const script = path.join(source, "build.cjs");
        const builds = path.join(root, "builds.txt");
        const recordBuild = `require('node:fs').appendFileSync(${JSON.stringify(builds)}, process.env.GIT_COMMIT + " " + require('node:child_process').execFileSync('git', ['rev-parse', '--absolute-git-dir'], {encoding: 'utf8'}));`;
        const original = await fs.readFile(script, "utf8");
        await fs.writeFile(script, recordBuild + original);
        await git("commit", "-am", "buildable parent");
        const parent = (await git("rev-parse", "HEAD")).stdout.trim();
        const failure = mode === "ENOSPC" ? "ENOSPC: no space left on device, write" : "broken tip";
        if (mode === "unpinned") {
          const manifest = path.join(source, "package.json");
          writeJsonFile(manifest, {
            ...JSON.parse(await fs.readFile(manifest, "utf8")),
            packageManager: "pnpm@latest",
          });
        } else if (mode === "lockfile") {
          await fs.writeFile(path.join(source, "pnpm-lock.yaml"), "stale fixture lockfile");
        } else {
          await fs.writeFile(
            script,
            recordBuild + `console.error(${JSON.stringify(failure)}); process.exit(42);`,
          );
        }
        await git("commit", "-am", "broken build with compatible Node");
        await git("push", remote, "HEAD:main");
        const tip = (await git("rev-parse", "HEAD")).stdout.trim();
        const prepared = await prepareUpdateCommand(opts);
        if (mode === "detached" || mode === "tracked") {
          prepared.devTarget =
            mode === "detached"
              ? { mode, ref: tip }
              : { mode, upstreamRef: "origin/main", upstreamSha: tip };
        }
        if (mode === "missing-manager") {
          const admitted = vi.spyOn(targets, "gitTargetSupportsReleaseUpdates");
          const run = commands.runCommandWithTimeout;
          vi.spyOn(commands, "runCommandWithTimeout").mockImplementation((argv, options) => {
            const [tool, ...args] = argv;
            return run(
              tool === "pnpm" || tool === "corepack" || tool === "npm"
                ? [path.join(root, "absent", tool), ...args]
                : argv,
              options,
            );
          });
          await expect(tryRunReleaseUpdateCommand(opts, prepared)).rejects.toMatchObject({
            reason: "pnpm-corepack-missing",
          });
          expect(admitted.mock.calls.map(([target]) => target.sha)).toEqual([tip]);
          await expect(fs.access(builds)).rejects.toMatchObject({ code: "ENOENT" });
          expect(await readTrial()).toBeNull();
          return;
        }
        const update = tryRunReleaseUpdateCommand(opts, prepared);
        if (mode === "ENOSPC") {
          await expect(update).rejects.toMatchObject({ reason: "preflight-insufficient-space" });
        } else {
          await update;
        }
        const attempts = (await fs.readFile(builds, "utf8")).trim().split("\n");
        const trial = await readTrial();
        if (mode === "detached" || mode === "tracked" || mode === "ENOSPC") {
          expect(attempts).toHaveLength(1);
          expect(attempts[0]).toContain(tip);
          expect(trial).toBeNull();
          return;
        }
        expect(trial).toMatchObject({ phase: "pending", buildId: "fixture-build" });
        const release = path.resolve(resolvePrefix(), trial!.target);
        const adminDir = (
          await exec("git", ["-C", release, "rev-parse", "--absolute-git-dir"])
        ).stdout.trim();
        expect(attempts).toEqual([
          ...(mode === "lockfile" || mode === "unpinned" ? [] : [`${tip} ${adminDir}`]),
          `${parent} ${adminDir}`,
        ]);
        expect((await getUpdateRunAsync(trial!.runId))?.target).toMatchObject({
          kind: "git",
          sha: parent,
        });
      },
    );

    it.runIf(process.platform === "linux")(
      "refuses a checkout that became package-owned after admission",
      async () => {
        const checkout = path.join(root, "checkout");
        const owned = path.join(checkout, "owned.txt");
        await executable("pacman", "");
        const prepared = await prepareUpdateCommand(opts);
        await fs.mkdir(checkout);
        await fs.writeFile(owned, "packaged bytes");
        await executable("pacman", `console.log(${JSON.stringify(owned)});`);
        await expect(tryRunReleaseUpdateCommand(opts, prepared)).rejects.toMatchObject({
          reason: "pacman-owned-install",
        });
        expect(await fs.readFile(owned, "utf8")).toBe("packaged bytes");
        expect(await listUpdateRunsAsync()).toEqual([]);
      },
    );

    it.each(["1.0.0", null])(
      "leaves a lower-version or unversioned dev switch (%s) to the in-place installer",
      async (version) => {
        const { source, checkout, sha, git, remote } = await repository(
          false,
          ">=1",
          true,
          version ? schemas : undefined,
          undefined,
          version,
        );
        const switchOptions = { ...opts, fullIntegrityCheck: version === null };
        const prepared = await prepareUpdateCommand(switchOptions);

        await fs.writeFile(
          path.join(source, "build.cjs"),
          version ? "process.exit(130);" : "process.exit(42);",
        );
        await git("commit", "--allow-empty", "-am", "captured upstream");
        await git("push", remote, "HEAD:main");
        const tip = (await git("rev-parse", "HEAD")).stdout.trim();
        await git("commit", "--allow-empty", "-m", "unrelated branch");
        await git("push", remote, "HEAD:other");
        // The selected branch need not have a remote-tracking ref.
        await exec("git", [
          "-C",
          checkout,
          "config",
          "remote.origin.fetch",
          "+refs/heads/other:refs/remotes/origin/other",
        ]);
        await exec("git", ["-C", checkout, "update-ref", "-d", "refs/remotes/origin/main"]);
        const run = commands.runCommandWithTimeout;
        const attemptedBuilds: string[][] = [];
        vi.spyOn(commands, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
          if (argv[0] === "pnpm" && (argv[1] === "install" || argv[1] === "build")) {
            attemptedBuilds.push([...argv]);
          }
          const result = await run(argv, options);
          if (argv.includes("fetch") && argv.includes("--no-recurse-submodules")) {
            expect(await readUpdateLock()).not.toBeNull();
            await exec("git", ["-C", checkout, "fetch", "origin", "refs/heads/other"]);
          }
          return result;
        });
        expect(await tryRunReleaseUpdateCommand(switchOptions, prepared)).toBe(false);
        expect(attemptedBuilds).toEqual([]);
        expect(prepared.devTarget).toEqual({
          mode: "detached",
          ref: tip,
          walk: { older: [sha], servingSchemas: schemas },
        });
        expect(await readTrial()).toBeNull();
        expect(await listUpdateRunsAsync()).toEqual([]);
        expect(
          (await exec("git", ["-C", checkout, "for-each-ref", "refs/openclaw/update/"])).stdout,
        ).toBe("");
        expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
        expect((await readUpdateChannelConfig(false)).storedChannel).not.toBe("dev");
        const handoff = applyDevUpdateTargetEnv({}, prepared.devTarget!);
        vi.stubEnv("OPENCLAW_UPDATE_DEV_TARGET_REF", handoff.OPENCLAW_UPDATE_DEV_TARGET_REF);
        const runId = randomUUID();
        const handoffId = randomUUID();
        const meta = path.join(root, "handoff.json");
        writeJsonFile(meta, { version: 1, meta: { runId, handoffId, root: pkg } });
        vi.stubEnv(UPDATE_RUN_ID_ENV, runId);
        vi.stubEnv(CONTROL_PLANE_UPDATE_SENTINEL_META_ENV, meta);
        vi.stubEnv("OPENCLAW_UPDATE_RUN_HANDOFF", "1");
        vi.spyOn(openclawRoot, "resolveOpenClawPackageRootSync").mockReturnValue(pkg);
        const store = await prepareManagedHandoffLeaseStore();
        const claim = store.acquire(await fs.realpath(pkg), handoffId, { kind: "update" });
        if (claim.kind !== "acquired") {
          throw new Error("Could not acquire the fixture's update lease");
        }
        const helper = await prepareUpdateCommand(switchOptions);
        const foreign = store.bind(claim.lease, process.ppid);
        if (!foreign) {
          throw new Error("Could not bind the fixture's other executor");
        }
        if (version === null) {
          mockNodeOnlyInstallation();
        }
        await expect(tryRunReleaseUpdateCommand(switchOptions, helper)).rejects.toMatchObject({
          reason: "invalid-dev-target",
        });
        expect(store.bind(foreign, process.pid)).not.toBeNull();
        expect(await tryRunReleaseUpdateCommand(switchOptions, helper)).toBe(false);
        const legacy = await updateGitRelease({
          ...(await buildUpdateCommandRunner()),
          gitRoot: checkout,
          previousPackageRoot: pkg,
          timeoutMs: 30_000,
          startedAt: Date.now(),
          opts: {
            channel: "dev",
            devTarget: helper.devTarget,
            inspectGitTarget: async () => {},
            beforeGitMutation: async () => {},
            validateCandidate: async () => [],
          },
        });
        expect(
          legacy.steps
            .filter(({ name }) => name === "preflight-build")
            .map(({ exitCode }) => exitCode),
        ).toEqual(version ? [130] : [42, 0]);
        if (version) {
          expect(legacy.status).toBe("error");
        } else {
          expect(legacy).toMatchObject({ status: "ok", after: { sha } });
        }
      },
    );

    it.each([false, true])(
      "keeps a converted package on its resident owner (package rollback: %s)",
      async (rollback) => {
        const selected = path.join(resolvePrefix(), "releases", "resident", "openclaw");
        writeJsonFile(path.join(selected, "package.json"), { name: "openclaw", version: VERSION });
        await switchLink(selected);
        vi.spyOn(updateShared, "resolveUpdateRoot").mockResolvedValue(selected);
        vi.spyOn(updateShared, "ensureGitCheckout").mockRejectedValue(
          new Error("unexpected checkout"),
        );

        if (rollback) {
          const run = await createUpdateRunAsync({ trigger: "cli", target: { kind: "package" } });
          await writeTrial({
            v: 2,
            phase: "rolled-back",
            runId: run.runId,
            previous: selected,
            target: "releases/failed/openclaw",
            version: VERSION,
            createdAt: Date.now(),
            attempts: 2,
          });
        }
        const trial = await readTrial();
        await expect(
          tryRunReleaseUpdateCommand(opts, await prepareUpdateCommand(opts)),
        ).rejects.toThrow("resident launcher");
        expect(await readTrial()).toEqual(trial);
        expect(await listUpdateRunsAsync()).toHaveLength(rollback ? 1 : 0);
        expect((await readUpdateChannelConfig(false)).storedChannel).not.toBe("dev");
      },
    );

    it.each(["current", "state", "agent"] as const)(
      "keeps the serving package as the rollback target (schema change: %s)",
      async (change) => {
        const version = change === "current" ? VERSION : "1.0.0";
        const next = change === "current" ? schemas : { ...schemas, [change]: schemas[change] + 1 };
        const { sha } = await repository(false, ">=1", true, next, undefined, version);
        if (change === "current") {
          writeJsonFile(path.join(pkg, "dist/build-info.json"), { commit: sha });
          vi.stubEnv("GIT_COMMIT", sha);
          const incompatible = { ...opts, reapplyLocalOverrides: true };
          await expect(
            tryRunReleaseUpdateCommand(incompatible, await prepareUpdateCommand(incompatible)),
          ).rejects.toThrow("--reapply-local-overrides");
          expect(await listUpdateRunsAsync()).toEqual([]);
          expect((await readUpdateChannelConfig(false)).storedChannel).not.toBe("dev");
        }
        expect(await tryRunReleaseUpdateCommand(opts, await prepareUpdateCommand(opts))).toBe(true);
        const trial = await readTrial();
        expect(trial).toMatchObject({ phase: "pending", version, buildId: "fixture-build" });
        const prefix = resolvePrefix();
        expect(await fs.realpath(path.resolve(prefix, trial!.previous))).toBe(
          await fs.realpath(pkg),
        );
        expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(await fs.realpath(pkg));
        const run = await getUpdateRunAsync(trial!.runId);
        expect(run?.target).toMatchObject({ kind: "git", sha });
        expect(run?.steps.some(({ step }) => step === "plugins")).toBe(false);
        if (change !== "current") {
          return;
        }
        await writeTrial({
          ...trial!,
          phase: "rolled-back",
          outcome: { status: "rolled-back", at: Date.now() },
        });
        await announceReady(null);
        expect((await readUpdateChannelConfig(false)).storedChannel).toBe("dev");
        const retryOptions = { yes: true, restart: false };
        await tryRunReleaseUpdateCommand(retryOptions, await prepareUpdateCommand(retryOptions));
        const retry = await readTrial();
        expect(retry).toMatchObject({ phase: "pending", previous: trial!.previous });
        expect(retry!.runId).not.toBe(trial!.runId);
        expect((await getUpdateRunAsync(retry!.runId))?.target).toMatchObject({ kind: "git", sha });
      },
    );
  });

  it("builds with the target's pnpm when no pnpm is on PATH", async () => {
    // Installers bootstrap pnpm only for their own build; the update must provision it again.
    const target = await repository();
    const pnpm = path.join(root, "pnpm-from-corepack");
    await fs.rename(path.join(bin, "pnpm"), pnpm);
    await executable(
      "corepack",
      `
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.34.0'); process.exit(0); }
if (args[0] !== 'enable' || args.at(-1) !== 'pnpm') process.exit(5);
fs.copyFileSync(${JSON.stringify(pnpm)}, path.join(args[args.indexOf('--install-directory') + 1], 'pnpm'));
`,
    );
    const [git = ""] = (
      await exec(process.platform === "win32" ? "where" : "which", ["git"])
    ).stdout
      .trim()
      .split(/\r?\n/u);
    const gitPath = (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter((entry) => entry !== bin)
      .join(path.delimiter);
    // Git wrappers need their own tools without exposing host pnpm to the updater.
    await executable(
      "git",
      `
const { spawnSync } = require('node:child_process');
const result = spawnSync(${JSON.stringify(git)}, process.argv.slice(2), {
  env: { ...process.env, PATH: ${JSON.stringify(gitPath)} },
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
`,
    );
    vi.stubEnv("PATH", bin);
    const staging = path.join(root, "staging");
    const result = await prepareGit({ ...target, staging, node, timeoutMs: 30_000 });
    expect(result).toMatchObject({ ok: true, version: "2026.11.21", buildId: "fixture-build" });
    expect(await fs.readFile(path.join(staging, "openclaw", "steps.txt"), "utf8")).toBe(
      "install --frozen-lockfile\nbuild\n",
    );
  });

  it("preserves the bounded build failure diagnostics", async () => {
    const target = await repository(true);
    const staging = path.join(root, "staging");
    const result = await prepareGit({ ...target, staging, node, timeoutMs: 30_000 });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("Expected failed build");
    }
    expect(result.reason).toBe("build-failed");
    expect(result.stderrTail).toContain("fixture build failed");
    expect(result.stderrTail.length).toBeLessThanOrEqual(8192);
    expect(await fs.readFile(path.join(staging, "openclaw", "pnpm-workspace.yaml"), "utf8")).toBe(
      "packages: [.]\n",
    );
  });

  it("stores and reports the actual build error after ANSI-colored warnings", async () => {
    const { checkout } = await repository(true, ">=1", true);
    const beforeWorktrees = (await exec("git", ["-C", checkout, "worktree", "list", "--porcelain"]))
      .stdout;
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("GIT_COMMIT", "");
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    try {
      openOpenClawStateDatabase({ env: process.env });
      await runReleaseUpdateCli({
        json: false,
        restart: false,
        runningRoot: checkout,
        storedChannel: "dev",
      });
      const { lastRun } = await getUpdateRunStatusAsync();
      expect(lastRun).toMatchObject({ status: "failed", reason: "build-failed" });
      expect(lastRun?.steps.find(({ step }) => step === "prepare:install")).toMatchObject({
        status: "completed",
        endedAtMs: expect.any(Number),
      });
      expect(lastRun?.steps.find(({ step }) => step === "prepare:build")?.status).toBe("failed");
      const detail = lastRun?.steps.find(({ step }) => step === "outcome")?.detail;
      expect(detail).toContain("fixture build failed");
      expect(detail).not.toContain("\x1b");
      expect(detail?.length).toBeLessThanOrEqual(1024);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("fixture build failed"));
      expect(process.exitCode).toBe(1);
      expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
      expect((await exec("git", ["-C", checkout, "worktree", "list", "--porcelain"])).stdout).toBe(
        beforeWorktrees,
      );
    } finally {
      process.exitCode = undefined;
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });

  it.each([
    { version: "2026.11.6", state: undefined, agent: undefined, maintained: true },
    {
      version: "2026.11.6",
      state: OPENCLAW_STATE_SCHEMA_VERSION - 1,
      agent: OPENCLAW_AGENT_SCHEMA_VERSION - 1,
      maintained: true,
    },
    {
      version: "2026.11.6",
      state: OPENCLAW_STATE_SCHEMA_VERSION + 1,
      agent: OPENCLAW_AGENT_SCHEMA_VERSION,
      maintained: false,
    },
    {
      version: "2026.11.6",
      state: OPENCLAW_STATE_SCHEMA_VERSION,
      agent: OPENCLAW_AGENT_SCHEMA_VERSION + 1,
      maintained: false,
    },
    { version: VERSION, state: undefined, agent: undefined, maintained: false },
    {
      version: "2026.11.6",
      runningVersion: "2026.11.5",
      state: undefined,
      agent: undefined,
      maintained: false,
    },
  ])(
    "maintains downgrade plugins before a trial only without a newer schema ($version, state=$state, agent=$agent)",
    async ({ version, runningVersion = VERSION, state, agent, maintained }) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const marker = path.join(root, "plugin-maintained");
      const { checkout } = await repository(
        false,
        ">=1",
        true,
        state === undefined || agent === undefined ? undefined : { state, agent },
        `fs.writeFileSync(${JSON.stringify(marker)}, 'maintained');
       console.log(JSON.stringify({status:'ok',changed:false,warnings:[],sync:{changed:false,switchedToBundled:[],switchedToNpm:[],warnings:[],errors:[]},npm:{outcomes:[]}}));`,
        version,
      );
      try {
        const run = await createUpdateRunAsync({
          trigger: "cli",
          before: { version: runningVersion },
        });
        const database = openOpenClawStateDatabase({ env: process.env });
        // An older candidate must be readable; keep its fixture's live schema at its version.
        if (state !== undefined && state < OPENCLAW_STATE_SCHEMA_VERSION) {
          database.db.exec(`
            PRAGMA user_version = ${state};
            UPDATE schema_meta SET schema_version = ${state} WHERE meta_key = 'primary';
          `);
        }
        expect(
          await prepareUpdate({
            runId: run.runId,
            runningRoot: checkout,
            runningVersion,
            channel: "dev",
            node,
          }),
        ).toMatchObject({ status: "pending" });
        expect(await fs.readFile(marker, "utf8").catch(() => null)).toBe(
          maintained ? "maintained" : null,
        );
        const record = await getUpdateRunAsync(run.runId);
        expect(record?.steps.filter(({ step }) => step === "plugins")).toMatchObject(
          maintained ? [{ status: "completed" }] : [],
        );
        expect(await readTrial()).toMatchObject({ phase: "pending", version });
      } finally {
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    },
  );

  it("defers semver-lower candidate plugin maintenance with a newer schema before the trial", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("GIT_COMMIT", "");
    const marker = path.join(root, "candidate-state-admission");
    const lifecycleUrl = resolveRuntimeWorkerUrl(pluginProcessRuntimeEntrypoints.lifecycleLease);
    const database = openOpenClawStateDatabase({ env: process.env });
    // Exercise the candidate's real plugin lease and schema admission, not plugin-result JSON.
    const admission = `
      import fs from "node:fs";
      import { withPluginLifecycleLease } from ${JSON.stringify(lifecycleUrl.href)};
      import { closeOpenClawStateDatabaseAsync } from ${JSON.stringify(
        resolveRuntimeWorkerUrl(stateNativeProcessEntrypoints.stateDatabase).href,
      )};
      fs.writeFileSync(${JSON.stringify(marker)}, "opening live state");
      try {
        await withPluginLifecycleLease({waitMs:0}, async (lease) => lease.assertOwned());
      } finally {
        await closeOpenClawStateDatabaseAsync();
      }
    `;
    const { checkout } = await repository(
      false,
      ">=1",
      true,
      { state: OPENCLAW_STATE_SCHEMA_VERSION + 1, agent: OPENCLAW_AGENT_SCHEMA_VERSION },
      `const child = spawnSync(process.execPath, ${JSON.stringify([
        ...resolveRuntimeWorkerArgv(lifecycleUrl).slice(0, -1),
        "--input-type=module",
        "--eval",
        admission,
      ])}, {stdio:'inherit'});
       process.exit(child.status ?? 1);`,
      "2026.11.6",
    );
    const owner = acquireGatewayStateOwner({
      databasePath: database.path,
      payload: {
        pid: process.pid,
        createdAt: new Date().toISOString(),
        configPath: path.join(root, "openclaw.json"),
        port: 18789,
        startTime:
          readGatewayLockProcessStartTime(process.pid, process.platform, 1000) ?? undefined,
        processNamespace: readGatewayLockProcessNamespace(),
        role: "gateway",
      },
    });
    const argv = process.argv;
    process.argv = [node, path.join(checkout, "openclaw.mjs"), "gateway"];
    try {
      await owner.run(async () => {
        const run = await createUpdateRunAsync({
          trigger: "cli",
          before: { version: VERSION },
        });
        // Keep the serving handles and ledger alive, but expose an older on-disk schema
        // to the separate candidate process, whose compiled schema contract is current.
        database.db.exec(`
          PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION - 1};
          UPDATE schema_meta SET schema_version = ${OPENCLAW_STATE_SCHEMA_VERSION - 1} WHERE meta_key = 'primary';
        `);
        const outcome = await prepareUpdate({
          runId: run.runId,
          runningRoot: checkout,
          runningVersion: VERSION,
          channel: "dev",
          node,
          acceptCapabilities: true,
        });
        expect(outcome).toMatchObject({ status: "pending" });
        expect(await fs.readFile(marker, "utf8").catch(() => null)).toBeNull();
        expect(database.db.prepare("PRAGMA user_version").get()).toEqual({
          user_version: OPENCLAW_STATE_SCHEMA_VERSION - 1,
        });
        const record = await getUpdateRunAsync(run.runId);
        expect(record?.steps.filter(({ step }) => step === "plugins")).toEqual([]);
        expect(await readTrial()).toMatchObject({ phase: "pending", acceptCapabilities: true });
        owner.assertCurrent();
      });
    } finally {
      process.argv = argv;
      database.db.exec(`
        PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};
        UPDATE schema_meta SET schema_version = ${OPENCLAW_STATE_SCHEMA_VERSION} WHERE meta_key = 'primary';
      `);
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      owner.release();
    }
  });

  it.each([
    { engine: ">=1", source: "tag", runtime: "node", npm: 11 },
    { engine: ">=999", source: "override", runtime: "node", npm: 11 },
    { engine: ">=999", source: "tag", runtime: "bun", npm: 12 },
  ])(
    "checks package $runtime with Node $engine and npm $npm from the $source before installing production dependencies",
    async ({ engine, source, runtime, npm: npmVersion }) => {
      const packedRoot = path.join(root, "packed", "package");
      const bundled = path.join(packedRoot, "node_modules", "fixture-runtime");
      await fs.mkdir(bundled, { recursive: true });
      const stock = path.join(root, "stock.tgz");
      await fs.writeFile(
        path.join(bundled, "package.json"),
        '{"name":"fixture-runtime","version":"2.0.0"}',
      );
      const modulePath = path.join(bundled, "index.js");
      await fs.writeFile(modulePath, "module.exports = 'stock';");
      await exec("tar", ["-czf", stock, "-C", path.dirname(bundled), "fixture-runtime"]);
      await fs.writeFile(modulePath, "module.exports = 'patched';");
      await fs.writeFile(
        path.join(packedRoot, "package.json"),
        JSON.stringify({
          name: "openclaw",
          version: "2026.11.21",
          engines: { node: engine },
          devDependencies: { "fixture-development-only": "1.0.0" },
          workspaces: ["ui", "tools/solid-lint"],
          dependencies: { "fixture-runtime": `file:${stock}` },
          bundleDependencies: ["fixture-runtime"],
          scripts: { prepare: "node development-only.mjs", postinstall: "node production.mjs" },
        }),
      );
      await fs.writeFile(path.join(packedRoot, "pnpm-workspace.yaml"), "packages:\n  - ui\n");
      const installed = path.join(root, "dependencies-installed");
      await fs.mkdir(path.join(root, "etc"));
      await fs.writeFile(
        path.join(root, "etc", "npmrc"),
        `prefix=${path.join(root, "global")}\nregistry=https://fixture.invalid/\n`,
      );
      await fs.writeFile(
        path.join(packedRoot, "production.mjs"),
        `import fs from 'node:fs'; import runtime from 'fixture-runtime';
         if (process.env.OPENCLAW_UPDATE_IN_PROGRESS) process.exit(7);
         if (${runtime === "node"} && (!process.noDeprecation || process.env.npm_config_registry !== 'https://fixture.invalid/')) throw Error('Operator settings lost');
         fs.writeFileSync(${JSON.stringify(installed)}, runtime);`,
      );
      const archive = path.join(root, "openclaw.tgz");
      await exec("tar", ["-czf", archive, "-C", path.dirname(packedRoot), "package"]);
      const installScript = `
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2);
if (process.env.OPENCLAW_UPDATE_IN_PROGRESS) process.exit(7);
if (args[0] === 'pack') {
  fs.copyFileSync(${JSON.stringify(archive)}, 'openclaw.tgz');
  const entry = {id:'openclaw@2026.11.21',filename:'openclaw.tgz',name:'openclaw',version:'2026.11.21'};
  const output = JSON.stringify(${npmVersion} === 12 ? {openclaw:entry} : [entry]);
  process.stdout.write(${npmVersion} === 12 ? output.slice(0, 32) : output);
} else {
  if (process.cwd().split(path.sep).includes('node_modules')) process.exit(8);
  if (args.includes('--production') || !args.includes('--trust')) process.exit(9);
  if (args.includes('-g')) process.exit(12);
  const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  if ('devDependencies' in manifest || 'workspaces' in manifest || 'prepare' in manifest.scripts) process.exit(10);
  if (fs.existsSync('pnpm-workspace.yaml')) process.exit(13);
  if (manifest.dependencies['fixture-runtime'] !== ${JSON.stringify(`file:${stock}`)} || manifest.scripts.postinstall !== 'node production.mjs') process.exit(11);
  require('node:child_process').execFileSync(process.execPath, ['production.mjs']);
}
`;
      await executable("npm", installScript);
      const runner = runtime === "bun" ? await executable("bun", installScript) : node;
      if (source === "override") {
        vi.stubEnv("OPENCLAW_UPDATE_PACKAGE_SPEC", `file:${archive}`);
      }
      const staging = path.join(root, "staging");
      await fs.mkdir(staging);
      const selected = await resolveTarget({
        kind: "package",
        channel: "stable",
        staging,
        ...(source === "tag" ? { tag: `file:${archive}` } : {}),
      });
      if (selected.kind !== "package" || !selected.archivePath) {
        throw new Error("Expected a package target with an owned archive");
      }
      expect(selected).toEqual({
        kind: "package",
        spec: `file:${archive}`,
        archivePath: expect.any(String),
        version: "2026.11.21",
        engines: { node: engine },
        schemaVersions: undefined,
      });
      expect(path.dirname(selected.archivePath)).toBe(staging);
      // The original source can disappear: preparation must consume the metadata's one archive.
      await fs.rm(archive);
      const result = await preparePackage({
        spec: selected.spec,
        archivePath: selected.archivePath,
        staging,
        npm: [requireNodeTool("npm")],
        env: {
          HOME: root,
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          OPENCLAW_UPDATE_IN_PROGRESS: "1",
          NODE_OPTIONS: "--no-deprecation",
          PREFIX: root,
          npm_config_offline: "true",
          npm_config_cache: path.join(root, "cache"),
        },
        node: runner,
        timeoutMs: 10_000,
      });
      if (engine === ">=999" && runtime === "node") {
        expect(result).toMatchObject({ ok: false, reason: "node-engine-mismatch" });
        await expect(fs.stat(installed)).rejects.toMatchObject({
          code: "ENOENT",
        });
        return;
      }
      if (!result.ok) {
        throw new Error(result.stderrTail);
      }
      expect(await fs.readFile(installed, "utf8")).toBe("patched");
      expect(result.releaseRoot).toBe(path.join(staging, "openclaw"));
      await expect(fs.stat(selected.archivePath)).rejects.toMatchObject({
        code: "ENOENT",
      });
      const published = path.join(root, "published");
      await fs.rename(staging, published);
      const cwd = path.join(published, "openclaw");
      expect(JSON.parse(await fs.readFile(path.join(cwd, "package.json"), "utf8")).version).toBe(
        "2026.11.21",
      );
      expect((await exec(node, ["-p", "require('fixture-runtime')"], { cwd })).stdout.trim()).toBe(
        "patched",
      );
    },
  );
});

describe("package release conversion", () => {
  const gitTargets = [true, false, "unreadable"] as const;
  it.each(gitTargets)("admits a Git target with release support %s", async (releaseAware) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const target = await repository(false, ">=1", releaseAware !== false);
    if (releaseAware === "unreadable") {
      const { stdout } = await exec("git", [
        "-C",
        target.checkout,
        "rev-parse",
        "HEAD:src/update/check-release.ts",
      ]);
      const blob = stdout.trim();
      await fs.unlink(
        path.join(target.checkout, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
      );
    }
    vi.stubEnv("HOME", root);
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli", before: { version: "2026.11.6" } });
      const outcome = await prepareUpdate({
        runId: run.runId,
        runningRoot: target.checkout,
        runningVersion: "2026.11.6",
        channel: "dev",
        node,
      });
      expect(outcome.status).toBe(releaseAware === true ? "pending" : "failed");
      if (releaseAware === true) {
        expect(await readTrial()).toMatchObject({ phase: "pending", runId: run.runId });
        if (outcome.status !== "pending") {
          throw new Error("Expected a published release");
        }
        const worktrees = (
          await exec("git", ["-C", target.checkout, "worktree", "list", "--porcelain", "-z"])
        ).stdout
          .split("\0")
          .filter((field) => field.startsWith("worktree "))
          .map((field) => path.resolve(field.slice("worktree ".length)));
        expect(worktrees).toContain(await fs.realpath(outcome.releaseRoot));
        // Like --no-restart, preparation leaves activation to a later Gateway start.
        const retry = await createUpdateRunAsync({ trigger: "cli" });
        expect(
          await prepareUpdate({
            runId: retry.runId,
            runningRoot: target.checkout,
            runningVersion: "2026.11.6",
            channel: "dev",
            node,
          }),
        ).toMatchObject({
          status: "failed",
          reason: "update-running",
          message:
            "Another update is switching releases; if no Gateway is starting, it is waiting for one. Restart the service with `openclaw gateway restart`, or if you run it yourself, stop it if it is running, then start it with `openclaw gateway run`; then update again.",
        });
      } else {
        expect(outcome).toMatchObject(
          releaseAware === "unreadable"
            ? {
                reason: "git-target-lookup-failed",
                message: expect.not.stringContaining("git checkout"),
              }
            : {
                reason: "release-updates-unsupported",
                message: expect.stringContaining(`git checkout ${target.sha}`),
              },
        );
        if (outcome.status !== "failed") {
          throw new Error("Expected unsupported-target refusal");
        }
        expect(
          outcome.record?.steps.filter((step) => step.status === "failed").map((step) => step.step),
        ).toEqual(["staging"]);
        expect(outcome.message).not.toContain("~");
        expect(outcome.message).not.toContain(`"${target.checkout}"`);
        expect(await listUpdateRunsAsync()).toMatchObject([{ runId: run.runId, status: "failed" }]);
        expect(await readTrial()).toBeNull();
        expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
        await expect(
          fs.stat(path.join(target.checkout, ".openclaw-launcher")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });

  it.each(["git", "package"] as const)(
    "refuses an older %s schema before staging",
    async (kind) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const schemaVersions = { state: 36, agent: 43 };
      const target = await repository(false, ">=1", false, schemaVersions);
      const runningRoot = kind === "git" ? target.checkout : path.join(root, "global-package");
      if (kind === "package") {
        await fs.mkdir(runningRoot);
        vi.spyOn(targets, "resolveTarget").mockResolvedValue({
          kind: "package",
          version: "2026.11.6",
          spec: "openclaw@2026.11.6",
          engines: {},
          schemaVersions,
        });
      }
      try {
        openOpenClawStateDatabase({ env: process.env });
        const run = await createUpdateRunAsync({
          trigger: "cli",
          before: { version: "2026.11.21" },
        });
        const outcome = await prepareUpdate({
          runId: run.runId,
          runningRoot,
          runningVersion: "2026.11.21",
          channel: kind === "git" ? "dev" : "stable",
          node: kind === "git" ? node : requireNodeTool("node"),
        });
        expect(outcome).toMatchObject({ status: "failed", reason: "database-schema-preflight" });
        expect(await listUpdateRunsAsync()).toMatchObject([{ runId: run.runId, status: "failed" }]);
        expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
        await expect(fs.stat(path.join(runningRoot, ".openclaw-launcher"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await readTrial()).toBeNull();
      } finally {
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    },
  );

  it.each([false, true])(
    "refuses an unwritable global package before preparing or forwarding it (Windows=%s)",
    async (windows) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const runningRoot = path.join(root, "global-package");
      await fs.mkdir(runningRoot);
      vi.spyOn(targets, "resolveTarget").mockResolvedValue({
        kind: "package",
        version: "2026.11.21",
        spec: "openclaw@2026.11.21",
      });
      const access = vi.mocked(fs.access).getMockImplementation()!;
      vi.mocked(fs.access).mockImplementation(async (file, mode) => {
        if (file === runningRoot) {
          vi.stubGlobal("process", { ...process, platform: windows ? "win32" : "darwin" });
          throw Object.assign(new Error("Read-only global package"), { code: "EACCES" });
        }
        return access(file, mode);
      });
      try {
        openOpenClawStateDatabase({ env: process.env });
        const run = await createUpdateRunAsync({
          trigger: "cli",
          before: { version: "2026.11.6" },
        });
        expect(
          await prepareUpdate({
            runId: run.runId,
            runningRoot,
            runningVersion: "2026.11.6",
            channel: "stable",
            node: requireNodeTool("node"),
          }),
        ).toMatchObject({
          status: "failed",
          reason: "package-not-writable",
          message: windows
            ? `The global package at ${runningRoot} is not writable. Run the update as the user that owns it.`
            : `The global package at ${runningRoot} is not writable. Run the update as the user that owns it, or, if OpenClaw runs as a system service, run: sudo openclaw update`,
        });
        expect(await fs.readdir(runningRoot)).toEqual([]);
        expect(await readTrial()).toBeNull();
      } finally {
        vi.unstubAllGlobals();
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    },
  );

  it.each([
    { releaseAware: true, runtime: "node", adopt: false, readOnly: false },
    { releaseAware: false, runtime: "node", adopt: false, readOnly: false },
    { releaseAware: true, runtime: "bun", adopt: false, readOnly: false },
    { releaseAware: true, runtime: "node", adopt: true, readOnly: false, nodeOnly: true },
    { releaseAware: true, runtime: "node", adopt: true, readOnly: true },
    { releaseAware: false, runtime: "node", adopt: true, readOnly: false },
    // An explicit artifact rebuilt at the installed version is still a new release.
    { releaseAware: true, runtime: "node", build: "rebuilt" },
    { releaseAware: true, runtime: "node", build: "installed" },
  ])(
    "prepares a $runtime package with release support $releaseAware (npm adoption=$adopt, readOnly=$readOnly, build=$build, deferred node-only=$nodeOnly)",
    async ({ releaseAware, runtime, adopt = false, readOnly = false, build, nodeOnly }) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const runningVersion = adopt ? "2026.11.20" : "2026.11.21";
      const runningRoot = adopt
        ? path.join(resolvePrefix(), "releases", "resident", "openclaw")
        : path.join(root, "global", "node_modules", "openclaw");
      const npmPrefix = path.join(root, "npm");
      const frontend = adopt
        ? path.join(
            npmPrefix,
            ...(process.platform === "win32" ? [] : ["lib"]),
            "node_modules",
            "openclaw",
          )
        : runningRoot;
      await fs.mkdir(path.join(runningRoot, "dist"), { recursive: true });
      await fs.writeFile(
        path.join(runningRoot, "package.json"),
        JSON.stringify({ type: "module", version: runningVersion }),
      );
      if (adopt) {
        await fs.mkdir(path.join(frontend, "dist"), { recursive: true });
        await fs.writeFile(
          path.join(frontend, "package.json"),
          '{"name":"openclaw","type":"module","version":"2026.11.21"}',
        );
        const npmBin = process.platform === "win32" ? npmPrefix : path.join(npmPrefix, "bin");
        await fs.mkdir(npmBin, { recursive: true });
        await fs.writeFile(path.join(npmBin, process.platform === "win32" ? "npm.cmd" : "npm"), "");
        await switchLink(runningRoot);
      }
      await fs.copyFile(
        new URL("../../release-launcher-forward.mjs", import.meta.url),
        path.join(frontend, "release-launcher-forward.mjs"),
      );
      for (const entry of ["openclaw.mjs", "dist/index.js"]) {
        const relative = entry === "openclaw.mjs" ? "./" : "../";
        await fs.writeFile(
          path.join(frontend, entry),
          `import { forwardToReleaseLauncher } from '${relative}release-launcher-forward.mjs';
if (!(await forwardToReleaseLauncher(new URL('${relative}', import.meta.url)))) console.log('running');`,
        );
      }
      await fs.writeFile(path.join(runningRoot, "dist", "entry.js"), "console.log('running');");
      if (adopt) {
        await fs.writeFile(path.join(runningRoot, "openclaw.mjs"), "console.log('running');");
      }
      const packedRoot = path.join(root, "packed", "package");
      await fs.mkdir(packedRoot, { recursive: true });
      await fs.mkdir(path.join(packedRoot, "dist"));
      await fs.writeFile(path.join(packedRoot, "dist", "entry.js"), "");
      if (releaseAware) {
        for (const name of ["check-release", "gateway-trial"]) {
          await fs.writeFile(path.join(packedRoot, "dist", `${name}-fixture.mjs`), "");
        }
      }
      if (build) {
        await fs.writeFile(
          path.join(runningRoot, "dist", "build-info.json"),
          '{"buildId":"2026.11.21-installed"}',
        );
        await fs.writeFile(
          path.join(packedRoot, "dist", "build-info.json"),
          JSON.stringify({ buildId: `2026.11.21-${build}` }),
        );
      }
      await fs.writeFile(
        path.join(packedRoot, "package.json"),
        '{"name":"openclaw","version":"2026.11.21","type":"module"}',
      );
      await fs.writeFile(
        path.join(packedRoot, "openclaw.mjs"),
        `import fs from 'node:fs';
const command = process.argv.includes('check-release') ? 'check-release' : 'plugins';
fs.appendFileSync(${JSON.stringify(path.join(root, "release-commands"))}, command + ':' + (process.env.FIXTURE_RUNTIME ?? 'node') + '\\n');
console.log(JSON.stringify(command === 'check-release'
  ? {ok:true,surfaces:[],warnings:[{code:'configured-plugin-path-unavailable',message:'Fixture plugin path is unavailable'}]}
  : {status:'ok',changed:false,warnings:[],sync:{changed:false,switchedToBundled:[],switchedToNpm:[],warnings:[],errors:[]},npm:{outcomes:[]}}));`,
      );
      if (build === "installed") {
        await fs.copyFile(
          path.join(packedRoot, "openclaw.mjs"),
          path.join(runningRoot, "openclaw.mjs"),
        );
      }
      const archive = path.join(root, "candidate.tgz");
      await exec("tar", ["-czf", archive, "-C", path.dirname(packedRoot), "package"]);
      await fs.symlink(requireNodeTool("npm"), path.join(bin, "npm"));
      const runner =
        runtime === "bun"
          ? await executable(
              "bun",
              `const {spawnSync} = require('node:child_process');
if (process.argv[2] !== 'install') {
  const result = spawnSync(process.execPath, process.argv.slice(2), {
    env: {...process.env, FIXTURE_RUNTIME: 'bun'}, stdio: 'inherit',
  });
  process.exit(result.status ?? 1);
}`,
            )
          : node;
      if (runtime === "bun") {
        vi.spyOn(runtimePaths, "resolveBunRuntimeInfo").mockResolvedValue({
          status: "supported",
          version: "1.4.5",
          sqliteVersion: "3.51.3",
          nodeSharedSqlite: false,
          sqliteProbe: { available: true, version: "3.51.3", text: true, blob: true, json: true },
        });
      }
      vi.spyOn(targets, "resolveTarget").mockResolvedValue({
        kind: "package",
        version: "2026.11.21",
        spec: archive,
        engines: {},
      });
      const prefix = resolvePrefix();
      // Native service publication has its own backup/reload proof. At its boundary the
      // running link must already work, while the global package must not yet forward.
      vi.spyOn(serviceConversion, "stageReleaseService").mockImplementation(async () => {
        expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(
          await fs.realpath(runningRoot),
        );
        await expect(fs.stat(path.join(runningRoot, ".openclaw-launcher"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      });
      // A converted deferred update keeps its owner even after only the node service remains.
      if (nodeOnly) {
        mockNodeOnlyInstallation();
      }
      if (readOnly) {
        const writeFile = fs.writeFile.bind(fs);
        vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
          if (file === path.join(frontend, ".openclaw-launcher")) {
            throw Object.assign(new Error("Read-only npm package"), { code: "EACCES" });
          }
          await writeFile(file, data, options);
        });
      }
      try {
        openOpenClawStateDatabase({ env: process.env });
        const run = await createUpdateRunAsync({
          trigger: "cli",
          before: { version: runningVersion },
        });
        const outcome = await prepareUpdate({
          runId: run.runId,
          runningRoot,
          runningVersion,
          channel: "stable",
          node: runner,
          ...(adopt ? { tag: `file:${frontend}` } : {}),
        });
        // Preparation owns these facts before the trial (or a later refusal) can settle.
        const preparedRun = await getUpdateRunAsync(run.runId);
        for (const name of ["pack", "install"]) {
          expect(preparedRun?.steps.find(({ step }) => step === `prepare:${name}`)).toMatchObject({
            status: "completed",
            endedAtMs: expect.any(Number),
          });
        }
        if (!releaseAware) {
          expect(preparedRun?.origin.releaseAdmission).toBeUndefined();
          expect(outcome).toMatchObject({
            status: "failed",
            reason: "release-updates-unsupported",
            message: expect.stringContaining("npm i -g"),
          });
          expect(await readTrial(prefix)).toBeNull();
          expect(await listUpdateRunsAsync()).toMatchObject([
            { runId: run.runId, status: "failed" },
          ]);
          expect(await fs.readdir(path.join(prefix, "releases"))).toEqual(
            adopt ? ["resident"] : [],
          );
          await expect(fs.stat(path.join(frontend, ".openclaw-launcher"))).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect(serviceConversion.stageReleaseService).not.toHaveBeenCalled();
          return;
        }
        if (build === "installed") {
          // The installed build again: nothing is published and the serving install is untouched.
          expect(outcome).toMatchObject({ status: "current", version: "2026.11.21" });
          expect(await getUpdateRunAsync(run.runId)).toMatchObject({
            status: "skipped",
            reason: "already-current",
          });
          expect(await readTrial(prefix)).toBeNull();
          expect(await fs.readdir(path.join(prefix, "releases"))).toEqual([]);
          await expect(fs.stat(path.join(runningRoot, ".openclaw-launcher"))).rejects.toMatchObject(
            { code: "ENOENT" },
          );
          expect(serviceConversion.stageReleaseService).not.toHaveBeenCalled();
          return;
        }
        expect(outcome).toMatchObject({ status: "pending", target: { version: "2026.11.21" } });
        expect(preparedRun?.steps).toContainEqual(
          expect.objectContaining({ step: "candidate-release-check", status: "completed" }),
        );
        expect(preparedRun?.origin.releaseAdmission).toEqual({
          owner: "candidate",
          candidateVersion: "2026.11.21",
          verdict: "admit",
          warnings: [
            {
              code: "configured-plugin-path-unavailable",
              message: "Fixture plugin path is unavailable",
            },
          ],
        });
        if (adopt) {
          expect(serviceConversion.stageReleaseService).not.toHaveBeenCalled();
          if (readOnly) {
            await expect(fs.stat(path.join(frontend, ".openclaw-launcher"))).rejects.toMatchObject({
              code: "ENOENT",
            });
            expect(preparedRun?.steps.find(({ step }) => step === "forwarding")).toMatchObject({
              status: "failed",
              detail: expect.stringContaining("It remains a separate CLI"),
            });
          } else {
            expect(await fs.readFile(path.join(frontend, ".openclaw-launcher"), "utf8")).toBe(
              `${path.join(prefix, "openclaw-launcher.mjs")}\n`,
            );
          }
        }
        expect(await fs.readFile(path.join(root, "release-commands"), "utf8")).toBe(
          `check-release:${runtime}\n`,
        );
        expect(await readTrial(prefix)).toMatchObject({
          phase: "pending",
          previous: runningRoot,
        });
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCLAW_")),
        );
        for (const entry of ["openclaw.mjs", "dist/index.js"]) {
          const result = await exec(node, [path.join(frontend, entry), "--version"], { env });
          expect(result.stdout.trim()).toBe("running");
        }
        expect((await readTrial(prefix))?.phase).toBe("pending");
        vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
        await writeTrial({
          ...(await readTrial(prefix))!,
          phase: "rolled-back",
          outcome: { status: "rolled-back", reason: "new build failed to start", at: Date.now() },
        });
        await announceReady(null);
        const rolledBack = await getUpdateRunAsync(run.runId);
        expect(rolledBack?.status).toBe("failed");
        expect(rolledBack?.origin.releaseAdmission).toEqual(preparedRun?.origin.releaseAdmission);
        for (const name of ["pack", "install"]) {
          expect(rolledBack?.steps.find(({ step }) => step === `prepare:${name}`)).toMatchObject({
            status: "completed",
            startedAtMs: expect.any(Number),
            endedAtMs: expect.any(Number),
          });
        }
      } finally {
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    },
  );
});

registerAlreadyCurrentUpdateTests();

describe("update preflight", () => {
  it("refuses an incompatible engine before preparation", async () => {
    const target = await repository(false, ">=999");
    expect(
      await preflight({
        runningRoot: target.checkout,
        target: { kind: "git", ...target, version: "2026.11.21" },
        prefix: root,
        node,
      }),
    ).toMatchObject({ ok: false, reason: "node-engine-mismatch" });
  });

  it("uses an artifact target's engine metadata without querying it as a registry version", async () => {
    await executable(
      "npm",
      "if (process.argv[2] !== '--version') process.exit(91); console.log('11.0.0');",
    );
    expect(
      await preflight({
        runningRoot: root,
        target: {
          kind: "package",
          spec: path.join(root, "release.tgz"),
          version: "2026.11.21",
          engines: { node: ">=999" },
        },
        prefix: root,
        node,
      }),
    ).toMatchObject({ ok: false, reason: "node-engine-mismatch" });
  });

  it("refuses a missing required tool", async () => {
    const target = await repository();
    await fs.rm(path.join(bin, "pnpm"));
    expect(
      await preflight({
        runningRoot: target.checkout,
        target: { kind: "git", ...target, version: "2026.11.21" },
        prefix: root,
        env: { ...process.env, PATH: bin },
      }),
    ).toMatchObject({ ok: false, reason: "missing-tool" });
  });

  it("refuses a checkout with local changes before preparation", async () => {
    const target = await repository();
    await fs.appendFile(path.join(target.checkout, "package.json"), "\n");
    expect(
      await preflight({
        runningRoot: target.checkout,
        target: { kind: "git", ...target, version: "2026.11.21" },
        prefix: root,
        node,
      }),
    ).toMatchObject({ ok: false, reason: "dirty" });
  });

  it("requires installation space but not a full copy of state databases", async () => {
    const target = await repository();
    const params = {
      runningRoot: target.checkout,
      target: { kind: "git" as const, ...target, version: "2026.11.21" },
      prefix: root,
      node,
    };
    expect(
      await preflight({ ...params, statfs: async () => ({ bavail: 1, bsize: 1 }) }),
    ).toMatchObject({ ok: false, reason: "insufficient-install-space" });
    expect(
      await preflight({
        ...params,
        statfs: async () => ({ bavail: 2_000_000_000, bsize: 1 }),
      }),
    ).toEqual({ ok: true });
  });

  it("prepares an install that runs inside a container", async () => {
    // Devcontainers, LXC and self-built images update their own installs; the official
    // image refuses through its install owner marker instead.
    const target = await repository();
    expect(
      await preflight({
        runningRoot: target.checkout,
        target: { kind: "git", ...target, version: "2026.11.21" },
        prefix: root,
        node,
        env: { ...process.env, container: "podman" },
        statfs: async () => ({ bavail: 2_000_000_000, bsize: 1 }),
      }),
    ).toMatchObject({ ok: true });
  });
});
