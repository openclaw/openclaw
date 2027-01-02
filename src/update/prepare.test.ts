import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { stopChildProcess } from "../../test/helpers/stop-child-process.js";
import { waitForSignalExitBarriers } from "../cli/signal-exit-barrier.js";
import * as terminal from "../cli/terminal-interactivity.js";
import * as serviceAccount from "../cli/update-cli/update-command-admit-service-account.js";
import * as prompts from "../commands/configure.shared.js";
import * as nodeService from "../daemon/node-service.js";
import * as runtimePaths from "../daemon/runtime-paths.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import { readGatewayLockProcessStartTime } from "../infra/gateway-lock-process.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { traceStarts } from "../infra/git-worker-lifecycle.test-support.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import {
  getUpdateRunAsync,
  getUpdateRunStatusAsync,
  listUpdateRunsAsync,
} from "../infra/update-run-reader.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import { readPreferredGitChannelTarget } from "../infra/update-runner-git-target.js";
import { pluginProcessRuntimeEntrypoints } from "../plugins/process-runtime.test-support.js";
import * as processExec from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { databaseFixture } from "../state/database-preflight-fixtures.test-support.js";
import { stateNativeProcessEntrypoints } from "../state/native-process-runtime.test-support.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
  parsePackageOpenClawSchemaVersions,
  WITHDRAWN_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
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
  useIsolatedGitPath,
} from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { readTrial, readUpdateLock, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as targets from "./target.js";
import { resolveTarget } from "./target.js";

const exec = promisify(execFile);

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
        expect(
          await prepareUpdate({
            runId: retry.runId,
            runningRoot: target.checkout,
            runningVersion: "2026.11.6",
            channel: "dev",
            node,
          }),
        ).toMatchObject({ status: "pending" });
        expect(await readTrial()).toMatchObject({ phase: "pending", runId: retry.runId });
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
