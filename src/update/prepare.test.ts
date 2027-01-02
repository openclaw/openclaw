import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { stopChildProcess } from "../../test/helpers/stop-child-process.js";
import { waitForSignalExitBarriers } from "../cli/signal-exit-barrier.js";
import * as terminal from "../cli/terminal-interactivity.js";
import * as updateCli from "../cli/update-cli/shared.js";
import * as serviceAccount from "../cli/update-cli/update-command-admit-service-account.js";
import * as prompts from "../commands/configure.shared.js";
import * as nodeService from "../daemon/node-service.js";
import * as runtimePaths from "../daemon/runtime-paths.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import * as durability from "../infra/directory-durability.js";
import { createFileMutationClock } from "../infra/file-mutation-clock.test-support.js";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import { readGatewayLockProcessStartTime } from "../infra/gateway-lock-process.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { traceStarts } from "../infra/git-worker-lifecycle.test-support.js";
import { packageReleaseLeaseDir } from "../infra/package-release-lease.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import * as leaseOwner from "../infra/state-lease-process-owner.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import type { RecordedUpdateRunDriver } from "../infra/update-run-driver.js";
import { deadDriverFixture } from "../infra/update-run-fixture.test-support.js";
import {
  getUpdateRunAsync,
  getUpdateRunStatusAsync,
  listUpdateRunsAsync,
} from "../infra/update-run-reader.js";
import { reconcileAbandonedUpdateRunsAsync } from "../infra/update-run-reconciliation.js";
import * as updateRunWrites from "../infra/update-run-write.async.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import { readPreferredGitChannelTarget } from "../infra/update-runner-git-target.js";
import { pluginProcessRuntimeEntrypoints } from "../plugins/process-runtime.test-support.js";
import * as processExec from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import * as pidAlive from "../shared/pid-alive.js";
import { PostgresRecoveryDatabaseMismatchError } from "../snapshot/database-backup-errors.js";
import { databaseFixture } from "../state/database-preflight-fixtures.test-support.js";
import { stateNativeProcessEntrypoints } from "../state/native-process-runtime.test-support.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
  parsePackageOpenClawSchemaVersions,
  WITHDRAWN_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import * as maintenance from "../state/openclaw-state-maintenance-context.js";
import * as deadlines from "../utils/absolute-deadline.js";
import { VERSION } from "../version.js";
import { runReleaseUpdateCli } from "./cli.js";
import * as serviceConversion from "./convert-service.js";
import { announceReady } from "./gateway-trial.js";
import * as postgresRecovery from "./postgres-recovery.js";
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
  useIsolatedGitPath,
} from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import * as releaseStore from "./store.js";
import { readTrial, readUpdateLock, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as targets from "./target.js";
import { resolveTarget } from "./target.js";

const exec = promisify(execFile);

async function ignoreFixtureBuildOutputs(checkout: string) {
  await fs.appendFile(
    path.join(checkout, ".git/info/exclude"),
    "\n/dist/\n/steps.txt\n/ui-builds.txt\n",
  );
}
const cleanupStep = "recovery-artifact-cleanup:unpublished-release";

async function recoveryBinding(target: string) {
  const container = path.dirname(target);
  const versions = await Promise.all(
    [container, target].map(async (file) => {
      const stat = await fs.lstat(file, { bigint: true });
      const birth =
        process.platform === "linux" || process.platform === "android" ? 0n : stat.birthtimeNs;
      return `${stat.dev}:${stat.ino}:${birth}`;
    }),
  );
  const git = await fs.lstat(path.join(target, ".git")).then(
    () => true,
    () => false,
  );
  return [path.basename(container), ...versions, ...(git ? ["git"] : [])].join(":");
}

async function cleanupDetail(runId: string) {
  return (await getUpdateRunAsync(runId))?.steps.find(
    (step) => step.step === cleanupStep && step.status === "completed",
  )?.detail;
}

describe("Git prepared release iroh binding", () => {
  it.each(["checkout", "running", "both"] as const)(
    "copies compatible native bytes from %s without compiling",
    async (artifact) => {
      const target = await irohRepository({ artifact, cargo: false });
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
  it("advertises the withdrawn state schema and the running agent schema to update preflight", async () => {
    const manifest = JSON.parse(
      await fs.readFile(new URL("../../package.json", import.meta.url), "utf8"),
    );
    expect(parsePackageOpenClawSchemaVersions(manifest)).toEqual({
      state: WITHDRAWN_STATE_SCHEMA_VERSION,
      agent: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
  });

  it("keeps the repository HEAD recognizable as release-aware", async () => {
    const checkout = await fs.realpath(new URL("../../", import.meta.url));
    expect(await targets.gitTargetSupportsReleaseUpdates(checkout, "HEAD", 30_000)).toBe(true);
  });

  registerGitBuildContextTests();

  it.each([
    { nodeEngine: ">=24.16.0", compatible: true },
    { nodeEngine: ">=999.0.0", compatible: false },
  ])(
    "selects Node for Git builds under Bun with engines.node $nodeEngine",
    async ({ nodeEngine, compatible }) => {
      const target = await repository(false, nodeEngine);
      const staging = path.join(root, "staging");
      const bunBin = path.join(root, "bun-bin");
      await fs.mkdir(bunBin);
      await fs.writeFile(
        path.join(bunBin, "node"),
        `#!${node}\nconsole.error("unsupported build Node"); process.exit(1);\n`,
        { mode: 0o755 },
      );
      const bun = path.join(bunBin, "bun");
      vi.stubGlobal("process", {
        ...process,
        execPath: bun,
        versions: { ...process.versions, bun: "1.4.5" },
      });
      try {
        const result = await prepareGit({
          ...target,
          staging,
          node: bun,
          nodeEngine,
          timeoutMs: 30_000,
        });
        if (compatible) {
          expect(result, result.ok ? undefined : result.stderrTail).toMatchObject({ ok: true });
        } else {
          expect(result).toMatchObject({
            ok: false,
            reason: "preflight-node-runtime-incompatible",
            stderrTail: expect.stringContaining(nodeEngine),
          });
          await expect(fs.access(path.join(staging, "openclaw"))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("keeps newer pins connected and older pins shallow", async () => {
    const { source } = await repository();
    const git = async (cwd: string, ...args: string[]) =>
      (await exec("git", ["-C", cwd, ...args])).stdout.trim();
    await git(source, "commit", "--allow-empty", "-m", "target");
    const sha = await git(source, "rev-parse", "HEAD");
    await git(source, "commit", "--allow-empty", "-m", "tip");
    const checkout = path.join(root, "shallow");
    await git(root, "clone", "--no-local", "--depth=1", source, checkout);

    const pin = (ref: string) => resolveTarget({ kind: "git", channel: "dev", checkout, sha: ref });
    const base = await git(checkout, "rev-parse", "HEAD");
    await git(source, "commit", "--allow-empty", "-m", "upstream");
    const upstream = await git(source, "rev-parse", "HEAD");
    const trace = path.join(root, "pin.trace");
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'maintenance.auto=true'");
    vi.stubEnv("GIT_TRACE2_EVENT", trace);
    await expect(pin(upstream)).resolves.toMatchObject({ sha: upstream });
    expect(await git(checkout, "merge-base", "main", upstream)).toBe(base);

    await expect(pin(sha)).resolves.toMatchObject({ sha });
    expect(await git(checkout, "rev-list", sha)).toBe(sha);
    expect(await traceStarts(trace, "maintenance")).toHaveLength(0);
  });

  it("loads blobless release metadata without starting maintenance", async () => {
    const { source } = await repository(false, ">=1", true);
    const git = async (cwd: string, ...args: string[]) =>
      (await exec("git", ["-C", cwd, ...args])).stdout.trim();
    const checkout = path.join(root, "blobless");
    await git(source, "config", "uploadpack.allowFilter", "true");
    await git(root, "clone", "--no-local", "--filter=blob:none", source, checkout);
    const manifestPath = path.join(source, "package.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    manifest.version = "2026.11.22";
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    await fs.appendFile(path.join(source, "src/update/check-release.ts"), "\n");
    await git(source, "commit", "-am", "upstream");
    const sha = await git(source, "rev-parse", "HEAD");
    const trace = path.join(root, "blobless.trace");
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'maintenance.auto=true'");
    vi.stubEnv("GIT_TRACE2_EVENT", trace);
    await expect(resolveTarget({ kind: "git", channel: "dev", checkout })).resolves.toMatchObject({
      sha,
      version: "2026.11.22",
    });
    await expect(targets.gitTargetSupportsReleaseUpdates(checkout, sha, 30_000)).resolves.toBe(
      true,
    );
    expect(await traceStarts(trace, "maintenance")).toHaveLength(0);
  });

  it("ignores Git column formatting when selecting release tags", async () => {
    const { source, checkout } = await repository();
    const git = async (cwd: string, ...args: string[]) =>
      (await exec("git", ["-C", cwd, ...args])).stdout.trim();
    await git(source, "tag", "v2026.11.20");
    await git(source, "commit", "--allow-empty", "-m", "next");
    const sha = await git(source, "rev-parse", "HEAD");
    await git(source, "tag", "v2026.11.21");
    const head = await git(checkout, "rev-parse", "HEAD");
    await git(checkout, "remote", "set-url", "origin", source);
    await git(checkout, "config", "column.tag", "always");
    const trace = path.join(root, "tags.trace");
    vi.stubEnv("GIT_TRACE2_EVENT", trace);
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'column.tag=always' 'maintenance.auto=true'");
    vi.stubEnv("COLUMNS", "80");
    try {
      await expect(
        resolveTarget({ kind: "git", channel: "stable", checkout }),
      ).resolves.toMatchObject({ sha });
      await expect(
        readPreferredGitChannelTarget({
          root: checkout,
          channel: "stable",
          sha: head,
          timeoutMs: 15_000,
        }),
      ).resolves.toMatchObject({ tag: "v2026.11.21", sha });
      expect(await traceStarts(trace, "maintenance")).toHaveLength(0);
      await git(checkout, "config", "tag.sort", "openclaw-unknown-sort");
      await expect(resolveTarget({ kind: "git", channel: "stable", checkout })).rejects.toThrow(
        /git tag failed: .*openclaw-unknown-sort/su,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps the fixture Git out of a host launcher's search path after changing directories",
    async () => {
      const host = path.join(root, "host");
      await fs.mkdir(host);
      await fs.rename(
        await executable("git-probe", "process.stdout.write(process.env.PATH);"),
        path.join(host, "git"),
      );
      vi.stubEnv("PATH", [bin, path.relative(process.cwd(), host)].join(path.delimiter));
      await useIsolatedGitPath();
      expect(process.env.PATH).toBe(bin);
      const { stdout } = await exec("git", ["--version"], { cwd: root });
      expect(path.isAbsolute(stdout)).toBe(true);
      expect(path.resolve(stdout)).toBe(host);
    },
  );

  it("builds with the target's pnpm when no pnpm is on PATH", async () => {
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
    await useIsolatedGitPath();
    const staging = path.join(root, "staging");
    const result = await prepareGit({ ...target, staging, node, timeoutMs: 30_000 });
    expect(result).toMatchObject({ ok: true, version: "2026.11.21" });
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
    const commands = vi.spyOn(processExec, "runCommandWithTimeout");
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
      const argv = commands.mock.calls.map(([command]) => command.join(" "));
      expect(argv.filter((command) => command.endsWith(":package.json"))).toHaveLength(1);
      expect(argv.filter((command) => command.includes("--batch-check"))).toEqual([]);
      const detail = lastRun?.steps.find(({ step }) => step === "outcome")?.detail;
      expect(detail).toMatch(
        /^\s*ERROR {2}Error: Build failed with 1 error:\n\n\[PARSE_ERROR\] Unexpected token in src\/broken\.ts:1:30\n…\n/u,
      );
      expect(detail).toContain("fixture build failed");
      expect(detail).not.toContain("\x1b");
      expect(detail?.length).toBeLessThanOrEqual(1024);
      expect(error).toHaveBeenCalledWith(
        expect.stringMatching(
          /\nUpdate failed while preparing the update\. Build failed with 1 error: \[PARSE_ERROR\] Unexpected token in src\/broken\.ts:1:30 \[PARSE_ERROR\] fixture build failed(?: \[ELIFECYCLE\][^\n]*)?\nNext: The new version could not be built\. No new version was activated\./u,
        ),
      );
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
    { header: "", pad: 0, long: false },
    { header: "", pad: 1, long: false },
    { header: "Error: boom\\n    at build (file:///fixture/x.mjs:1:1)\\n", pad: 0, long: false },
    { header: "Error: boom\\n    at build (file:///fixture/x.mjs:1:1)\\n", pad: 1, long: false },
    { header: "", pad: 0, long: true },
  ])(
    "keeps only whole short lines at the tail cut (header=$header, pad=$pad, long=$long)",
    async ({ header, pad, long }) => {
      const body = long ? `${"y".repeat(1500)} ` : "x\\n".repeat(550);
      const output = `${header}${body}src/broken.ts:1:30 bad${"!".repeat(pad)}\\n`;
      const { checkout } = await repository(
        `process.stderr.write('${output}'); process.exit(42);`,
        ">=1",
        true,
      );
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      vi.stubEnv("GIT_COMMIT", "");
      vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      try {
        openOpenClawStateDatabase({ env: process.env });
        await runReleaseUpdateCli({
          json: false,
          restart: false,
          runningRoot: checkout,
          storedChannel: "dev",
        });
        const { lastRun } = await getUpdateRunStatusAsync();
        const detail = lastRun?.steps.find(({ step }) => step === "outcome")?.detail ?? "";
        expect(detail.startsWith(header ? "Error: boom\n…\nx\n" : long ? "yyy" : "x\n")).toBe(true);
        expect(detail.length).toBeGreaterThanOrEqual(1023);
        expect(detail).toContain("src/broken.ts:1:30 bad");
      } finally {
        process.exitCode = undefined;
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    },
  );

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
      state: OPENCLAW_STATE_SCHEMA_VERSION + 2,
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

  it("reports recorded phases and steps to onProgress while preparing", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const { checkout } = await repository(false, ">=1", true);
    const observed: Array<{ phase: string; lastStep: string | undefined }> = [];
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({
        trigger: "cli",
        before: { version: "2026.11.5" },
      });
      const outcome = await prepareUpdate({
        runId: run.runId,
        runningRoot: checkout,
        runningVersion: "2026.11.5",
        channel: "dev",
        node,
        onProgress: (record) => {
          observed.push({ phase: record.phase, lastStep: record.steps.at(-1)?.step });
        },
      });
      expect(outcome).toMatchObject({ status: "pending" });
      expect(observed.some((entry) => entry.phase === "staging")).toBe(true);
      expect(observed.some((entry) => entry.lastStep?.startsWith("prepare:"))).toBe(true);
      expect(observed.some((entry) => entry.phase === "validating")).toBe(true);
      expect(observed.at(-1)?.phase).toBe("activating");
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });

  it("stops a local update interrupted during preparation without arming a trial", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const { checkout } = await repository(false, ">=1", true);
    let drained: Promise<void> | undefined;
    vi.spyOn(defaultRuntime, "log").mockImplementation((line) => {
      if (String(line).startsWith("validating")) {
        drained ??= waitForSignalExitBarriers();
      }
    });
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(terminal, "isTerminalInteractive").mockReturnValue(true);
    const select = vi.spyOn(prompts, "select");
    try {
      openOpenClawStateDatabase({ env: process.env });
      await runReleaseUpdateCli({
        json: false,
        restart: false,
        runningRoot: checkout,
        storedChannel: "dev",
      });
      await drained;
      const { lastRun } = await getUpdateRunStatusAsync();
      expect(lastRun).toMatchObject({ status: "failed", reason: "interrupted" });
      expect(lastRun?.steps.map(({ step }) => step)).not.toContain("activating");
      expect(await readTrial()).toBeNull();
      expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
      expect(select).not.toHaveBeenCalled();
    } finally {
      process.exitCode = undefined;
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });

  it("reports an interrupt during validation before publishing, even when the check refuses", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const { checkout } = await repository(false, ">=1", {
      ok: false,
      reason: "fixture release refusal",
      surfaces: [],
    });
    const interrupt = new AbortController();
    const restoredUnder: (string | undefined)[] = [];
    const publish = vi.spyOn(fs, "rename");
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const outcome = await prepareUpdate({
        runId: run.runId,
        runningRoot: checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
        signal: interrupt.signal,
        onProgress: (record) => record.phase === "validating" && interrupt.abort(),
        restoreChannel: async () => {
          restoredUnder.push((await readUpdateLock())?.runId);
        },
      });
      expect(restoredUnder).toEqual([run.runId]);
      expect(outcome).toMatchObject({ status: "failed", reason: "interrupted" });
      expect(await getUpdateRunAsync(run.runId)).toMatchObject({
        status: "failed",
        reason: "interrupted",
      });
      expect(
        publish.mock.calls.filter(([from]) => path.basename(String(from)).startsWith(".staging-")),
      ).toEqual([]);
      expect(await readTrial()).toBeNull();
      expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });

  it("fails an already-current update interrupted during plugin maintenance", async () => {
    const { checkout, sha } = await repository();
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("GIT_COMMIT", sha);
    const plugins = {
      status: "ok",
      changed: true,
      warnings: [],
      reloadTargets: [],
      sync: { changed: true, switchedToBundled: [], switchedToNpm: [], warnings: [], errors: [] },
      npm: { changed: false, outcomes: [] },
      integrityDrifts: [],
    };
    await fs.writeFile(
      path.join(checkout, "openclaw.mjs"),
      `console.log(${JSON.stringify(JSON.stringify(plugins))});`,
    );
    const interrupt = new AbortController();
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const outcome = await prepareUpdate({
        runId: run.runId,
        runningRoot: checkout,
        runningVersion: "2026.11.21",
        channel: "dev",
        sha,
        node,
        signal: interrupt.signal,
        onProgress: (record) =>
          record.steps.some(({ step }) => step === "plugins") && interrupt.abort(),
      });
      expect(outcome).toMatchObject({ status: "failed", reason: "interrupted" });
      expect(await getUpdateRunAsync(run.runId)).toMatchObject({
        status: "failed",
        reason: "interrupted",
      });
      expect(await readTrial()).toBeNull();
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });

  it("defers semver-lower candidate plugin maintenance with a newer schema before the trial", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("GIT_COMMIT", "");
    const marker = path.join(root, "candidate-state-admission");
    const lifecycleUrl = resolveRuntimeWorkerUrl(pluginProcessRuntimeEntrypoints.lifecycleLease);
    const database = openOpenClawStateDatabase({ env: process.env });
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
      { state: OPENCLAW_STATE_SCHEMA_VERSION + 2, agent: OPENCLAW_AGENT_SCHEMA_VERSION },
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
         if (${runtime === "node"} && !process.noDeprecation) throw Error('Node setting lost');
         if (${runtime === "node"} && process.env.npm_config_registry !== 'https://fixture.invalid/') throw Error('Fixture registry lost');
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
  require('node:child_process').execFileSync('node', ['production.mjs'], { stdio: 'inherit' });
}
`;
      await executable("npm", installScript);
      let runner = node;
      if (runtime === "bun") {
        const bunBin = path.join(root, "bun-bin");
        await fs.mkdir(bunBin);
        runner = path.join(bunBin, "bun");
        await fs.rename(await executable("bun", installScript), runner);
        await fs.writeFile(
          path.join(bunBin, "node"),
          `#!${node}\nconsole.error("The Bun lifecycle used the unsupported Node");\nprocess.exit(1);\n`,
          { mode: 0o755 },
        );
      }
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
      await fs.rm(archive);
      const archiveOpens = path.join(root, "archive-opens");
      await fs.writeFile(archiveOpens, "");
      const countOpens = path.join(root, "count-opens.cjs");
      await fs.writeFile(
        countOpens,
        `const fs = require('node:fs'); const open = fs.open;
         fs.open = (file, ...rest) => {
           if (String(file).endsWith('.tgz')) fs.appendFileSync(${JSON.stringify(archiveOpens)}, 'x');
           return open(file, ...rest);
         };`,
      );
      await fs.writeFile(
        path.join(root, "package.json"),
        '{"workspaces":["staging/*"],"scripts":{"postinstall":"echo x > outer-hook"}}',
      );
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
          NODE_OPTIONS: `--no-deprecation --require=${JSON.stringify(countOpens)}`,
          NPM_CONFIG_ALLOW_SCRIPTS: "unrelated",
          npm_config_ignore_scripts: "true",
          npm_config_global: "true",
          npm_config_location: "global",
          npm_config_dry_run: "true",
          npm_config_package_lock: "false",
          npm_config_package_lock_only: "true",
          npm_config_prefix: root,
          npm_config_offline: "true",
          npm_config_cache: path.join(root, "cache"),
        },
        node: runner,
        timeoutMs: 10_000,
      });
      const outerChange = /^(?:node_modules|outer-hook|package-lock\.json)$/u;
      expect((await fs.readdir(root)).filter((name) => outerChange.test(name))).toEqual([]);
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
      if (runtime === "node") {
        expect(await fs.readFile(archiveOpens, "utf8")).toBe("x");
      }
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

  it.each([
    ["pack-destination"],
    ["dry-run"],
    ["package-lock-only"],
    ["pack-destination", "dry-run", "package-lock-only"],
  ])("stages packages despite user npmrc %s", async (...settings) => {
    const pkg = path.join(root, "pkg");
    const externalDest = path.join(root, "external-pack");
    const staging = path.join(root, "staging");
    await Promise.all([pkg, externalDest, staging].map((dir) => fs.mkdir(dir)));
    const sentinel = path.join(externalDest, "openclaw-2026.11.21.tgz");
    const userconfig = path.join(root, ".npmrc");
    const values: Record<string, string> = {
      "pack-destination": externalDest.replaceAll("\\", "/"),
      "dry-run": "true",
      "package-lock-only": "true",
    };
    await Promise.all([
      fs.writeFile(path.join(pkg, "package.json"), '{"name":"openclaw","version":"2026.11.21"}'),
      fs.writeFile(sentinel, "keep-existing"),
      fs.writeFile(userconfig, settings.map((key) => `${key}=${values[key]}\n`).join("")),
    ]);
    const result = await preparePackage({
      spec: pkg,
      staging,
      npm: [requireNodeTool("npm")],
      node,
      timeoutMs: 10_000,
      env: {
        HOME: root,
        USERPROFILE: root,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        npm_config_userconfig: userconfig,
        npm_config_offline: "true",
        npm_config_cache: path.join(root, "cache"),
      },
    });
    expect(result).toMatchObject({ ok: true, version: "2026.11.21" });
    expect(await fs.readdir(externalDest)).toEqual(["openclaw-2026.11.21.tgz"]);
    expect(await fs.readFile(sentinel, "utf8")).toBe("keep-existing");
  });
});

describe("Windows staging rename resilience", () => {
  it("retries the staged package rename when Windows briefly locks it", async () => {
    const packedRoot = path.join(root, "packed", "package");
    await fs.mkdir(packedRoot, { recursive: true });
    await fs.writeFile(
      path.join(packedRoot, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.11.21", type: "module" }),
    );
    const archive = path.join(root, "openclaw.tgz");
    await exec("tar", ["-czf", archive, "-C", path.dirname(packedRoot), "package"]);
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);
    const prefix = path.join(staging, "npm-prefix");
    const releaseRoot = path.join(staging, "openclaw");
    const stagedSource = path.join(prefix, "node_modules", "openclaw");
    const realRename = fs.rename.bind(fs);
    const runCommand = processExec.runCommandWithTimeout;
    let injected = false;
    let stagingRenameAttempts = 0;
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
      const result = await runCommand(argv, options);
      if (result.code === 0 && argv.includes("install")) {
        vi.stubGlobal("process", { ...process, platform: "win32" });
      }
      return result;
    });
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (from === stagedSource && to === releaseRoot) {
        stagingRenameAttempts++;
        if (!injected) {
          injected = true;
          throw Object.assign(new Error("EPERM: operation not permitted, rename"), {
            code: "EPERM",
          });
        }
      }
      return realRename(from, to);
    });
    try {
      const result = await preparePackage({
        spec: "openclaw@2026.11.21",
        archivePath: archive,
        staging,
        npm: [requireNodeTool("npm")],
        node,
        timeoutMs: 10_000,
        env: {
          HOME: root,
          PATH: process.env.PATH,
          npm_config_offline: "true",
          npm_config_cache: path.join(root, "cache"),
        },
      });
      if (!result.ok) {
        throw new Error(result.stderrTail);
      }
      expect(injected).toBe(true);
      expect(stagingRenameAttempts).toBe(2);
      expect(result).toMatchObject({ ok: true, releaseRoot, version: "2026.11.21" });
      expect(
        JSON.parse(await fs.readFile(path.join(releaseRoot, "package.json"), "utf8")).version,
      ).toBe("2026.11.21");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("interrupted npm downloads", () => {
  it.each([
    {
      stderr:
        "\u001b[1mnpm\u001b[22m \u001b[31merror\u001b[39m \u001b[94mcode\u001b[39m ECONNRESET",
      failures: 1,
      steps: ["pack", "pack", "install", "install"],
    },
    {
      stderr: "npm error code EIDLETIMEOUT",
      failures: 1,
      steps: ["pack", "pack", "install", "install"],
    },
    {
      stderr: "npm error code ETIMEDOUT\nnpm error syscall read\nnpm error errno -110",
      failures: 1,
      steps: ["pack", "pack", "install", "install"],
    },
    {
      stderr: "npm error code ETIMEDOUT\nnpm error syscall connect\nnpm error errno -110",
      failures: 1,
      steps: ["pack"],
    },
    { stderr: "npm ERR! code ECONNRESET", failures: 2, steps: ["pack", "pack"] },
    { stderr: "npm error code E404", failures: 1, steps: ["pack"] },
    { stderr: "npm error code EINTEGRITY", failures: 1, steps: ["pack"] },
    {
      stderr: "npm error code 1\nnpm error npm error code ECONNRESET",
      failures: 1,
      steps: ["pack"],
    },
  ])(
    "runs $steps when npm fails $failures time(s) with $stderr",
    async ({ stderr, failures, steps }) => {
      const packed = path.join(root, "packed", "package");
      const manifest = JSON.stringify({ name: "openclaw", version: "2026.11.21" });
      await fs.mkdir(packed, { recursive: true });
      await fs.writeFile(path.join(packed, "package.json"), manifest);
      const archive = path.join(root, "openclaw.tgz");
      await exec("tar", ["-czf", archive, "-C", path.dirname(packed), "package"]);
      const staging = path.join(root, "staging");
      await fs.mkdir(staging);
      const started: string[] = [];
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
        const step = argv[1]!;
        const versionProbe = step === "--version";
        if (!versionProbe) {
          expect(argv).toContain("--heading=npm");
          started.push(step);
        }
        const interrupted =
          !versionProbe && started.filter((name) => name === step).length <= failures;
        const cwd = (options as processExec.CommandOptions).cwd!;
        if (step === "install") {
          const installed = path.join(cwd, "node_modules", "openclaw");
          await fs.mkdir(installed, { recursive: true });
          await fs.writeFile(
            path.join(installed, interrupted ? "partial" : "package.json"),
            manifest,
          );
        } else if (step === "pack" && !interrupted) {
          await fs.copyFile(archive, path.join(cwd, "openclaw.tgz"));
        }
        return {
          stdout: versionProbe ? "11.21.3\n" : "",
          stderr: interrupted ? stderr : "",
          code: interrupted ? 1 : 0,
          signal: null,
          killed: false,
          termination: "exit",
        };
      });

      const result = await preparePackage({
        spec: "openclaw@2026.11.21",
        staging,
        npm: ["npm"],
        node,
        timeoutMs: 10_000,
      });

      expect(started).toEqual(steps);
      if (steps.includes("install")) {
        expect(result).toMatchObject({ ok: true, version: "2026.11.21" });
        expect(await fs.readdir(path.join(staging, "openclaw"))).toEqual(["package.json"]);
      } else {
        expect(result).toMatchObject({ ok: false, stderrTail: stderr });
      }
    },
  );
});

describe("package preparation npm freshness", () => {
  it("lets npm pack and install the selected fresh release despite min-release-age", async () => {
    const packedRoot = path.join(root, "packed", "package");
    await fs.mkdir(packedRoot, { recursive: true });
    await fs.writeFile(
      path.join(packedRoot, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.11.21", type: "module" }),
    );
    const archive = path.join(root, "openclaw.tgz");
    await exec("tar", ["-czf", archive, "-C", path.dirname(packedRoot), "package"]);
    await fs.writeFile(path.join(root, ".npmrc"), "min-release-age=7\n");
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);
    const npmEnvs: Record<string, NodeJS.ProcessEnv | undefined> = {};
    const runCommand = processExec.runCommandWithTimeout;
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
      if (argv[0] === node && argv[1] === "--version") {
        return { ...(await runCommand(argv, options)), stdout: "v24.24.0\n" };
      }
      const command = argv.find((arg) => arg === "pack" || arg === "install");
      if (command && typeof options === "object") {
        npmEnvs[command] = options.baseEnv;
        if (!process.versions.bun && process.platform !== "win32") {
          expect(argv.slice(0, 3)).toEqual([node, "--no-maglev", "--no-concurrent-sparkplug"]);
        }
      }
      return runCommand(argv, options);
    });
    const result = await preparePackage({
      spec: `file:${archive}`,
      staging,
      npm: [requireNodeTool("npm")],
      node,
      timeoutMs: 10_000,
      env: {
        HOME: root,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        npm_config_offline: "true",
        npm_config_cache: path.join(root, "cache"),
      },
    });
    if (!result.ok) {
      throw new Error(result.stderrTail);
    }
    const bypass = {
      // nosemgrep: security.opengrep.ghsa-j425-whc4-4jgc.openclaw-dangerous-host-env-override-pivots -- Test-only expectation of the env the fake npm received; no host env is overridden.
      [process.platform === "win32" ? "NPM_CONFIG_MIN_RELEASE_AGE" : "npm_config_min_release_age"]:
        "0",
    };
    expect(npmEnvs).toEqual({
      pack: expect.objectContaining(bypass),
      install: expect.objectContaining(bypass),
    });
  });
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
        const trial = (await readTrial())!;
        expect(trial).toMatchObject({ phase: "pending", runId: run.runId });
        const worktrees = (
          await exec("git", ["-C", target.checkout, "worktree", "list", "--porcelain", "-z"])
        ).stdout
          .split("\0")
          .filter((field) => field.startsWith("worktree "))
          .map((field) => path.resolve(field.slice("worktree ".length)));
        expect(worktrees).toContain(await fs.realpath(path.resolve(resolvePrefix(), trial.target)));
        const retry = await createUpdateRunAsync({ trigger: "cli" });
        const now = Date.now;
        let elapsedMs = 0;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + elapsedMs);
        const discard = vi
          .spyOn(postgresRecovery, "discardUpdatePostgresRecovery")
          .mockImplementationOnce(async () => {
            elapsedMs = 60_001;
          });
        await expect(
          prepareUpdate({
            runId: retry.runId,
            runningRoot: target.checkout,
            runningVersion: "2026.11.6",
            channel: "dev",
            timeoutMs: 60_000,
            node,
          }),
        ).resolves.toMatchObject({
          status: "pending",
          warning: expect.stringContaining("cleanup"),
          record: { runId: retry.runId, status: "running" },
        });
        clock.mockRestore();
        expect(
          discard.mock.calls.map(([request]) => [
            request.runId,
            request.signal instanceof AbortSignal,
          ]),
        ).toEqual([[run.runId, true]]);
        discard.mockRestore();
        expect(await readTrial()).toMatchObject({ phase: "pending", runId: retry.runId });
        expect(await getUpdateRunAsync(retry.runId)).toMatchObject({
          phase: "activating",
          status: "running",
        });
        expect(await getUpdateRunAsync(run.runId)).toMatchObject({
          status: "failed",
          reason: "interrupted",
        });
        await writeTrial({ ...(await readTrial())!, runId: "app-published" });
        const after = await createUpdateRunAsync({ trigger: "cli" });
        expect(
          await prepareUpdate({
            runId: after.runId,
            runningRoot: target.checkout,
            runningVersion: "2026.11.6",
            channel: "dev",
            node,
          }),
        ).toMatchObject({ status: "pending" });
        expect(await readTrial()).toMatchObject({ phase: "pending", runId: after.runId });
        const published = await createUpdateRunAsync({ trigger: "cli" });
        const lost = new Error("Prior trial cleanup lost custody after publication");
        vi.spyOn(postgresRecovery, "discardUpdatePostgresRecovery").mockRejectedValueOnce(lost);
        await expect(
          prepareUpdate({
            runId: published.runId,
            runningRoot: target.checkout,
            runningVersion: "2026.11.6",
            channel: "dev",
            node,
          }),
        ).rejects.toBe(lost);
        expect(await readTrial()).toMatchObject({ phase: "pending", runId: published.runId });
        expect(await getUpdateRunAsync(published.runId)).toMatchObject({
          phase: "activating",
          status: "running",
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

  it.each([
    "final cutover: foreign namespace driver",
    "final cutover: unbound handoff parent driver",
    "final cutover: foreign handoff parent driver",
    "final cutover: foreign previous driver",
    "final cutover: legacy namespace missing driver",
    "final cutover: privately matched dead handoff driver",
    "timeout",
    "retained",
    "ledger unavailable",
    "bare prior marker",
    "root changed before supersession",
    "replaced root",
    "replaced container",
    "retired ledger unavailable",
    "dead driver",
    "live driver",
    "unknown driver",
    "missing driver",
    "live parent dead helper driver",
    "unknown parent dead helper driver",
    "reconciled live parent dead helper driver",
  ] as const)(
    "keeps superseded recovery discoverable across replacement: %s",
    async (mode) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      vi.stubEnv("HOME", root);
      const target = await repository(false, ">=1", true);
      await ignoreFixtureBuildOutputs(target.checkout);
      const interrupt = mode === "dead driver" ? new AbortController() : undefined;
      const prepare = (runId: string, signal?: AbortSignal) =>
        prepareUpdate({
          runId,
          signal,
          runningRoot: target.checkout,
          runningVersion: "2026.11.6",
          channel: "dev",
          node,
        });
      try {
        openOpenClawStateDatabase({ env: process.env });
        const unsettled = mode.endsWith(" driver");
        let driver: RecordedUpdateRunDriver | undefined = unsettled
          ? undefined
          : deadDriverFixture().dead;
        if (mode === "dead driver") {
          driver = deadDriverFixture().dead;
        } else if (mode === "live driver" || mode === "unknown driver") {
          driver = deadDriverFixture().driver;
          if (mode === "unknown driver") {
            driver = { ...driver, host: "other.example.test" };
          }
        }
        const handoff = mode.endsWith("parent dead helper driver");
        const fixtureDriver = deadDriverFixture();
        if (handoff) {
          driver = mode.startsWith("unknown")
            ? { ...fixtureDriver.driver, host: "other.example.test" }
            : fixtureDriver.driver;
        }
        const local = leaseOwner.captureNamespacedStateLeaseProcessOwner();
        const namespace = (pidNamespace: number) =>
          JSON.stringify([
            "linux",
            "bad0cafe-0000-4000-8000-000000000001",
            `pid:[${pidNamespace}]`,
            null,
          ]);
        vi.spyOn(leaseOwner, "captureNamespacedStateLeaseProcessOwner").mockReturnValue({
          ...local,
          namespace: namespace(11),
        });
        if (driver) {
          driver = { ...driver, namespace: namespace(11) };
        }
        const dead = { ...fixtureDriver.dead, namespace: namespace(11) };
        let previousDrivers: RecordedUpdateRunDriver[] | undefined;
        let managedHandoff =
          handoff && driver ? { parent: driver, helper: fixtureDriver.dead } : undefined;
        const deadDrivers =
          mode === "dead driver" || mode === "final cutover: privately matched dead handoff driver";
        if (mode.startsWith("final cutover:")) {
          const absent = { ...fixtureDriver.dead, pid: 2_147_483_647 };
          const probe = pidAlive.isPidDefinitelyDead;
          vi.spyOn(pidAlive, "isPidDefinitelyDead").mockImplementation(
            (pid) => pid === absent.pid || probe(pid),
          );
          driver = dead;
          if (mode === "final cutover: foreign namespace driver") {
            driver = { ...absent, namespace: namespace(12) };
          } else if (mode === "final cutover: legacy namespace missing driver") {
            driver = absent;
          } else if (mode === "final cutover: foreign previous driver") {
            previousDrivers = [{ ...absent, namespace: namespace(12) }];
          } else {
            managedHandoff = { parent: absent, helper: dead };
            if (deadDrivers || mode === "final cutover: foreign handoff parent driver") {
              previousDrivers = [{ ...absent, namespace: namespace(deadDrivers ? 11 : 12) }];
            }
          }
        }
        const old = await createUpdateRunAsync({
          trigger: "cli",
          origin: { driver, previousDrivers, managedHandoff },
        });
        expect(await prepare(old.runId)).toMatchObject({ status: "pending" });
        const original = (await readTrial())!;
        const oldRoot = path.resolve(resolvePrefix(), original.target);
        const release = path.dirname(oldRoot);
        const recovery = path.join(release, ".postgres-recovery");
        await fs.mkdir(recovery);
        await fs.writeFile(path.join(recovery, "receipts.sqlite"), old.runId);
        const next = await createUpdateRunAsync({ trigger: "cli" });
        const binding = await recoveryBinding(oldRoot);
        const changedBefore = mode === "root changed before supersession";
        if (mode === "bare prior marker" || changedBefore) {
          await updateRunWrites.recordUpdateRunStepAsync(old.runId, {
            step: cleanupStep,
            status: "completed",
            detail: changedBefore ? `${binding}:pending` : path.basename(release),
          });
          if (changedBefore) {
            await fs.rename(oldRoot, path.join(root, "original-root"));
            await fs.mkdir(oldRoot);
          }
        }
        const publish = releaseStore.createTrialPending;
        let savedBeforePublish: string | undefined;
        let lockOwner: string | undefined;
        const publishing = vi
          .spyOn(releaseStore, "createTrialPending")
          .mockImplementationOnce(async (...args) => {
            savedBeforePublish = await cleanupDetail(old.runId);
            lockOwner = (await readUpdateLock())?.runId;
            const pending = await publish(...args);
            if (mode === "timeout") {
              vi.spyOn(deadlines, "scheduleAbsoluteDeadline").mockImplementationOnce(
                (_at, expire) => {
                  expire();
                  return () => {};
                },
              );
            }
            return pending;
          });
        if (mode === "ledger unavailable") {
          const write = updateRunWrites.recordUpdateRunStepAsync;
          vi.spyOn(updateRunWrites, "recordUpdateRunStepAsync").mockImplementation(
            (id, row, ...rest) =>
              id === old.runId && row.step === cleanupStep
                ? Promise.resolve(undefined)
                : write(id, row, ...rest),
          );
        }
        const finish = updateRunWrites.finishUpdateRunAsync;
        const interrupted = vi
          .spyOn(updateRunWrites, "finishUpdateRunAsync")
          .mockImplementation(async (id, ...args) => {
            if (id === old.runId && unsettled) {
              interrupt?.abort();
              throw new Error("Previous run settlement interrupted");
            }
            return finish(id, ...args);
          });
        const write = updateRunWrites.recordUpdateRunStepAsync;
        const retiredWrite =
          mode === "retired ledger unavailable"
            ? vi
                .spyOn(updateRunWrites, "recordUpdateRunStepAsync")
                .mockImplementation((id, row, options) =>
                  id === old.runId && row.step === cleanupStep && row.detail === binding
                    ? Promise.resolve(undefined)
                    : write(id, row, options),
                )
            : undefined;
        const discard = vi
          .spyOn(postgresRecovery, "discardUpdatePostgresRecovery")
          .mockImplementation(async (request) => {
            if (retiredWrite) {
              if (!request.preserveReceipt) {
                await fs.rm(recovery, { recursive: true });
              }
              return;
            }
            throw new postgresRecovery.PreparedPostgresRecoveryRetainedError(
              "Retained for inspection",
            );
          });
        if (mode === "ledger unavailable" || mode === "bare prior marker" || changedBefore) {
          expect(await prepare(next.runId)).toMatchObject({ status: "failed" });
          expect(publishing).not.toHaveBeenCalled();
          expect(await readTrial()).toEqual(original);
          expect((await getUpdateRunAsync(old.runId))?.status).toBe("running");
          expect(discard).not.toHaveBeenCalled();
          if (mode === "bare prior marker") {
            expect(await cleanupDetail(old.runId)).toBe(path.basename(release));
          }
          if (changedBefore) {
            expect(await cleanupDetail(old.runId)).toBe(`${binding}:pending`);
            expect(await fs.readFile(path.join(recovery, "receipts.sqlite"), "utf8")).toBe(
              old.runId,
            );
          }
          return;
        }
        if (mode === "timeout") {
          await expect(prepare(next.runId)).resolves.toMatchObject({
            status: "pending",
            warning: expect.stringContaining("cleanup"),
            record: { runId: next.runId },
          });
          expect(discard).not.toHaveBeenCalled();
        } else if (unsettled) {
          if (deadDrivers) {
            await expect(prepare(next.runId, interrupt?.signal)).rejects.toThrow(
              "Previous run settlement interrupted",
            );
            expect(await getUpdateRunAsync(next.runId)).toMatchObject({
              status: "running",
              phase: "activating",
            });
          } else {
            expect(await prepare(next.runId)).toMatchObject({ status: "pending" });
            expect(interrupted.mock.calls.some(([id]) => id === old.runId)).toBe(false);
          }
          expect(discard).not.toHaveBeenCalled();
        } else if (retiredWrite) {
          await expect(prepare(next.runId)).rejects.toThrow("Could not record unpublished");
          expect(discard).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ preserveReceipt: true }),
          );
        } else {
          expect(await prepare(next.runId)).toMatchObject({ status: "pending" });
          expect(discard).toHaveBeenCalledOnce();
        }
        interrupted.mockRestore();
        retiredWrite?.mockRestore();
        expect(lockOwner).toBe(next.runId);
        expect(await readTrial()).toMatchObject({ runId: next.runId, phase: "pending" });
        expect((await getUpdateRunAsync(old.runId))?.status).toBe(unsettled ? "running" : "failed");
        expect(await fs.readFile(path.join(recovery, "receipts.sqlite"), "utf8")).toBe(old.runId);
        if (mode === "replaced root") {
          await fs.rename(oldRoot, path.join(root, "original-root"));
          await fs.mkdir(oldRoot);
        } else if (mode === "replaced container") {
          const moved = path.join(root, "original-container");
          await fs.rename(release, moved);
          await fs.mkdir(release);
          await fs.rename(path.join(moved, "openclaw"), oldRoot);
          await fs.rename(path.join(moved, ".postgres-recovery"), recovery);
        }
        if (mode === "reconciled live parent dead helper driver") {
          const [reconciled] = await reconcileAbandonedUpdateRunsAsync({ runIds: [old.runId] });
          expect(reconciled).toMatchObject({ status: "failed", reason: "handoff-terminated" });
        }
        discard.mockClear().mockImplementation(async (request) => {
          expect(request.runId).toBe(old.runId);
          expect(request.releaseRoot).toBe(oldRoot);
          if (!request.preserveReceipt) {
            await fs.rm(recovery, { recursive: true });
          }
        });
        vi.spyOn(targets, "resolveTarget").mockRejectedValueOnce(new Error("Stop after cleanup"));
        const retry = await createUpdateRunAsync({ trigger: "cli" });
        expect(await prepare(retry.runId)).toMatchObject({ status: "failed", reason: "no-target" });
        if (mode.startsWith("replaced ") || (unsettled && !deadDrivers)) {
          expect(discard).not.toHaveBeenCalled();
          expect(await fs.readFile(path.join(recovery, "receipts.sqlite"), "utf8")).toBe(old.runId);
          expect((await fs.stat(oldRoot)).isDirectory()).toBe(true);
          expect(await cleanupDetail(old.runId)).toBe(`${binding}:pending`);
          expect((await getUpdateRunAsync(old.runId))?.status).toBe(
            unsettled && mode !== "reconciled live parent dead helper driver"
              ? "running"
              : "failed",
          );
        } else {
          await expect(fs.lstat(release)).rejects.toMatchObject({ code: "ENOENT" });
          expect((await getUpdateRunAsync(old.runId))?.status).toBe("failed");
          expect(discard.mock.calls.map(([request]) => Boolean(request.preserveReceipt))).toEqual([
            true,
            false,
          ]);
        }
        expect(savedBeforePublish).toBe(`${binding}:pending`);
        expect(await readTrial()).toMatchObject({ runId: next.runId });
      } finally {
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    },
    90_000,
  );

  it.each([
    { version: "2026.11.6", refuse: true, reason: "downgrade-confirmation-required" },
    { version: "2026.11.6", refuse: false, reason: "package-not-writable" },
    { version: "2026.11.22", refuse: false, reason: "package-not-writable" },
  ])(
    "stops at $reason for npm target $version (refuse=$refuse)",
    async ({ version, refuse, reason }) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const runningRoot = path.join(root, "global-package");
      await fs.mkdir(runningRoot);
      vi.spyOn(targets, "resolveTarget").mockResolvedValue({
        kind: "package",
        version,
        spec: `openclaw@${version}`,
      });
      const access = vi.mocked(fs.access).getMockImplementation()!;
      vi.mocked(fs.access).mockImplementation(async (file, mode) => {
        if (file === runningRoot) {
          throw Object.assign(new Error("Read-only global package"), { code: "EACCES" });
        }
        return access(file, mode);
      });
      const admitTarget = vi.fn(async (_current: boolean, target?: string) => {
        if (refuse) {
          throw new UpdatePreMutationError("downgrade-confirmation-required", `${target} is older`);
        }
      });
      try {
        openOpenClawStateDatabase({ env: process.env });
        const run = await createUpdateRunAsync({
          trigger: "chat",
          before: { version: "2026.11.21" },
        });
        const outcome = await prepareUpdate({
          runId: run.runId,
          runningRoot,
          runningVersion: "2026.11.21",
          channel: "stable",
          node: requireNodeTool("node"),
          admitTarget,
        });
        expect(outcome).toMatchObject({
          status: "failed",
          reason,
          record: { status: refuse ? "skipped" : "failed" },
        });
        expect(admitTarget).toHaveBeenCalledExactlyOnceWith(false, version);
        expect(outcome).toMatchObject(refuse ? { message: `${version} is older` } : {});
        expect(await fs.readdir(path.join(resolvePrefix(), "releases")).catch(() => [])).toEqual(
          [],
        );
        expect(await readTrial()).toBeNull();
      } finally {
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    },
  );

  it.each(["git", "package"] as const)(
    "reports database checks before refusing an older %s schema",
    async (kind) => {
      const fixture = databaseFixture(path.join(root, "state"));
      vi.stubEnv("OPENCLAW_STATE_DIR", fixture.dir);
      fixture.agent();
      fixture.close();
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
        const progress: (string | undefined)[] = [];
        const outcome = await prepareUpdate({
          runId: run.runId,
          runningRoot,
          runningVersion: "2026.11.21",
          channel: kind === "git" ? "dev" : "stable",
          node: kind === "git" ? node : requireNodeTool("node"),
          onProgress: (record) => {
            const last = record.steps.at(-1);
            if (last?.step === "prepare:databases" && last.status === "in_progress") {
              progress.push(last.detail);
            }
          },
        });
        expect(progress).toEqual([undefined, "1 checked"]);
        expect(outcome).toMatchObject({ status: "failed", reason: "database-schema-preflight" });
        const runs = await listUpdateRunsAsync();
        expect(runs).toMatchObject([{ runId: run.runId, status: "failed" }]);
        expect(runs[0]?.steps.at(-1)?.detail).toBeUndefined();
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

  it.each([
    [false, "openclaw@2026.11.21"],
    [true, "openclaw@2026.11.21"],
    [false, "/builds/openclaw-2026.11.21.tgz"],
  ])(
    "refuses an unwritable global package before preparing or forwarding it (Windows=%s, %s)",
    async (windows, spec) => {
      const advice = vi
        .spyOn(serviceAccount, "unwritablePackageAdvice")
        .mockResolvedValue("Working update.");
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const runningRoot = path.join(root, "global-package");
      await fs.mkdir(runningRoot);
      vi.spyOn(targets, "resolveTarget").mockResolvedValue({
        kind: "package",
        version: "2026.11.21",
        spec,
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
          message: `The global package at ${runningRoot} is not writable. Working update.`,
        });
        expect(advice).toHaveBeenCalledWith(expect.anything(), runningRoot, spec, undefined);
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
    { releaseAware: true, runtime: "node", separateNpm: true },
    {
      releaseAware: false,
      runtime: "node",
      schemaVersions: {
        state: OPENCLAW_STATE_SCHEMA_VERSION,
        agent: OPENCLAW_AGENT_SCHEMA_VERSION,
      },
    },
    { releaseAware: true, runtime: "bun", adopt: false, readOnly: false },
    { releaseAware: true, runtime: "node", adopt: true, readOnly: false, nodeOnly: true },
    { releaseAware: true, runtime: "node", adopt: true, readOnly: true },
    { releaseAware: false, runtime: "node", adopt: true, readOnly: false },
    { releaseAware: true, runtime: "node", build: "rebuilt" },
    { releaseAware: true, runtime: "node", build: "installed" },
    { releaseAware: true, runtime: "node", gitChannel: "stable" as const, build: "installed" },
    { releaseAware: true, runtime: "node", gitChannel: "beta" as const, restart: false },
    { releaseAware: false, runtime: "node", gitChannel: "stable" as const },
  ])(
    "prepares a $runtime package with release support $releaseAware (npm adoption=$adopt, readOnly=$readOnly, build=$build, deferred node-only=$nodeOnly, Git channel=$gitChannel, separate npm=$separateNpm)",
    async ({
      releaseAware,
      runtime,
      adopt = false,
      readOnly = false,
      build,
      nodeOnly,
      gitChannel,
      restart,
      separateNpm,
      schemaVersions,
    }) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const runningVersion = adopt ? "2026.11.20" : "2026.11.21";
      const activate = Boolean(gitChannel && build === "installed");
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
      if (gitChannel) {
        await fs.mkdir(runningRoot, { recursive: true });
        await exec("git", ["init", runningRoot]);
      }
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
      await fs.writeFile(
        path.join(packedRoot, "dist", "entry.js"),
        activate ? "console.log('package runtime');" : "",
      );
      if (activate) {
        await fs.writeFile(
          path.join(packedRoot, "dist", "index.js"),
          `process.on('message', message => {
  if (message.type === 'openclaw.stop') process.exit(0);
  if (message.type === 'openclaw.trial' && message.trial?.phase === 'committed') console.log('package ready');
});
process.on('disconnect', () => process.exit(0));
process.send({type:'openclaw.ready',buildId:'2026.11.21-installed'});`,
        );
      }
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
      if (build === "installed" && !gitChannel) {
        await fs.copyFile(
          path.join(packedRoot, "openclaw.mjs"),
          path.join(runningRoot, "openclaw.mjs"),
        );
      }
      const archive = path.join(root, "candidate.tgz");
      await exec("tar", ["-czf", archive, "-C", path.dirname(packedRoot), "package"]);
      const npmBin = separateNpm ? path.join(root, "npm-bin") : bin;
      if (separateNpm) {
        await fs.mkdir(npmBin);
        vi.stubEnv("PATH", `${npmBin}${path.delimiter}${process.env.PATH}`);
      }
      await fs.symlink(requireNodeTool("npm"), path.join(npmBin, "npm"));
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
        schemaVersions,
      });
      const prefix = resolvePrefix();
      vi.spyOn(serviceConversion, "stageReleaseService").mockImplementation(async () => {
        expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(
          await fs.realpath(runningRoot),
        );
        await expect(fs.stat(path.join(runningRoot, ".openclaw-launcher"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      });
      if (nodeOnly) {
        vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(
          createMockGatewayService({ hasInstalledDefinition: async () => false }),
        );
        vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(
          createMockGatewayService({ hasInstalledDefinition: async () => true }),
        );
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
        const admissions: { current: boolean; built: boolean }[] = [];
        const restoreChannel = vi.fn(async () => {});
        const outcome = await prepareUpdate({
          runId: run.runId,
          runningRoot,
          runningVersion,
          channel: "stable",
          requestedChannel: gitChannel,
          restart,
          admitTarget: async (current) => {
            const steps = (await getUpdateRunAsync(run.runId))?.steps ?? [];
            admissions.push({ current, built: steps.some(({ step }) => step === "prepare:pack") });
          },
          restoreChannel,
          node: runner,
          ...(adopt ? { tag: `file:${frontend}` } : {}),
        });
        const preparedRun = await getUpdateRunAsync(run.runId);
        expect(restoreChannel).toHaveBeenCalledTimes(outcome.status === "failed" ? 1 : 0);
        for (const name of ["pack", "install"]) {
          expect(preparedRun?.steps.find(({ step }) => step === `prepare:${name}`)).toMatchObject({
            status: "completed",
            endedAtMs: expect.any(Number),
          });
        }
        if (!releaseAware) {
          expect(preparedRun?.origin.releaseAdmission).toBeUndefined();
          const advice = preparedRun?.origin.nextAction;
          expect(outcome).toMatchObject({
            status: "failed",
            reason: "release-updates-unsupported",
            message: advice,
          });
          if (schemaVersions) {
            expect(advice).toContain('npm i -g "openclaw@2026.11.21"');
          } else {
            expect(advice).toContain("may not start with your current data");
            expect(advice).toContain("back up your data");
            expect(advice).toContain("repair-and-recovery#downgrade");
            expect(advice).not.toContain("npm i -g");
          }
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
        if (build === "installed" && !gitChannel) {
          expect(admissions).toEqual([{ current: true, built: true }]);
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
        expect(outcome).toMatchObject({ status: "pending" });
        const sameVersion = !gitChannel && runningVersion === "2026.11.21";
        expect(admissions[0]).toEqual({ current: false, built: sameVersion });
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
        if (gitChannel) {
          expect(serviceConversion.stageReleaseService).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ preferPatchedNode: restart ?? true }),
          );
          expect(
            await fs.readFile(path.join(runningRoot, ".git", "openclaw-launcher"), "utf8"),
          ).toBe(`${path.join(prefix, "openclaw-launcher.mjs")}\n`);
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
        if (activate) {
          const gateway = spawn(
            node,
            [path.join(prefix, "openclaw-launcher.mjs"), "gateway", "run"],
            {
              env: { ...env, OPENCLAW_STATE_DIR: path.dirname(prefix) },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          try {
            await once(gateway.stdout, "data", { signal: AbortSignal.timeout(10_000) });
            expect(await readTrial(prefix)).toMatchObject({
              phase: "committed",
              version: runningVersion,
              outcome: { status: "succeeded", buildId: "2026.11.21-installed" },
            });
            for (const entry of ["openclaw.mjs", "dist/index.js"]) {
              const result = await exec(node, [path.join(frontend, entry), "--version"], { env });
              expect(result.stdout.trim()).toBe("package runtime");
            }
            expect(await fs.readFile(path.join(runningRoot, "dist", "entry.js"), "utf8")).toBe(
              "console.log('running');",
            );
          } finally {
            await stopChildProcess(gateway, 5_000);
          }
          return;
        }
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

it.each([
  {
    mode: "postgres",
    name: "keeps a pending PostgreSQL trial available to the launcher on an already-current request",
  },
  {
    mode: "ledger",
    name: "keeps the matching no-op trial when superseded ledger settlement fails",
  },
  { mode: "changed", name: "keeps a trial changed during superseded no-op ledger settlement" },
] as const)("$name", async ({ mode }) => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("HOME", root);
  const prefix = resolvePrefix();
  const previous = "releases/serving/openclaw";
  const target = "releases/candidate/openclaw";
  const serving = path.join(prefix, previous);
  const recoveryDir = path.join(prefix, "releases/candidate/.postgres-recovery");
  const version = "2026.11.21";
  await fs.mkdir(serving, { recursive: true });
  if (mode === "postgres") {
    await fs.mkdir(recoveryDir, { recursive: true });
  }
  await fs.writeFile(
    path.join(serving, "package.json"),
    JSON.stringify({ name: "openclaw", version }),
  );
  await switchLink(serving);
  const service = createMockGatewayService({ hasInstalledDefinition: async () => false });
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(service);
  vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(service);
  vi.spyOn(targets, "resolveTarget").mockResolvedValueOnce({
    kind: "package",
    version,
    spec: "openclaw@" + version,
  });
  await executable("npm", "console.log('10.0.0');");
  try {
    openOpenClawStateDatabase({ env: process.env });
    const prior = await createUpdateRunAsync({ trigger: "cli" });
    const pending = {
      v: 2,
      runId: prior.runId,
      target,
      previous,
      phase: "pending",
      version,
      createdAt: 0,
      attempts: 0,
    } as const;
    await writeTrial(pending);
    const activated = { ...pending, phase: "trial", attempts: 1 } as const;
    const finish = updateRunWrites.finishUpdateRunAsync;
    if (mode !== "postgres") {
      vi.spyOn(updateRunWrites, "finishUpdateRunAsync").mockImplementation(async (id, ...args) => {
        if (id === prior.runId && mode === "ledger") {
          throw new Error("Prior ledger write failed");
        }
        const result = await finish(id, ...args);
        if (id === prior.runId && mode === "changed") {
          await writeTrial(activated);
        }
        return result;
      });
    }
    const run = await createUpdateRunAsync({ trigger: "cli" });
    const discard = vi
      .spyOn(postgresRecovery, "discardUpdatePostgresRecovery")
      .mockImplementation(async () => {
        await writeTrial({ ...pending, phase: "trial", attempts: 1 });
      });
    const result = await prepareUpdate({
      runId: run.runId,
      runningRoot: serving,
      runningVersion: version,
      channel: "stable",
      tag: version,
      node,
    });
    expect(await readTrial()).toEqual(mode === "changed" ? activated : pending);
    expect(result).toMatchObject({
      status: "failed",
      reason: mode === "ledger" ? "update-failed" : "update-running",
    });
    expect((await getUpdateRunAsync(prior.runId))?.status).toBe(
      mode === "changed" ? "failed" : "running",
    );
    expect(discard).not.toHaveBeenCalled();
    if (mode === "postgres") {
      expect((await fs.stat(recoveryDir)).isDirectory()).toBe(true);
    }
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

describe("update preflight", () => {
  it("refuses an incompatible engine before preparation", async () => {
    const target = await repository(false, ">=999");
    expect(
      await preflight({
        runningRoot: target.checkout,
        target: await resolveTarget({ kind: "git", channel: "dev", checkout: target.checkout }),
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

  // Under Bun, resolveNpmCommand runs the bundled npm CLI, so npm can't be missing from PATH.
  it.skipIf(Boolean(process.versions.bun))("refuses a Bun package update without npm", async () => {
    await fs.rm(path.join(bin, "npm"), { force: true });
    expect(
      await preflight({
        runningRoot: root,
        target: { kind: "package", spec: "openclaw@2026.11.21", version: "2026.11.21" },
        prefix: root,
        node: path.join(bin, "bun"),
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

it.each([
  { name: "success", captureFails: false, cleanupFails: false, priorStatus: null },
  ...(
    [
      "cancelled in flight",
      "CLI interrupted in flight",
      "owner lost on return",
      "owner lost before publication",
    ] as const
  ).map((captureLoss) => ({
    name: "capture authority: " + captureLoss,
    captureFails: false,
    cleanupFails: false,
    priorStatus: null,
    captureLoss,
  })),
  {
    name: "durable locator before capture",
    captureFails: false,
    cleanupFails: false,
    priorStatus: null,
  },
  {
    name: "immediate retired ledger unavailable",
    captureFails: true,
    cleanupFails: false,
    priorStatus: null,
  },
  {
    name: "receipt initialization refused",
    captureFails: false,
    cleanupFails: false,
    priorStatus: null,
  },
  {
    name: "final cutover: receipt publish fails",
    captureFails: false,
    cleanupFails: false,
    priorStatus: null,
  },
  { name: "capture failure", captureFails: true, cleanupFails: false, priorStatus: null },
  ...(["expired", "in-flight"] as const).map((failedDeadline) => ({
    name: "failed capture deadline: " + failedDeadline,
    captureFails: true,
    cleanupFails: false,
    priorStatus: null,
    failedDeadline,
  })),
  ...(
    [
      "identified",
      "final cutover: detached local commit",
      "final cutover: unchanged detached HEAD",
      "final cutover: attached same commit",
      "final cutover: missing staged SHA",
      ...(process.platform === "linux" || process.platform === "android"
        ? (["no birth time"] as const)
        : []),
      "locked worktree",
      "dirty worktree",
      "untracked hidden by config",
      "missing git pointer",
      "unrecorded release sibling",
      "verified endpoint mismatch",
      "racing worktree lock",
      "unlocked removal failure",
      "missing receipt",
      "published manifest",
      "different run",
      "pending trial",
      "serving release",
    ] as const
  ).map((retryCapture) => ({
    name: retryCapture.startsWith("final cutover:")
      ? retryCapture
      : "abandoned unpublished capture: " + retryCapture,
    captureFails: true,
    cleanupFails: false,
    priorStatus: null,
    failedDeadline: "expired" as const,
    retryCapture,
  })),
  { name: "uncertain cleanup", captureFails: true, cleanupFails: true, priorStatus: null },
  {
    name: "committed capture cleanup",
    captureFails: false,
    cleanupFails: false,
    priorStatus: "succeeded" as const,
  },
  {
    name: "wrong installation retains completed capture",
    captureFails: false,
    cleanupFails: false,
    priorStatus: "succeeded" as const,
    wrongInstallation: true,
  },
  {
    name: "rolled-back capture cleanup",
    captureFails: false,
    cleanupFails: false,
    priorStatus: "rolled-back" as const,
  },
  ...(
    [
      "custody",
      "cancellation",
      "unexpected",
      "retained",
      "already cancelled",
      "owner lost on return",
      "cancelled on retention",
      "selected terminal retry",
    ] as const
  ).map((priorCleanup) => ({
    name: "completed-trial cleanup authority: " + priorCleanup,
    captureFails: false,
    cleanupFails: false,
    priorStatus: "rolled-back" as const,
    priorCleanup,
  })),
  ...(["succeeded", "rolled-back"] as const).flatMap((priorStatus) =>
    (["captured", "already cleaned"] as const).map((settledLocator) => ({
      name: `final cutover: ${priorStatus} pending locator, ${settledLocator}`,
      priorStatus,
      settledLocator,
      captureFails: false,
      cleanupFails: false,
    })),
  ),
  {
    name: "final cutover: changed selected trial leaves pending locator",
    priorStatus: "rolled-back" as const,
    settledLocator: "selection changed" as const,
    captureFails: false,
    cleanupFails: false,
  },
  ...(["family mismatch", "missing family"] as const).map((priorCleanup) => ({
    name: "final cutover: selected trial " + priorCleanup,
    priorStatus: "rolled-back" as const,
    priorCleanup,
    captureFails: false,
    cleanupFails: false,
  })),
  ...(["succeeded", "rolled-back"] as const).flatMap((status) =>
    (["unavailable-retained", "unavailable-custody", "unavailable-cancelled"] as const).map(
      (priorCleanup) => ({
        name: `review-14 terminal ${status} cleanup: ${priorCleanup}`,
        captureFails: false,
        cleanupFails: false,
        priorStatus: status,
        priorCleanup,
      }),
    ),
  ),
  ...(["expired", "in-flight", "between retirements"] as const).map((cleanupDeadline) => ({
    name: `completed-trial cleanup deadline: ${cleanupDeadline}`,
    captureFails: false,
    cleanupFails: false,
    priorStatus: "rolled-back" as const,
    cleanupDeadline,
  })),
])(
  "online PostgreSQL preparation keeps trial publication ordered: $name",
  async (scenario) => {
    const { captureFails, cleanupFails, priorStatus } = scenario;
    const priorCleanup = "priorCleanup" in scenario ? scenario.priorCleanup : undefined;
    const captureLoss = "captureLoss" in scenario ? scenario.captureLoss : undefined;
    const settledLocator = "settledLocator" in scenario ? scenario.settledLocator : undefined;
    const retainedTerminal =
      priorCleanup === "retained" ||
      priorCleanup === "unavailable-retained" ||
      priorCleanup === "family mismatch";
    const cliInterrupted = captureLoss === "CLI interrupted in flight";
    let captureObservedCancellation = false;
    let captureOwnershipFailure: unknown;
    const retryCapture = "retryCapture" in scenario ? scenario.retryCapture : undefined;
    const advanceDirectoryClock =
      retryCapture === "no birth time"
        ? createFileMutationClock({ birthtimeFromCtime: true })
        : undefined;
    const cancelled = new AbortController();
    const lost = new Error("Maintenance custody lost during cleanup");
    let revoked = false;
    const failedDeadline = "failedDeadline" in scenario ? scenario.failedDeadline : undefined;
    const wrongInstallation = "wrongInstallation" in scenario && scenario.wrongInstallation;
    const cleanupDeadline = "cleanupDeadline" in scenario ? scenario.cleanupDeadline : undefined;
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("HOME", root);
    const source = path.join(root, "state", "state", "openclaw.sqlite");
    const target = await repository(false, ">=1", {
      ok: true,
      surfaces: [],
      postgresRecoverySources: [source],
    });
    await ignoreFixtureBuildOutputs(target.checkout);
    const priorRelease = path.join(
      resolvePrefix(),
      "releases",
      "4b71ed89-e011-4556-92c7-d0e8fbb60571",
      "openclaw",
    );
    if (priorStatus === "succeeded") {
      await fs.mkdir(path.dirname(priorRelease), { recursive: true });
      await exec("git", [
        "-C",
        target.checkout,
        "worktree",
        "add",
        "--detach",
        priorRelease,
        target.sha,
      ]);
      const packageFile = path.join(priorRelease, "package.json");
      const pkg = JSON.parse(await fs.readFile(packageFile, "utf8")) as { version: string };
      pkg.version = "2026.11.6";
      await fs.writeFile(packageFile, JSON.stringify(pkg));
      await exec("git", ["-C", priorRelease, "add", "package.json"]);
      await exec("git", ["-C", priorRelease, "commit", "-m", "fixture: prior serving release"]);
      target.checkout = priorRelease;
      target.runningRoot = priorRelease;
    }
    const originalEntry = await fs.readFile(path.join(target.checkout, "openclaw.mjs"));
    const priorRunId = "e9b6a6d4-9d65-4a07-93f2-338726ce9c31";
    let preparedRoot: string | undefined;
    let initialized = false;
    const realInitialize = postgresRecovery.ensurePreparedPostgresRecoveryReceipt;
    const initialize = vi
      .spyOn(postgresRecovery, "ensurePreparedPostgresRecoveryReceipt")
      .mockImplementation(async (params) => {
        if (scenario.name === "final cutover: receipt publish fails") {
          preparedRoot = params.releaseRoot;
          vi.spyOn(durability, "publishFileExclusive").mockRejectedValueOnce(
            Object.assign(new Error("Receipt publication failed"), { code: "ENOSPC" }),
          );
          return realInitialize(params);
        }
        if (scenario.name === "receipt initialization refused") {
          preparedRoot = params.releaseRoot;
          throw new Error("Could not initialize fixture receipt");
        }
        initialized = true;
      });
    const capture = vi
      .spyOn(postgresRecovery, "prepareUpdatePostgresRecovery")
      .mockImplementation(async (params) => {
        if (priorStatus) {
          expect(await readTrial()).toMatchObject({
            runId: priorRunId,
            outcome: { status: priorStatus },
          });
          const priorImages = fs.stat(path.join(path.dirname(priorRelease), ".postgres-recovery"));
          if (priorCleanup) {
            expect((await priorImages).isDirectory()).toBe(true);
          } else {
            await expect(priorImages).rejects.toMatchObject({ code: "ENOENT" });
          }
        } else {
          expect(await readTrial()).toBeNull();
        }
        expect(await fs.readFile(path.join(target.checkout, "openclaw.mjs"))).toEqual(
          originalEntry,
        );
        expect(params.sourcePaths).toEqual([source]);
        expect(params.signal.aborted).toBe(false);
        preparedRoot = params.releaseRoot;
        if (scenario.name === "durable locator before capture") {
          expect(initialized).toBe(true);
          expect(initialize).toHaveBeenCalledWith({
            runId: params.runId,
            releaseRoot: params.releaseRoot,
          });
          expect(await cleanupDetail(params.runId)).toBe(
            `${await recoveryBinding(params.releaseRoot)}:pending`,
          );
        }
        const recovery = path.join(path.dirname(params.releaseRoot), ".postgres-recovery");
        await fs.mkdir(recovery);
        if (retryCapture !== "missing receipt") {
          await fs.writeFile(path.join(recovery, "receipts.sqlite"), params.runId);
        }
        if (scenario.name === "immediate retired ledger unavailable") {
          const binding = await recoveryBinding(params.releaseRoot);
          const write = updateRunWrites.recordUpdateRunStepAsync;
          vi.spyOn(updateRunWrites, "recordUpdateRunStepAsync").mockImplementation(
            (id, row, options) =>
              id === params.runId && row.step === cleanupStep && row.detail === binding
                ? Promise.resolve(undefined)
                : write(id, row, options),
          );
        }
        if (captureLoss === "cancelled in flight" || cliInterrupted) {
          cancelled.abort(lost);
          captureObservedCancellation = params.signal.aborted && params.signal.reason === lost;
        } else if (captureLoss === "owner lost on return") {
          revoked = true;
          try {
            params.assertCurrent?.();
          } catch (error) {
            captureOwnershipFailure = error;
          }
        }
        if (captureFails) {
          if (retryCapture) {
            vi.spyOn(deadlines, "scheduleAbsoluteDeadline").mockImplementationOnce(
              (_at, expire) => {
                expire();
                return () => {};
              },
            );
          } else if (failedDeadline) {
            now = failedDeadline === "expired" ? deadline : deadline - 200;
          }
          throw new Error("Fixture recovery capture failed");
        }
        return { prepared: 1, changed: 0 };
      });
    const timeoutMs = 60_000;
    let now = Date.now();
    const deadline = now + timeoutMs;
    let abortedBeforeSettlement = false;
    let nextRetirementStarted = false;
    let settlingLockOwner: string | undefined;
    const actualDiscard = postgresRecovery.discardUpdatePostgresRecovery;
    const discard = vi
      .spyOn(postgresRecovery, "discardUpdatePostgresRecovery")
      .mockImplementation(async (params) => {
        if (settledLocator === "already cleaned" && params.runId === priorRunId) {
          return actualDiscard(params);
        }
        if (priorCleanup) {
          switch (priorCleanup) {
            case "custody":
              throw lost;
            case "cancellation":
              throw new DOMException("Cleanup cancelled", "AbortError");
            case "unexpected":
              throw new Error("Retirement accounting failed");
            case "family mismatch":
              throw new postgresRecovery.PreparedPostgresRecoveryUnavailableError(
                new PostgresRecoveryDatabaseMismatchError(),
              );
            case "missing family":
              throw new postgresRecovery.PreparedPostgresRecoveryUnavailableError(
                new Error("Selected PostgreSQL image is missing"),
              );
            case "unavailable-retained":
              throw new postgresRecovery.PreparedPostgresRecoveryUnavailableError(
                new postgresRecovery.PreparedPostgresRecoveryRetainedError(
                  "Published anchor digest changed; images retained",
                ),
              );
            case "unavailable-custody":
              throw new postgresRecovery.PreparedPostgresRecoveryUnavailableError(lost);
            case "unavailable-cancelled":
              throw new postgresRecovery.PreparedPostgresRecoveryUnavailableError(
                new DOMException("Cleanup cancelled", "AbortError"),
              );
            case "owner lost on return":
              revoked = true;
              return;
            case "already cancelled":
              throw new Error("Cleanup started after cancellation");
            case "cancelled on retention":
              cancelled.abort(lost);
              break;
            case "selected terminal retry":
            case "retained":
              break;
          }
          throw new postgresRecovery.PreparedPostgresRecoveryRetainedError(
            "Images kept for inspection",
          );
        }
        if (cleanupDeadline || failedDeadline) {
          now = deadline;
          if (cleanupDeadline === "between retirements") {
            params.assertCurrent?.();
            nextRetirementStarted = true;
            return;
          }
          if (params.signal && !params.signal.aborted) {
            await once(params.signal, "abort", { signal: AbortSignal.timeout(2_000) });
            abortedBeforeSettlement = true;
          }
          settlingLockOwner = (await readUpdateLock())?.runId;
          return;
        }
        if (cleanupFails) {
          throw new Error("Fixture recovery cleanup is uncertain");
        }
        if (!params.preserveReceipt) {
          await fs.rm(path.join(path.dirname(params.releaseRoot), ".postgres-recovery"), {
            recursive: true,
          });
          if (settledLocator === "selection changed" && params.runId === priorRunId) {
            const selected = (await readTrial())!;
            await writeTrial({ ...selected, attempts: selected.attempts + 1 });
          }
        }
      });
    try {
      openOpenClawStateDatabase({ env: process.env });
      if (priorStatus) {
        await createUpdateRunAsync({ trigger: "cli", runId: priorRunId });
        await fs.mkdir(priorRelease, { recursive: true });
        await fs.mkdir(path.join(path.dirname(priorRelease), ".postgres-recovery"), {
          recursive: true,
        });
        if (
          settledLocator ||
          priorCleanup === "family mismatch" ||
          priorCleanup === "missing family"
        ) {
          await updateRunWrites.recordUpdateRunStepAsync(priorRunId, {
            step: cleanupStep,
            status: "completed",
            detail: `${await recoveryBinding(priorRelease)}:pending`,
          });
          if (settledLocator === "already cleaned") {
            await fs.rmdir(path.join(path.dirname(priorRelease), ".postgres-recovery"));
          }
        }
        await fs.mkdir(resolvePrefix(), { recursive: true });
        await switchLink(target.checkout);
        await writeTrial({
          v: 2,
          runId: priorRunId,
          phase: priorStatus === "succeeded" ? "committed" : "rolled-back",
          target: path.relative(resolvePrefix(), priorRelease),
          previous: path.relative(resolvePrefix(), target.checkout),
          version: "2026.11.6",
          createdAt: 1,
          attempts: 1,
          outcome: { status: priorStatus, at: 2 },
        });
      }
      const run = await createUpdateRunAsync({ trigger: "cli", before: { version: "2026.11.6" } });
      const runningRoot = wrongInstallation
        ? path.join(root, "unrelated-installation")
        : target.checkout;
      if (wrongInstallation) {
        await fs.mkdir(runningRoot, { recursive: true });
        await fs.writeFile(
          path.join(runningRoot, "package.json"),
          JSON.stringify({ name: "openclaw", version: "2026.11.6" }),
        );
        await fs.writeFile(path.join(runningRoot, "openclaw.mjs"), "console.log('other');");
      }
      if (captureLoss && !cliInterrupted) {
        const scope = createOpenClawDatabaseMaintenanceScope({
          signal: cancelled.signal,
          assertOwnerCurrent() {
            if (revoked) {
              throw lost;
            }
          },
        });
        const publish = releaseStore.publishStaging;
        vi.spyOn(releaseStore, "publishStaging").mockImplementationOnce(async (...args) => {
          const release = await publish(...args);
          vi.spyOn(maintenance, "getOpenClawDatabaseMaintenanceScope").mockReturnValueOnce(scope);
          return release;
        });
      }
      if (
        priorCleanup === "already cancelled" ||
        priorCleanup === "owner lost on return" ||
        priorCleanup === "cancelled on retention"
      ) {
        const scope = createOpenClawDatabaseMaintenanceScope({
          signal: cancelled.signal,
          assertOwnerCurrent() {
            if (revoked) {
              throw lost;
            }
          },
        });
        const assertOwner = updateCli.assertGlobalUpdateOwner;
        vi.spyOn(updateCli, "assertGlobalUpdateOwner").mockImplementationOnce(async (params) => {
          await assertOwner(params);
          if (priorCleanup === "already cancelled") {
            cancelled.abort(lost);
          }
          vi.spyOn(maintenance, "getOpenClawDatabaseMaintenanceScope").mockReturnValueOnce(scope);
        });
      }
      if (retryCapture === "final cutover: missing staged SHA") {
        const write = updateRunWrites.recordUpdateRunPhaseAsync;
        vi.spyOn(updateRunWrites, "recordUpdateRunPhaseAsync").mockImplementation(
          (id, phase, patch, options) =>
            write(
              id,
              phase,
              id === run.runId && phase === "staging" && patch?.target
                ? { ...patch, target: { ...patch.target, sha: undefined } }
                : patch,
              options,
            ),
        );
      }
      if (failedDeadline && !retryCapture) {
        vi.spyOn(Date, "now").mockImplementation(() => now);
      }
      if (cleanupDeadline) {
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const assertOwner = updateCli.assertGlobalUpdateOwner;
        vi.spyOn(updateCli, "assertGlobalUpdateOwner").mockImplementationOnce(async (params) => {
          await assertOwner(params);
          now = cleanupDeadline === "expired" ? deadline : deadline - 1;
        });
      }
      if (priorCleanup === "selected terminal retry") {
        vi.spyOn(targets, "resolveTarget").mockRejectedValueOnce(
          new Error("Stop before trial replacement"),
        );
      }
      const outcome = await prepareUpdate({
        runId: run.runId,
        runningRoot,
        runningVersion: "2026.11.6",
        channel: "dev",
        ...(cleanupDeadline || failedDeadline ? { timeoutMs } : {}),
        ...(cliInterrupted ? { signal: cancelled.signal } : {}),
        onProgress(record) {
          if (captureLoss === "owner lost before publication" && record.phase === "activating") {
            revoked = true;
          }
        },
        node,
      });
      if (priorCleanup === "selected terminal retry") {
        expect(outcome).toMatchObject({ reason: "no-target" });
        const binding = await recoveryBinding(priorRelease);
        expect(await cleanupDetail(priorRunId)).toBe(binding + ":terminal");
        expect((await readTrial())?.runId).toBe(priorRunId);
        const proof = path.join(
          path.dirname(priorRelease),
          ".postgres-recovery",
          "receipts.sqlite",
        );
        await fs.writeFile(proof, priorRunId);
        discard.mockClear().mockImplementation(async (request) => {
          expect(request).toMatchObject({
            releaseRoot: priorRelease,
            runId: priorRunId,
            requireRestoreManifest: true,
          });
          if (!request.preserveReceipt) {
            expect(await cleanupDetail(priorRunId)).toBe(binding + ":terminal-retired");
            await fs.unlink(proof);
          }
        });
        const attempt = async () => {
          const retry = await createUpdateRunAsync({ trigger: "cli" });
          return prepareUpdate({
            runId: retry.runId,
            runningRoot,
            runningVersion: "2026.11.6",
            channel: "dev",
            node,
          });
        };
        const write = updateRunWrites.recordUpdateRunStepAsync;
        const refuse = vi
          .spyOn(updateRunWrites, "recordUpdateRunStepAsync")
          .mockImplementation((id, row, opts) =>
            id === priorRunId && row.detail === binding + ":terminal-retired"
              ? Promise.resolve(undefined)
              : write(id, row, opts),
          );
        expect(await attempt()).toMatchObject({ reason: "update-failed" });
        expect(discard.mock.calls.map(([q]) => q.preserveReceipt)).toEqual([true]);
        expect(await fs.readFile(proof, "utf8")).toBe(priorRunId);
        expect(await cleanupDetail(priorRunId)).toBe(binding + ":terminal");
        refuse.mockRestore();
        vi.mocked(targets.resolveTarget).mockRejectedValueOnce(
          new Error("Stop after selected cleanup"),
        );
        expect(await attempt()).toMatchObject({ reason: "no-target" });
        expect(discard.mock.calls.map(([q]) => Boolean(q.preserveReceipt))).toEqual([
          true,
          true,
          false,
        ]);
        expect(await cleanupDetail(priorRunId)).toBe("terminal-cleaned");
        expect((await readTrial())?.runId).toBe(priorRunId);
        return;
      }
      if (
        scenario.name === "receipt initialization refused" ||
        scenario.name === "final cutover: receipt publish fails"
      ) {
        expect(initialize).toHaveBeenCalledOnce();
        expect(capture).not.toHaveBeenCalled();
        expect(await cleanupDetail(run.runId)).toBeUndefined();
        expect(outcome).toMatchObject({ status: "failed" });
        expect(await readTrial()).toBeNull();
        await expect(fs.lstat(path.dirname(preparedRoot!))).rejects.toMatchObject({
          code: "ENOENT",
        });
        return;
      }
      if (captureLoss) {
        expect(capture).toHaveBeenCalledOnce();
        if (captureLoss === "cancelled in flight" || cliInterrupted) {
          expect(captureObservedCancellation).toBe(true);
        } else if (captureLoss === "owner lost on return") {
          expect(captureOwnershipFailure).toBe(lost);
        }
        expect(outcome).toMatchObject({
          status: "failed",
          reason: cliInterrupted ? "interrupted" : "update-failed",
        });
        if (cliInterrupted) {
          expect(await getUpdateRunAsync(run.runId)).toMatchObject({
            status: "failed",
            reason: "interrupted",
          });
          expect(discard.mock.calls.map(([request]) => Boolean(request.preserveReceipt))).toEqual([
            true,
            false,
          ]);
        }
        expect(await readTrial()).toBeNull();
        expect(await readUpdateLock()).toBeNull();
        if (captureLoss !== "owner lost before publication") {
          expect((await getUpdateRunAsync(run.runId))?.steps).not.toContainEqual(
            expect.objectContaining({ step: "recovery:prepare", status: "completed" }),
          );
        }
        return;
      }
      if (priorCleanup && !retainedTerminal) {
        if (priorCleanup === "missing family") {
          expect(await cleanupDetail(priorRunId)).toBe(
            `${await recoveryBinding(priorRelease)}:pending`,
          );
        }
        expect(capture).not.toHaveBeenCalled();
        expect(discard).toHaveBeenCalledTimes(priorCleanup === "already cancelled" ? 0 : 1);
        expect(outcome).toMatchObject({ status: "failed", reason: "update-failed" });
        expect(await readTrial()).toMatchObject({
          runId: priorRunId,
          phase: priorStatus === "succeeded" ? "committed" : "rolled-back",
        });
        expect(await readUpdateLock()).toBeNull();
        return;
      }
      if (cleanupDeadline) {
        expect(outcome).toMatchObject({ status: "failed", reason: "timeout" });
        expect(await getUpdateRunAsync(run.runId)).toMatchObject({
          phase: "finished",
          reason: "timeout",
        });
        expect(await readTrial()).toMatchObject({ runId: priorRunId, phase: "rolled-back" });
        expect(capture).not.toHaveBeenCalled();
        expect(discard).toHaveBeenCalledTimes(cleanupDeadline === "expired" ? 0 : 1);
        expect(nextRetirementStarted).toBe(false);
        if (cleanupDeadline === "in-flight") {
          expect(abortedBeforeSettlement).toBe(true);
          expect(settlingLockOwner).toBe(run.runId);
        }
        expect(await readUpdateLock()).toBeNull();
        return;
      }
      if (failedDeadline) {
        expect(outcome).toMatchObject({ status: "failed" });
        expect(capture).toHaveBeenCalledOnce();
        expect(discard).toHaveBeenCalledTimes(failedDeadline === "expired" ? 0 : 1);
        if (failedDeadline === "in-flight") {
          expect(abortedBeforeSettlement).toBe(true);
          expect(settlingLockOwner).toBe(run.runId);
        }
        expect(
          (
            await fs.stat(path.join(path.dirname(preparedRoot!), ".postgres-recovery"))
          ).isDirectory(),
        ).toBe(true);
        expect(await readUpdateLock()).toBeNull();
        if (retryCapture) {
          const oldRoot = preparedRoot!;
          const container = path.dirname(oldRoot);
          if (advanceDirectoryClock) {
            advanceDirectoryClock(await fs.lstat(container, { bigint: true }));
            advanceDirectoryClock(await fs.lstat(oldRoot, { bigint: true }));
          }
          const recovery = path.join(container, ".postgres-recovery");
          const receipt = path.join(recovery, "receipts.sqlite");
          if (retryCapture !== "missing receipt") {
            await fs.writeFile(receipt, retryCapture === "different run" ? priorRunId : run.runId);
          }
          if (retryCapture === "published manifest") {
            await fs.writeFile(path.join(container, ".restore"), "preserve");
          }
          if (retryCapture === "pending trial") {
            await switchLink(target.checkout);
            await releaseStore.createTrialPending({
              runId: run.runId,
              target: path.relative(resolvePrefix(), oldRoot),
              previous: path.relative(resolvePrefix(), target.checkout),
              version: "2026.11.6",
            });
          }
          if (retryCapture === "serving release") {
            await switchLink(oldRoot);
          }
          const retry = await createUpdateRunAsync({
            trigger: "cli",
            before: { version: "2026.11.6" },
          });
          const racingLock = retryCapture === "racing worktree lock";
          const locked = retryCapture === "locked worktree" || racingLock;
          const removalFails = retryCapture === "unlocked removal failure";
          const untracked = retryCapture === "untracked hidden by config";
          const missingGit = retryCapture === "missing git pointer";
          const sibling = retryCapture === "unrecorded release sibling";
          const dirty = retryCapture === "dirty worktree" || untracked;
          const movedHead = retryCapture === "final cutover: detached local commit";
          const attached = retryCapture === "final cutover: attached same commit";
          const unchangedHead = retryCapture === "final cutover: unchanged detached HEAD";
          const missingSha = retryCapture === "final cutover: missing staged SHA";
          const gitHeadControl = movedHead || attached || unchangedHead || missingSha;
          let operatorSha: string | undefined;
          if (gitHeadControl) {
            expect((await getUpdateRunAsync(run.runId))?.target.sha).toBe(
              missingSha ? undefined : target.sha,
            );
            if (movedHead) {
              await exec("git", [
                "-C",
                oldRoot,
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.test",
                "commit",
                "--allow-empty",
                "-m",
                "fixture: detached work",
              ]);
            } else if (attached) {
              await exec("git", ["-C", oldRoot, "switch", "-c", "fixture-retained-branch"]);
            }
            operatorSha = (await exec("git", ["-C", oldRoot, "rev-parse", "HEAD"])).stdout.trim();
            expect(operatorSha === target.sha).toBe(!movedHead);
            expect((await exec("git", ["-C", oldRoot, "status", "--porcelain"])).stdout).toBe("");
          }
          const unknown = path.join(oldRoot, "operator-notes.txt");
          const extra = path.join(container, "keep-for-inspection.txt");
          if (untracked) {
            await exec("git", ["-C", oldRoot, "config", "status.showUntrackedFiles", "no"]);
            await fs.writeFile(unknown, "untracked operator work");
          }
          if (missingGit) {
            await exec("git", ["-C", target.checkout, "worktree", "lock", oldRoot]);
            await fs.rename(path.join(oldRoot, ".git"), path.join(root, "retained-git-pointer"));
            await fs.writeFile(unknown, "locked operator work");
          }
          if (sibling) {
            await fs.writeFile(extra, "inspection evidence");
          }
          const endpointChanged = retryCapture === "verified endpoint mismatch";
          const edited = path.join(oldRoot, "package.json");
          const cleanBytes = await fs.readFile(edited);
          if (dirty && !untracked) {
            await fs.appendFile(edited, "\n ");
          }

          const git = (...args: string[]) =>
            exec("git", ["-C", target.checkout, "worktree", ...args]);
          if (racingLock || removalFails) {
            const command = processExec.runCommandWithTimeout;
            vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (...args) => {
              const [argv] = args;
              if (argv.includes("remove") && argv.includes(oldRoot)) {
                if (racingLock) {
                  await git("lock", oldRoot);
                } else {
                  throw new Error("Unrelated Git failure");
                }
              }
              return command(...args);
            });
          } else if (locked) {
            await git("lock", oldRoot);
          }
          let retired = false;
          let refusedIdentity = false;
          discard.mockImplementation(async (params) => {
            if (params.releaseRoot !== oldRoot) {
              return;
            }
            expect(params.runId).toBe(run.runId);
            expect((await readUpdateLock())?.runId).toBe(retry.runId);
            params.assertCurrent?.();
            expect(params.signal?.aborted).toBe(false);
            if (endpointChanged) {
              throw new postgresRecovery.PreparedPostgresRecoveryRetainedError(
                "Fixture verified endpoint mismatch",
              );
            }
            if ((await fs.readFile(receipt, "utf8")) !== params.runId) {
              refusedIdentity = true;
              throw new Error("Recovery receipt belongs to a different run");
            }
            if (!params.preserveReceipt) {
              await fs.unlink(receipt);
              await fs.rmdir(recovery);
            }
            retired = true;
          });
          vi.spyOn(targets, "resolveTarget").mockRejectedValueOnce(
            new Error("Stop after cleanup admission"),
          );
          const second = await prepareUpdate({
            runId: retry.runId,
            runningRoot: retryCapture === "serving release" ? oldRoot : runningRoot,
            runningVersion: "2026.11.6",
            channel: "dev",
            node,
            timeoutMs,
          });
          expect(second).toMatchObject({
            status: "failed",
            reason:
              retryCapture === "different run" || removalFails ? "update-failed" : "no-target",
          });
          expect(retired).toBe(
            retryCapture === "identified" ||
              retryCapture === "no birth time" ||
              locked ||
              removalFails ||
              sibling ||
              gitHeadControl ||
              dirty,
          );
          expect(refusedIdentity).toBe(retryCapture === "different run");
          expect(discard.mock.calls.filter(([p]) => p.releaseRoot === oldRoot)).toHaveLength(
            retryCapture === "identified" ||
              retryCapture === "no birth time" ||
              locked ||
              removalFails ||
              sibling ||
              gitHeadControl ||
              dirty
              ? 2
              : retryCapture === "different run" || endpointChanged
                ? 1
                : 0,
          );
          if (retryCapture === "different run") {
            expect(capture).toHaveBeenCalledTimes(1);
          }
          expect(
            await fs.stat(recovery).then(
              () => true,
              () => false,
            ),
          ).toBe(!retired);
          if (retryCapture === "published manifest") {
            expect(await fs.readFile(path.join(container, ".restore"), "utf8")).toBe("preserve");
          }
          if (endpointChanged) {
            expect(await fs.readFile(receipt, "utf8")).toBe(run.runId);
            expect((await git("list", "--porcelain")).stdout).toContain(oldRoot);
          }
          if (dirty) {
            if (untracked) {
              expect(await fs.readFile(unknown, "utf8")).toBe("untracked operator work");
              await fs.unlink(unknown);
            } else {
              expect(await fs.readFile(edited)).toEqual(
                Buffer.concat([cleanBytes, Buffer.from("\n ")]),
              );
            }
            expect((await git("list", "--porcelain")).stdout).toContain(oldRoot);
            await fs.writeFile(edited, cleanBytes);
            vi.mocked(targets.resolveTarget).mockRejectedValueOnce(new Error("Stop after restore"));
            const again = await createUpdateRunAsync({ trigger: "cli" });
            expect(
              await prepareUpdate({
                runId: again.runId,
                runningRoot,
                runningVersion: "2026.11.6",
                channel: "dev",
                node,
              }),
            ).toMatchObject({ reason: "no-target" });
          }
          if (locked) {
            const registrations = (await git("list", "--porcelain")).stdout;
            expect(registrations).toContain(oldRoot);
            expect(registrations).toContain("locked");
            await git("unlock", oldRoot);
            if (racingLock) {
              vi.mocked(processExec.runCommandWithTimeout).mockRestore();
            }
            vi.mocked(targets.resolveTarget).mockRejectedValueOnce(new Error("Stop after unlock"));
            const third = await createUpdateRunAsync({ trigger: "cli" });
            expect(
              await prepareUpdate({
                runId: third.runId,
                runningRoot,
                runningVersion: "2026.11.6",
                channel: "dev",
                node,
              }),
            ).toMatchObject({ status: "failed", reason: "no-target" });
            expect(discard.mock.calls.filter(([p]) => p.releaseRoot === oldRoot)).toHaveLength(2);
          }
          if (missingGit) {
            expect(await fs.readFile(unknown, "utf8")).toBe("locked operator work");
            expect((await git("list", "--porcelain")).stdout).toContain(oldRoot);
          }
          if (sibling) {
            expect(await fs.readFile(extra, "utf8")).toBe("inspection evidence");
            await expect(fs.lstat(oldRoot)).rejects.toMatchObject({ code: "ENOENT" });
            expect((await git("list", "--porcelain")).stdout).not.toContain(oldRoot);
          } else if (movedHead || attached || missingSha) {
            expect((await git("list", "--porcelain")).stdout).toContain(oldRoot);
            expect((await exec("git", ["-C", oldRoot, "rev-parse", "HEAD"])).stdout.trim()).toBe(
              operatorSha,
            );
          } else if (retired && !removalFails) {
            await expect(fs.lstat(container)).rejects.toMatchObject({ code: "ENOENT" });
            expect((await git("list", "--porcelain")).stdout).not.toContain(oldRoot);
          } else {
            expect((await fs.stat(oldRoot)).isDirectory()).toBe(true);
          }
          expect(await readUpdateLock()).toBeNull();
        }
        return;
      }
      if (wrongInstallation) {
        expect(outcome, JSON.stringify(outcome)).toMatchObject({
          status: "failed",
          reason: "update-failed",
        });
        expect((await getUpdateRunAsync(run.runId))?.steps).toContainEqual(
          expect.objectContaining({
            detail: expect.stringContaining("not the invoking installation"),
          }),
        );
        expect(capture).not.toHaveBeenCalled();
        expect(discard).not.toHaveBeenCalled();
        expect(
          (
            await fs.stat(path.join(path.dirname(priorRelease), ".postgres-recovery"))
          ).isDirectory(),
        ).toBe(true);
        return;
      }
      expect(outcome, JSON.stringify(outcome)).toMatchObject({
        status: captureFails ? "failed" : "pending",
      });
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({ runId: run.runId, sourcePaths: [source] }),
      );
      if (captureFails) {
        expect(outcome).toMatchObject({ status: "failed", reason: "update-failed" });
        expect(await readTrial()).toBeNull();
        expect(discard).toHaveBeenCalledWith(
          expect.objectContaining({ runId: run.runId, releaseRoot: preparedRoot }),
        );
        expect(await fs.readFile(path.join(target.checkout, "openclaw.mjs"))).toEqual(
          originalEntry,
        );
        expect(
          await fs.stat(preparedRoot!).then(
            () => true,
            () => false,
          ),
        ).toBe(cleanupFails || scenario.name === "immediate retired ledger unavailable");
        if (scenario.name === "immediate retired ledger unavailable") {
          const release = preparedRoot!;
          expect(await cleanupDetail(run.runId)).toBe(`${await recoveryBinding(release)}:pending`);
          const receipt = path.join(path.dirname(release), ".postgres-recovery", "receipts.sqlite");
          expect(await fs.readFile(receipt, "utf8")).toBe(run.runId);
          expect(discard).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ preserveReceipt: true }),
          );
          vi.mocked(updateRunWrites.recordUpdateRunStepAsync).mockRestore();
          vi.spyOn(targets, "resolveTarget").mockRejectedValueOnce(new Error("Stop after cleanup"));
          const retry = await createUpdateRunAsync({ trigger: "cli" });
          expect(
            await prepareUpdate({
              runId: retry.runId,
              runningRoot,
              runningVersion: "2026.11.6",
              channel: "dev",
              node,
            }),
          ).toMatchObject({ status: "failed", reason: "no-target" });
          await expect(fs.lstat(path.dirname(release))).rejects.toMatchObject({ code: "ENOENT" });
        }
      } else {
        expect(outcome).toMatchObject({ status: "pending" });
        const trial = await readTrial();
        expect(trial).toMatchObject({ runId: run.runId, phase: "pending" });
        expect(path.resolve(resolvePrefix(), trial!.target)).toBe(preparedRoot);
        if (priorStatus) {
          expect(discard).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ runId: priorRunId, releaseRoot: priorRelease }),
          );
        } else {
          expect(discard).not.toHaveBeenCalled();
        }
        if (settledLocator) {
          if (settledLocator === "selection changed") {
            expect(await cleanupDetail(priorRunId)).toBe(
              `${await recoveryBinding(priorRelease)}:pending`,
            );
          } else {
            expect(await cleanupDetail(priorRunId)).toBe("terminal-cleaned");
            const historicalCollector = vi.spyOn(releaseStore, "collectReleases");
            const container = path.dirname(priorRelease);
            await switchLink(preparedRoot!);
            await fs.utimes(container, new Date(0), new Date(0));
            await writeTrial({ ...trial!, previous: trial!.target });
            vi.spyOn(targets, "resolveTarget").mockRejectedValueOnce(
              new Error("Stop after collection"),
            );
            const next = await createUpdateRunAsync({ trigger: "cli" });
            expect(
              await prepareUpdate({
                runId: next.runId,
                runningRoot: preparedRoot!,
                runningVersion: "2026.11.21",
                channel: "dev",
                node,
              }),
            ).toMatchObject({ reason: "no-target" });
            expect(historicalCollector).toHaveBeenCalledOnce();
            const cleanupCall = historicalCollector.mock.calls[0];
            expect(cleanupCall?.[1]?.keep).not.toContain(priorRelease);
            const collection = await historicalCollector.mock.results[0]?.value;
            expect(collection?.warnings).toEqual([]);
            await expect(fs.lstat(container)).rejects.toMatchObject({ code: "ENOENT" });
          }
        }
        if (retainedTerminal) {
          const binding = await recoveryBinding(priorRelease);
          expect(await cleanupDetail(priorRunId)).toBe(binding + ":terminal");
          const replacement = (await readTrial())!;
          await switchLink(preparedRoot!);
          await writeTrial({ ...replacement, previous: replacement.target });
          discard.mockClear().mockImplementation(async (request) => {
            expect(request).toMatchObject({
              runId: priorRunId,
              releaseRoot: priorRelease,
              requireRestoreManifest: true,
            });
            if (!request.preserveReceipt) {
              await fs.rm(path.join(path.dirname(priorRelease), ".postgres-recovery"), {
                recursive: true,
              });
            }
          });
          const next = await createUpdateRunAsync({ trigger: "cli" });
          vi.spyOn(targets, "resolveTarget").mockRejectedValueOnce(
            new Error("Stop after terminal retry"),
          );
          expect(
            await prepareUpdate({
              runId: next.runId,
              runningRoot: preparedRoot!,
              runningVersion: "2026.11.21",
              channel: "dev",
              node,
            }),
          ).toMatchObject({ reason: "no-target" });
          expect(discard.mock.calls.map(([request]) => Boolean(request.preserveReceipt))).toEqual([
            true,
            false,
          ]);
          expect(await cleanupDetail(priorRunId)).toBe("terminal-cleaned");
          expect((await fs.stat(priorRelease)).isDirectory()).toBe(true);
          expect((await readTrial())?.runId).toBe(replacement.runId);
        }
        expect((await getUpdateRunAsync(run.runId))?.steps).toContainEqual(
          expect.objectContaining({ step: "recovery:prepare", status: "completed" }),
        );
      }
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
  90_000,
);

it.each(["retry", "supersession", "retry after failed removal"] as const)(
  "cleanup closure C1: %s of candidate-only preparation",
  async (mode) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("HOME", root);
    const target = await repository(false, ">=1", true);
    await ignoreFixtureBuildOutputs(target.checkout);
    const configPath = path.join(root, "outgoing.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({ agents: { defaults: { heartbeat: { every: "4h" } } } }),
    );
    const env = { ...process.env, OPENCLAW_CONFIG_PATH: configPath };
    try {
      openOpenClawStateDatabase({ env: process.env });
      const driver = {
        ...deadDriverFixture().dead,
        namespace: leaseOwner.captureNamespacedStateLeaseProcessOwner().namespace,
      };
      const old = await createUpdateRunAsync({ trigger: "cli", origin: { driver } });
      const container = path.join(resolvePrefix(), "releases", randomUUID());
      const releaseRoot = path.join(container, "openclaw");
      await fs.mkdir(releaseRoot, { recursive: true });
      const binding = (await recoveryBinding(releaseRoot)) + ":package";
      await updateRunWrites.recordUpdateRunStepAsync(old.runId, {
        step: cleanupStep,
        status: "completed",
        detail: binding + ":pending",
      });
      expect(
        await postgresRecovery.prepareUpdatePostgresRecovery({
          runId: old.runId,
          releaseRoot,
          env,
          signal: new AbortController().signal,
          sourcePaths: [path.join(root, "state", "state", "openclaw.sqlite")],
        }),
      ).toEqual({ prepared: 0, changed: 0 });
      expect(await fs.readdir(path.join(container, ".postgres-recovery"))).toEqual([
        "receipts.sqlite",
      ]);
      if (mode === "supersession") {
        await switchLink(target.checkout);
        await releaseStore.createTrialPending({
          runId: old.runId,
          target: path.relative(resolvePrefix(), releaseRoot),
          previous: path.relative(resolvePrefix(), target.checkout),
          version: "2026.11.6",
        });
      } else {
        await updateRunWrites.finishUpdateRunAsync(old.runId, {
          status: "failed",
          reason: "interrupted",
        });
        vi.spyOn(targets, "resolveTarget").mockRejectedValueOnce(
          new Error("Stop after collection"),
        );
      }
      if (mode === "retry after failed removal") {
        const recovery = path.join(container, ".postgres-recovery");
        const receipt = path.join(recovery, "receipts.sqlite");
        const before = await fs.readFile(receipt);
        const remove = fsSync.rmdirSync;
        const refusal = vi.spyOn(fsSync, "rmdirSync").mockImplementation((file, ...rest) => {
          if (file === recovery) {
            throw Object.assign(new Error("Fixture removal refused"), { code: "EACCES" });
          }
          return remove(file, ...rest);
        });
        const interrupted = await createUpdateRunAsync({ trigger: "cli" });
        expect(
          await prepareUpdate({
            runId: interrupted.runId,
            runningRoot: target.checkout,
            runningVersion: "2026.11.6",
            channel: "dev",
            node,
            env,
          }),
        ).toMatchObject({ status: "failed", reason: "update-failed" });
        refusal.mockRestore();
        expect(await fs.readFile(receipt)).toEqual(before);
        expect(await cleanupDetail(old.runId)).toBe(binding);
      }
      const next = await createUpdateRunAsync({ trigger: "cli" });
      const discard = vi.spyOn(postgresRecovery, "discardUpdatePostgresRecovery");
      const outcome = await prepareUpdate({
        runId: next.runId,
        runningRoot: target.checkout,
        runningVersion: "2026.11.6",
        channel: "dev",
        node,
        env,
      });
      expect(outcome).toMatchObject(
        mode === "supersession" ? { status: "pending" } : { status: "failed", reason: "no-target" },
      );
      expect(
        discard.mock.calls
          .filter(([q]) => q.runId === old.runId)
          .map(([q]) => Boolean(q.preserveReceipt)),
      ).toEqual(mode === "retry after failed removal" ? [false] : [true, false]);
      if (mode === "supersession") {
        expect(await readTrial()).toMatchObject({ runId: next.runId, phase: "pending" });
      }
      expect(await cleanupDetail(old.runId)).toBe(binding);
      await expect(fs.lstat(container)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
  90_000,
);

it("cleanup closure C2: collects only proven historical successes and preserves selected and leased releases", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("HOME", root);
  const target = await repository(false, ">=1", true);
  const prefix = resolvePrefix();
  const releases = path.join(prefix, "releases");
  const paths = new Map<string, string>();
  try {
    openOpenClawStateDatabase({ env: process.env });
    for (const kind of [
      "eligible",
      "unsearchable historical target",
      "no manifest",
      "wrong run",
      "invalid manifest",
      "recovery present",
      "replaced root",
      "replaced container",
      "leased",
      "serving",
      "trial target",
    ]) {
      const id = randomUUID();
      const container = path.join(releases, id);
      const releaseRoot = path.join(container, "openclaw");
      await fs.mkdir(container, { recursive: true });
      if (kind === "serving") {
        await fs.rename(target.checkout, releaseRoot);
      } else {
        await fs.mkdir(releaseRoot);
      }
      const old = await createUpdateRunAsync({ trigger: "cli" });
      await updateRunWrites.recordUpdateRunStepAsync(old.runId, {
        step: cleanupStep,
        status: "completed",
        detail: (await recoveryBinding(releaseRoot)) + ":pending",
      });
      await updateRunWrites.finishUpdateRunAsync(old.runId, {
        status: "succeeded",
        after: { version: "2026.11.6" },
      });
      if (kind !== "no manifest") {
        await fs.writeFile(
          path.join(container, ".restore"),
          kind === "invalid manifest"
            ? "{"
            : JSON.stringify({
                v: 1,
                runId: kind === "wrong run" ? randomUUID() : old.runId,
                files: [],
              }),
        );
      }
      if (kind === "recovery present") {
        await fs.mkdir(path.join(container, ".postgres-recovery"));
      } else if (kind === "replaced root") {
        await fs.rename(releaseRoot, path.join(root, "original-root"));
        await fs.mkdir(releaseRoot);
      } else if (kind === "replaced container") {
        const moved = path.join(root, "original-container");
        await fs.rename(container, moved);
        await fs.mkdir(container);
        await fs.rename(path.join(moved, "openclaw"), releaseRoot);
        await fs.rename(path.join(moved, ".restore"), path.join(container, ".restore"));
      } else if (kind === "leased") {
        const leases = packageReleaseLeaseDir(releases, id);
        await fs.mkdir(leases, { recursive: true });
        await fs.writeFile(path.join(leases, `${process.pid}-unknown-ab`), "");
      }
      await fs.utimes(container, new Date(0), new Date(0));
      paths.set(kind, releaseRoot);
    }
    const serving = paths.get("serving")!;
    await switchLink(serving);
    const trial = await createUpdateRunAsync({ trigger: "cli" });
    await releaseStore.createTrialPending({
      runId: trial.runId,
      target: path.relative(prefix, paths.get("trial target")!),
      previous: path.relative(prefix, serving),
      version: "2026.11.21",
    });
    let denied = false;
    createFileMutationClock({
      beforeLstat(file) {
        if (!denied && file === paths.get("unsearchable historical target")) {
          denied = true;
          throw Object.assign(new Error("Historical target is not searchable"), { code: "EACCES" });
        }
      },
    });
    const collector = vi.spyOn(releaseStore, "collectReleases");
    vi.spyOn(targets, "resolveTarget").mockRejectedValueOnce(new Error("Stop after collection"));
    const next = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId: next.runId,
        runningRoot: serving,
        runningVersion: "2026.11.21",
        channel: "dev",
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "no-target" });
    expect(denied).toBe(true);
    expect(collector).toHaveBeenCalledOnce();
    const collection = await collector.mock.results[0]?.value;
    expect(collection?.warnings).toEqual([]);
    expect(collection?.removed).toEqual([path.dirname(paths.get("eligible")!)]);
    for (const [kind, file] of paths) {
      if (kind === "eligible") {
        await expect(fs.lstat(path.dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect((await fs.lstat(file)).isDirectory(), kind).toBe(true);
      }
    }
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
}, 90_000);

it.each(["image evidence", "wrong owner", "unreadable", "verified empty"] as const)(
  "cleanup regression R2: missing required manifest with %s at terminal trial replacement",
  async (evidence) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("HOME", root);
    const target = await repository(false, ">=1", true);
    await ignoreFixtureBuildOutputs(target.checkout);
    const configPath = path.join(root, "outgoing.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({ agents: { defaults: { heartbeat: { every: "4h" } } } }),
    );
    const env = { ...process.env, OPENCLAW_CONFIG_PATH: configPath };
    const prefix = resolvePrefix();
    try {
      openOpenClawStateDatabase({ env: process.env });
      const old = await createUpdateRunAsync({ trigger: "cli" });
      const container = path.join(prefix, "releases", randomUUID());
      const releaseRoot = path.join(container, "openclaw");
      await fs.mkdir(releaseRoot, { recursive: true });
      const receipt = path.join(container, ".postgres-recovery", "receipts.sqlite");
      const source = path.join(root, "state", "state", "openclaw.sqlite");
      expect(
        await postgresRecovery.prepareUpdatePostgresRecovery({
          releaseRoot,
          runId: evidence === "wrong owner" ? randomUUID() : old.runId,
          sourcePaths: [source],
          env,
          signal: new AbortController().signal,
        }),
      ).toEqual({ prepared: 0, changed: 0 });
      if (evidence === "image evidence") {
        using db = new DatabaseSync(receipt);
        db.prepare("INSERT INTO published_postgres_recovery VALUES(?,?,?,?,?,?)").run(
          old.runId,
          source,
          "a".repeat(64),
          "b".repeat(64),
          source + ".pre",
          "c".repeat(64),
        );
      }
      const before = await fs.readFile(receipt);
      await switchLink(target.checkout);
      await writeTrial({
        v: 2,
        runId: old.runId,
        phase: "rolled-back",
        target: path.relative(prefix, releaseRoot),
        previous: path.relative(prefix, target.checkout),
        version: "2026.11.6",
        createdAt: 1,
        attempts: 1,
        outcome: { status: "rolled-back", at: 2 },
      });
      const next = await createUpdateRunAsync({ trigger: "cli" });
      const publish = vi.spyOn(releaseStore, "createTrialPending");
      if (evidence === "unreadable") {
        createFileMutationClock({
          beforeLstatSync(file) {
            if (file === receipt) {
              throw Object.assign(new Error("Cannot inspect historical receipt"), {
                code: "EACCES",
              });
            }
          },
        });
      }
      const outcome = await prepareUpdate({
        runId: next.runId,
        runningRoot: target.checkout,
        runningVersion: "2026.11.6",
        channel: "dev",
        node,
        env,
      });
      expect(await fs.readFile(receipt)).toEqual(before);
      if (evidence === "verified empty") {
        expect(publish).toHaveBeenCalledOnce();
        expect(outcome).toMatchObject({ status: "pending" });
        expect(await readTrial()).toMatchObject({ runId: next.runId, phase: "pending" });
      } else {
        expect(publish).not.toHaveBeenCalled();
        expect(outcome).toMatchObject({ status: "failed", reason: "update-failed" });
        expect(await readTrial()).toMatchObject({ runId: old.runId, phase: "rolled-back" });
      }
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
  90_000,
);
