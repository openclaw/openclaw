import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  runtimeProcessDeployManifest,
  runtimeProcessHelperManifest,
} from "../../src/infra/runtime-process-manifest.ts";
import {
  WORKER_BUNDLE_CHUNK_PATH_PATTERN,
  WORKER_BUNDLE_DARWIN_NATIVE_ARTIFACTS,
  WORKER_BUNDLE_WINDOWS_SECURITY_HELPER_PATH,
} from "../../src/shared/worker-bundle-hash.ts";
import { createControlUiBuildInputs } from "../lib/control-ui-build-inputs.mts";
import { copyWorkerNativeArchiveCache } from "../lib/fs-safe-worker-native-assets.mts";
import { hasUnjoinedWork, runManagedCommand } from "../lib/managed-child-process.mts";
import { assertRealOutputRoot } from "../lib/output-root-guard.mjs";

const { values } = parseArgs({ options: { pairs: { type: "string", default: "5" } } });
const pairs = Number(values.pairs);
assert(Number.isSafeInteger(pairs) && pairs >= 5 && pairs <= 20);
const root = fileURLToPath(new URL("../../", import.meta.url));
const revision = () =>
  execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const head = revision();
const clean = () =>
  assert.equal(
    execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    "",
    "Tracked source changed during measurement",
  );
clean();
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ui-preparation-measure-"));
const sourceRoot = path.join(temporary, "source");
const uiRoot = path.join(sourceRoot, "ui");
const uiDist = path.join(temporary, "ui-output");
const installEnv = {
  ...process.env,
  OPENCLAW_DEV_SOURCE_ROOT: sourceRoot,
  BUILD_ALL_CACHE_ROOT: path.join(temporary, "build-cache"),
  COREPACK_ENABLE_NETWORK: "0",
  npm_config_manage_package_manager_versions: "false",
  pnpm_config_manage_package_manager_versions: "false",
  npm_config_offline: "true",
  pnpm_config_pm_on_fail: "error",
  PNPM_CONFIG_MODULES_DIR: "node_modules",
  PNPM_CONFIG_VIRTUAL_STORE_DIR: path.join(sourceRoot, "node_modules/.pnpm"),
};
let joined = true;
const samples = [];
let consumedInputs;
let expectedInputs;
let expectedOutput;

function outputIdentity(directory) {
  const digest = createHash("sha256");
  const files = new Map();
  function visit(current) {
    for (const entry of fs
      .readdirSync(current, { withFileTypes: true })
      .toSorted((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(file);
      } else {
        assert(entry.isFile(), `Unexpected UI output: ${file}`);
        // Vite source-map names vary between identical builds; compare non-map output.
        if (entry.name.endsWith(".map")) {
          continue;
        }
        const name = path.relative(directory, file);
        const bytes = fs.readFileSync(file);
        files.set(name, hash(bytes));
        digest.update(name).update("\0").update(bytes);
      }
    }
  }
  visit(directory);
  return { digest: digest.digest("hex"), files };
}

async function run(command, args, options) {
  const output = { stdout: "", stderr: "" };
  const status = await runManagedCommand({
    bin: command,
    args,
    cwd: sourceRoot,
    stdio: ["ignore", "pipe", "pipe"],
    timeoutMs: 300_000,
    requireProcessTreeExit: true,
    ...options,
    onReady(child) {
      for (const stream of ["stdout", "stderr"]) {
        child[stream].setEncoding("utf8").on("data", (chunk) => {
          output[stream] = (output[stream] + chunk).slice(-8 * 1024 * 1024);
        });
      }
    },
  });
  assert.equal(status, 0, `${output.stdout}\n${output.stderr}`);
  return output;
}

try {
  fs.mkdirSync(sourceRoot);
  const archive = path.join(temporary, "source.tar");
  await run("git", ["archive", "--format=tar", "--output", archive, head], { cwd: root });
  await run("tar", ["-xf", archive, "-C", sourceRoot]);
  const expectedPnpm = JSON.parse(
    fs.readFileSync(path.join(sourceRoot, "package.json"), "utf8"),
  ).packageManager.match(/^pnpm@([^+]+)/u)?.[1];
  const installedPnpm = await run("pnpm", ["--version"], { env: installEnv });
  assert.equal(installedPnpm.stdout.trim(), expectedPnpm, "Pinned pnpm must be available offline");
  await run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--offline"], {
    env: installEnv,
  });
  await copyWorkerNativeArchiveCache(
    root,
    sourceRoot,
    path.join(sourceRoot, "node_modules/@openclaw/fs-safe/package.json"),
  );
  const require = createRequire(path.join(uiRoot, "package.json"));
  const vite = path.join(path.dirname(require.resolve("vite/package.json")), "bin/vite.js");
  console.log(
    JSON.stringify({
      event: "workload",
      head,
      node: process.version,
      platform: process.platform,
      lockfile: hash(fs.readFileSync(path.join(root, "pnpm-lock.yaml"))),
      profile: "sourcePerformance",
      cache: "warm",
      pairs,
      cpus: os.availableParallelism(),
      memory: os.totalmem(),
      load: os.loadavg(),
    }),
  );
  for (let pair = -1; pair < pairs; pair++) {
    for (const [arm, workerBundle] of [
      ["baseline", "1"],
      ["candidate", "0"],
    ]) {
      const env = {
        ...installEnv,
        GIT_BRANCH: "ci/control-ui-performance",
        GIT_COMMIT: "0123456789abcdef0123456789abcdef01234567",
        OPENCLAW_BUILD_TIMESTAMP: "2026-09-01T00:00:00.000Z",
        OPENCLAW_CONTROL_UI_BUILD_ID: "control-ui-performance-comparison",
        OPENCLAW_CONTROL_UI_RELEASE_BUILD: "1",
        OPENCLAW_CONTROL_UI_REQUIRE_PLUGIN_DISTRIBUTIONS: "1",
        OPENCLAW_BUILD_WORKER_DEPLOY_BUNDLE: workerBundle,
        OPENCLAW_DEV_SOURCE_ROOT: sourceRoot,
        GIT_DIR: path.join(temporary, "git-disabled"),
        NODE_COMPILE_CACHE: path.join(temporary, arm),
      };
      delete env.NODE_DISABLE_COMPILE_CACHE;
      const loadBefore = os.loadavg();
      const started = performance.now();
      await run(
        process.execPath,
        ["--import", "./scripts/tsx.mjs", "scripts/build-all.mts", "sourcePerformance"],
        { env },
      );
      const seconds = (performance.now() - started) / 1000;
      const workerRoot = path.join(sourceRoot, "dist/worker");
      const deployedEntries = Object.keys(runtimeProcessDeployManifest).filter((name) =>
        fs.existsSync(path.join(workerRoot, `${name}.mjs`)),
      ).length;
      assert.equal(
        deployedEntries,
        arm === "baseline" ? Object.keys(runtimeProcessDeployManifest).length : 0,
      );
      for (const name of Object.keys(runtimeProcessHelperManifest)) {
        assert(
          fs.existsSync(path.join(workerRoot, `${name}.mjs`)),
          `Missing runtime helper: ${name}`,
        );
      }
      assert(fs.existsSync(path.join(workerRoot, WORKER_BUNDLE_WINDOWS_SECURITY_HELPER_PATH)));
      const deployedChunks = fs
        .readdirSync(workerRoot)
        .filter((name) => WORKER_BUNDLE_CHUNK_PATH_PATTERN.test(name)).length;
      const deployedNativeAssets = Object.values(WORKER_BUNDLE_DARWIN_NATIVE_ARTIFACTS).filter(
        (name) => fs.existsSync(path.join(workerRoot, name)),
      ).length;
      assert.equal(
        deployedNativeAssets,
        arm === "baseline" ? Object.keys(WORKER_BUNDLE_DARWIN_NATIVE_ARTIFACTS).length : 0,
      );
      if (arm === "candidate") {
        assert.equal(deployedChunks, 0, "Stale deployment chunks survived warm cleanup");
      }
      if (pair === -1) {
        assertRealOutputRoot(path.join(sourceRoot, "dist"));
        assertRealOutputRoot(uiDist);
        await run(
          process.execPath,
          [
            vite,
            "build",
            "--config",
            path.join(uiRoot, "vite.config.ts"),
            "--outDir",
            uiDist,
            "--emptyOutDir",
          ],
          {
            cwd: uiRoot,
            env,
          },
        );
        const inputs = JSON.parse(fs.readFileSync(path.join(uiDist, ".build-inputs.json"), "utf8"));
        const output = outputIdentity(uiDist);
        if (arm === "baseline") {
          consumedInputs = inputs;
          expectedOutput = output;
        } else {
          assert.deepEqual(
            inputs,
            consumedInputs,
            "Vite consumed different inputs without deployment workers",
          );
          assert.equal(
            output.digest,
            expectedOutput.digest,
            `Non-source-map UI output changed without deployment workers: ${[
              ...new Set([...output.files.keys(), ...expectedOutput.files.keys()]),
            ]
              .filter((name) => output.files.get(name) !== expectedOutput.files.get(name))
              .slice(0, 20)
              .join(", ")}`,
          );
        }
      }
      const inputState = await createControlUiBuildInputs(sourceRoot, env, ["build"]);
      const inputSignature = inputState.inputSignature(consumedInputs);
      expectedInputs ??= inputSignature;
      assert.equal(inputSignature, expectedInputs, "UI build inputs changed between preparations");
      const record = {
        event: "sample",
        arm,
        pair,
        seconds,
        deployedEntries,
        deployedChunks,
        deployedNativeAssets,
        inputSignature,
        loadBefore,
        loadAfter: os.loadavg(),
      };
      console.log(JSON.stringify(record));
      if (pair >= 0) {
        samples.push(record);
      }
    }
  }
  assert.equal(revision(), head, "Source revision changed during measurement");
  clean();
  for (const arm of ["baseline", "candidate"]) {
    const rows = samples.filter((sample) => sample.arm === arm);
    const summary = (key) => {
      const sorted = rows.map((sample) => sample[key]).toSorted((a, b) => a - b);
      return {
        median:
          (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2,
        p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
        min: sorted[0],
        max: sorted.at(-1),
      };
    };
    console.log(
      JSON.stringify({
        event: "summary",
        arm,
        samples: rows.length,
        seconds: summary("seconds"),
        nonSourceMapUiOutput: expectedOutput.digest,
        inputSignature: expectedInputs,
      }),
    );
  }
} catch (error) {
  joined = !hasUnjoinedWork(error);
  throw error;
} finally {
  if (joined) {
    fs.rmSync(temporary, { recursive: true, force: true });
  } else {
    console.error(`Unjoined build processes; retained their temporary source at ${temporary}`);
  }
}
