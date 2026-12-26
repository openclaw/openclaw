import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { toolingMtsEntrypoints } from "../../test/scripts/tooling-mts-runtime.test-support.mts";
import { resolveExecutablePath } from "../infra/executable-path.js";
import * as openclawRoot from "../infra/openclaw-root.js";
import {
  resolveRuntimeWorkerUrl,
  runtimeNeedsTypeScriptLoader,
} from "../infra/runtime-worker-url.js";
import { closeDefaultRetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import type { OpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";
import type { CheckReleaseResult } from "./check-release.js";
import { prepareGit } from "./prepare-git.js";
import { resolveTarget } from "./target.js";

const exec = promisify(execFile);
const nodeExecPath = requireNodeTool("node");
export let root: string;
export let bin: string;
export let node: string;
let retainRoot = false;
const originalPath = process.env.PATH;

export function retainPreparationFixture() {
  retainRoot = true;
}

export async function executable(name: string, source: string, runtime = process.execPath) {
  const file = path.join(bin, name);
  await fs.writeFile(file, `#!${runtime}\n${source}\n`, { mode: 0o755 });
  return file;
}

export async function useIsolatedGitPath() {
  const cwd = process.cwd();
  const gitPath = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((entry) => (path.isAbsolute(entry) ? entry : `${cwd}${path.sep}${entry}`))
    .filter((entry) => entry !== bin)
    .join(path.delimiter);
  const git = resolveExecutablePath("git", {
    cwd,
    env: { ...process.env, PATH: gitPath },
    useCache: false,
  });
  expect(git).toBeDefined();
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
}

beforeEach(async () => {
  retainRoot = false;
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-prepare-"));
  bin = path.join(root, "bin");
  await fs.mkdir(bin);
  node = path.join(bin, "node");
  await fs.symlink(process.execPath, node);
  vi.stubEnv("PATH", `${bin}${path.delimiter}${originalPath}`);
  const access = fs.access.bind(fs);
  vi.spyOn(fs, "access").mockImplementation(async (file, mode) => {
    if (file === "/.dockerenv") {
      throw Object.assign(new Error("No container marker in this fixture"), { code: "ENOENT" });
    }
    return access(file, mode);
  });
  for (const key of ["container", "DOCKER_CONTAINER", "OPENCLAW_CONTAINER", "OPENCLAW_NIX_MODE"]) {
    vi.stubEnv(key, "");
  }
  const tmp = path.join(root, "tmp");
  await fs.mkdir(tmp);
  for (const key of ["TMPDIR", "TMP", "TEMP"]) {
    vi.stubEnv(key, tmp);
  }
  vi.stubEnv("OPENCLAW_HOME", root);
  vi.spyOn(openclawRoot, "resolveOpenClawPackageRootsSync").mockReturnValue([]);
});
afterEach(async () => {
  await closeDefaultRetainedNativeWorkerSource();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (!retainRoot) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

export async function repository(
  failBuild: boolean | string = false,
  engine = ">=1",
  releaseAware: boolean | CheckReleaseResult = false,
  schemaVersions?: OpenClawSchemaVersions,
  pluginCommand = "console.log(JSON.stringify({status:'ok',changed:false,warnings:[],sync:{changed:false,switchedToBundled:[],switchedToNpm:[],warnings:[],errors:[]},npm:{outcomes:[]}}));",
  version = "2026.11.21",
) {
  const source = path.join(root, "source");
  const bare = path.join(root, "remote.git");
  const checkout = path.join(root, "checkout");
  await fs.mkdir(source);
  const git = (...args: string[]) => exec("git", ["-C", source, ...args]);
  await git("init", "-b", "main");
  await git("config", "user.email", "prepare@example.invalid");
  await git("config", "user.name", "Prepare Fixture");
  await fs.writeFile(
    path.join(source, "package.json"),
    JSON.stringify({
      name: "openclaw",
      version,
      engines: { node: engine },
      scripts: { build: "node build.cjs", "ui:build": "node ui.cjs" },
      ...(schemaVersions ? { openclaw: { schemaVersions } } : {}),
    }),
  );
  await fs.writeFile(path.join(source, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await fs.writeFile(path.join(source, "pnpm-workspace.yaml"), "packages: [.]\n");
  if (releaseAware) {
    await fs.mkdir(path.join(source, "src", "update"), { recursive: true });
    await fs.writeFile(path.join(source, "src", "update", "check-release.ts"), "");
  }
  const check = typeof releaseAware === "object" ? releaseAware : { ok: true, surfaces: [] };
  await fs.writeFile(
    path.join(source, "openclaw.mjs"),
    `import { spawnSync } from 'node:child_process';
    import fs from 'node:fs';
    if (process.argv.includes('check-release')) {
      ${releaseAware ? `console.log(JSON.stringify(${JSON.stringify(check)})); process.exitCode = ${check.ok ? 0 : 1};` : "throw new Error('unsupported command');"}
    } else { ${pluginCommand} }`,
  );
  await fs.writeFile(
    path.join(source, "build.cjs"),
    typeof failBuild === "string"
      ? failBuild
      : failBuild
        ? "process.stderr.write(' \\x1b[41m ERROR \\x1b[0m Error: Build failed with 1 error:\\n\\n[PARSE_ERROR] Unexpected token in src/broken.ts:1:30\\n    at build (file:///fixture/rolldown.mjs:50:18)\\n' + '\\x1b[33mwarning: build notice\\x1b[0m\\n'.repeat(100) + '\\x1b[31m[PARSE_ERROR] fixture build failed\\x1b[0m\\n'); process.exit(42);"
        : "const fs=require('node:fs'); fs.mkdirSync('dist'); fs.writeFileSync('dist/build-info.json', JSON.stringify({buildId:'fixture-build'})); require('./ui.cjs');",
  );
  await fs.writeFile(
    path.join(source, "ui.cjs"),
    "const fs=require('node:fs'); fs.appendFileSync('ui-builds.txt', 'ui\\n'); fs.writeFileSync('dist/ui-built', 'ready');",
  );
  await git("add", ".");
  await git("commit", "-m", "fixture");
  await exec("git", ["clone", "--bare", source, bare]);
  await exec("git", ["clone", bare, checkout]);
  const sha = (await exec("git", ["-C", source, "rev-parse", "HEAD"])).stdout.trim();
  await executable(
    "pnpm",
    `
const fs = require('node:fs');
const cp = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('10.0.0'); process.exit(0); }
if (args[0] === 'config' && args[1] === 'get') { console.log('undefined'); process.exit(0); }
fs.appendFileSync('steps.txt', args.join(' ') + '\\n');
if (args[0] === 'install') {
  if (args.join(' ') !== 'install --frozen-lockfile') process.exit(9);
  process.exit(0);
}
const pkg = JSON.parse(fs.readFileSync('package.json'));
const result = cp.spawnSync(pkg.scripts[args[0]], {shell:true, stdio:'inherit'});
process.exit(result.status ?? 1);
`,
  );
  return { checkout, runningRoot: checkout, sha, source };
}

export function registerGitBuildContextTests() {
  it.each([
    {
      inheritedUpdateContext: undefined,
      inheritedRestartCommand: undefined,
      retainedArtifacts: true,
    },
    {
      inheritedUpdateContext: "0",
      inheritedRestartCommand: "custom-restart",
      retainedArtifacts: false,
    },
  ])(
    "builds the pinned revision over update context $inheritedUpdateContext with retained artifacts $retainedArtifacts",
    async ({ inheritedUpdateContext, inheritedRestartCommand, retainedArtifacts }) => {
      vi.stubEnv("CI", "1");
      vi.stubEnv("GITHUB_ACTIONS", undefined);
      vi.stubEnv("GITHUB_STEP_SUMMARY", undefined);
      vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", inheritedUpdateContext);
      vi.stubEnv("sourceRuntimePrepared", undefined);
      vi.stubEnv("OPENCLAW_UPDATE_RESTART_CMD", inheritedRestartCommand);
      vi.stubEnv("OPENCLAW_RUN_NODE_SKIP_DTS_BUILD", undefined);
      const target = await repository();
      const foreign = path.join(root, "foreign-checkout");
      const ownership = path.join(foreign, ".artifacts", "dist-artifacts.lock");
      const owner = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
      await fs.mkdir(path.join(foreign, ".git"), { recursive: true });
      await fs.mkdir(path.join(foreign, "scripts"));
      await fs.writeFile(
        path.join(foreign, "scripts", "stage-bundled-plugin-runtime.mts"),
        "throw new Error('foreign runtime stager imported');\n",
      );
      if (retainedArtifacts) {
        await fs.mkdir(ownership, { recursive: true });
        await fs.writeFile(path.join(ownership, "owner.json"), owner);
      }
      const cacheRoot = path.join(foreign, ".artifacts", "build-all-cache");
      vi.stubEnv("BUILD_ALL_CACHE_ROOT", cacheRoot);
      const artifactPreflight = resolveRuntimeWorkerUrl(
        toolingMtsEntrypoints.sourceUpdateArtifactPreflight,
      ).href;
      const sourceUpdateBuildUrl = resolveRuntimeWorkerUrl(toolingMtsEntrypoints.sourceUpdateBuild);
      const sourceUpdateBuild = sourceUpdateBuildUrl.href;
      const sourceUpdateBuildArgs = runtimeNeedsTypeScriptLoader(
        sourceUpdateBuildUrl.pathname,
        nodeExecPath,
      )
        ? ["--import", path.resolve("scripts/tsx.mjs")]
        : [];
      const serviceProbes = path.join(root, "service-probes.txt");
      const servicePlan = new URL(
        "../../src/cli/update-cli/update-command-service-plan.js",
        sourceUpdateBuild,
      ).href;
      const cleanupError = new URL("../../src/process/exec-result.js", sourceUpdateBuild).href;
      const serviceReader = `
import fs from 'node:fs';
import { CommandProcessCleanupError } from ${JSON.stringify(cleanupError)};
export class GatewayServiceUpdateOwnershipError extends Error {}
export const observedSystemdManagerUid = () => undefined;
export const assertGatewayServiceAdmissionUnchanged = () => {};
export async function readManagedGatewayServiceForUpdate() {
  fs.appendFileSync(${JSON.stringify(serviceProbes)}, 'probe\\n');
  throw new CommandProcessCleanupError();
}
`;
      const commandContext = path.join(root, "update-command-context.jsonl");
      const pnpmSource = (await fs.readFile(path.join(bin, "pnpm"), "utf8")).replace(
        /^#![^\n]*\n/u,
        "",
      );
      await executable(
        "pnpm",
        `
(async () => {
const preloadArgs = ${JSON.stringify(sourceUpdateBuildArgs)};
if (!preloadArgs.every((arg) => process.execArgv.includes(arg))) {
  const result = require('node:child_process').spawnSync(process.execPath,
    [...preloadArgs, ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
require('node:fs').appendFileSync(${JSON.stringify(commandContext)}, JSON.stringify({
  command: process.argv[2], updateContext: process.env.OPENCLAW_UPDATE_IN_PROGRESS,
  sourceRuntimePrepared: process.env.sourceRuntimePrepared, restartCommand: process.env.OPENCLAW_UPDATE_RESTART_CMD,
  cacheRoot: process.env.BUILD_ALL_CACHE_ROOT, skipDeclarations: process.env.OPENCLAW_RUN_NODE_SKIP_DTS_BUILD
}) + '\\n');
if (process.argv[2] === 'build') {
  require('node:module').registerHooks({ resolve(specifier, context, next) {
    const resolved = specifier.startsWith('.') && context.parentURL ? new URL(specifier, context.parentURL).href : specifier;
    return resolved === ${JSON.stringify(servicePlan)}
      ? { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(serviceReader)}), shortCircuit: true }
      : next(specifier, context);
  }});
  const { runLegacySourceUpdateBuild } = await import(${JSON.stringify(sourceUpdateBuild)});
  const legacyExit = await runLegacySourceUpdateBuild('full', async () => {
    throw new Error('detached build entered the legacy lifecycle');
  });
  require('node:assert/strict').equal(legacyExit, undefined);
  const { preflightInstalledSourceArtifacts } = await import(${JSON.stringify(artifactPreflight)});
  await preflightInstalledSourceArtifacts(process.env);
  const { reportLimitViolations } = await import(${JSON.stringify(new URL("../../scripts/lib/check-limits.mts", import.meta.url).href)});
  if (reportLimitViolations([{
    file: 'fixture.ts', title: 'Declaration budget',
    message: 'fixture declaration graph exceeds the maintainer size limit'
  }])) process.exit(42);
}
${pnpmSource}
})().catch((error) => { console.error(error); process.exitCode = 1; });
`,
        nodeExecPath,
      );
      const staging = path.join(root, "staging");
      const result = await prepareGit({ ...target, staging, node, timeoutMs: 30_000 });
      expect(result, result.ok ? undefined : result.stderrTail).toMatchObject({
        ok: true,
        version: "2026.11.21",
      });
      expect(await fs.readFile(path.join(staging, "openclaw", "dist", "ui-built"), "utf8")).toBe(
        "ready",
      );
      expect(await fs.readFile(path.join(staging, "openclaw", "ui-builds.txt"), "utf8")).toBe(
        "ui\n",
      );
      expect(await fs.readFile(path.join(staging, "openclaw", "steps.txt"), "utf8")).toBe(
        "install --frozen-lockfile\nbuild\n",
      );
      expect((await exec("git", ["-C", target.checkout, "status", "--porcelain"])).stdout).toBe("");
      expect(
        await resolveTarget({ kind: "git", channel: "dev", checkout: target.checkout }),
      ).toMatchObject({
        kind: "git",
        sha: target.sha,
        version: "2026.11.21",
      });
      const commandContexts: unknown[] = (await fs.readFile(commandContext, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(commandContexts).toEqual(
        expect.arrayContaining(
          ["--version", "install", "build"].map((command) => ({
            command,
            updateContext: "1",
            sourceRuntimePrepared: "false",
            restartCommand: "",
            cacheRoot,
            skipDeclarations: "1",
          })),
        ),
      );
      expect(process.env.OPENCLAW_UPDATE_IN_PROGRESS).toBe(inheritedUpdateContext);
      expect(process.env.sourceRuntimePrepared).toBeUndefined();
      expect(process.env.OPENCLAW_UPDATE_RESTART_CMD).toBe(inheritedRestartCommand);
      await expect(fs.access(serviceProbes)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        exec(nodeExecPath, [...sourceUpdateBuildArgs, path.join(bin, "pnpm"), "build"], {
          cwd: target.checkout,
          env: {
            ...process.env,
            OPENCLAW_UPDATE_IN_PROGRESS: "1",
            OPENCLAW_UPDATE_RESTART_CMD: undefined,
          },
        }),
      ).rejects.toThrow("Native source-update cleanup is unverified");
      expect(await fs.readFile(serviceProbes, "utf8")).toBe("probe\n");
      expect(process.env.BUILD_ALL_CACHE_ROOT).toBe(cacheRoot);
      if (retainedArtifacts) {
        expect(await fs.readFile(path.join(ownership, "owner.json"), "utf8")).toBe(owner);
      } else {
        await expect(fs.access(ownership)).rejects.toMatchObject({ code: "ENOENT" });
      }
      await expect(
        exec(
          node,
          [
            "--eval",
            `import(${JSON.stringify(artifactPreflight)}).then(({ preflightInstalledSourceArtifacts }) => preflightInstalledSourceArtifacts(process.env))`,
          ],
          {
            cwd: target.checkout,
            env: { ...process.env, OPENCLAW_UPDATE_IN_PROGRESS: "1" },
          },
        ),
      ).rejects.toThrow(retainedArtifacts ? "retained by PID" : "foreign runtime stager imported");
    },
  );
}
