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
  WORKER_BUNDLE_WINDOWS_SECURITY_HELPER_PATH,
} from "../../src/shared/worker-bundle-hash.ts";
import { createControlUiBuildInputs } from "../lib/control-ui-build-inputs.mts";
import { runManagedCommand } from "../lib/managed-child-process.mts";
import { assertRealOutputRoot } from "../lib/output-root-guard.mjs";

const { values } = parseArgs({ options: { pairs: { type: "string", default: "5" } } });
const pairs = Number(values.pairs);
assert(Number.isSafeInteger(pairs) && pairs >= 5 && pairs <= 20);
assert(["linux", "darwin"].includes(process.platform), "Linux or macOS time is required");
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
const uiRoot = path.join(root, "ui");
const uiDist = path.join(root, "dist/control-ui");
assertRealOutputRoot(path.join(root, "dist"));
assertRealOutputRoot(uiDist);
const require = createRequire(path.join(uiRoot, "package.json"));
const vite = path.join(path.dirname(require.resolve("vite/package.json")), "bin/vite.js");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ui-preparation-measure-"));
const samples = [];
let consumedInputs;
let expectedInputs;
let expectedOutput;

function outputIdentity(directory) {
  const digest = createHash("sha256");
  function visit(current) {
    for (const entry of fs
      .readdirSync(current, { withFileTypes: true })
      .toSorted((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(file);
      } else {
        assert(entry.isFile(), `Unexpected UI output: ${file}`);
        digest.update(path.relative(directory, file)).update("\0").update(fs.readFileSync(file));
      }
    }
  }
  visit(directory);
  return digest.digest("hex");
}

async function run(command, args, options) {
  const output = { stdout: "", stderr: "" };
  const status = await runManagedCommand({
    bin: command,
    args,
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    timeoutMs: 300_000,
    timeoutForceKillOnLeaderExit: true,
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
        ...process.env,
        GIT_BRANCH: "ci/control-ui-performance",
        GIT_COMMIT: "0123456789abcdef0123456789abcdef01234567",
        OPENCLAW_BUILD_TIMESTAMP: "2026-09-01T00:00:00.000Z",
        OPENCLAW_CONTROL_UI_BUILD_ID: "control-ui-performance-comparison",
        OPENCLAW_CONTROL_UI_RELEASE_BUILD: "1",
        OPENCLAW_CONTROL_UI_REQUIRE_PLUGIN_DISTRIBUTIONS: "1",
        OPENCLAW_BUILD_WORKER_DEPLOY_BUNDLE: workerBundle,
        OPENCLAW_DEV_SOURCE_ROOT: root,
        GIT_DIR: path.join(temporary, "git-disabled"),
        NODE_COMPILE_CACHE: path.join(temporary, arm),
      };
      delete env.NODE_DISABLE_COMPILE_CACHE;
      const metrics = path.join(temporary, "time.txt");
      const loadBefore = os.loadavg();
      const result = await run(
        "/usr/bin/time",
        [
          ...(process.platform === "darwin" ? ["-l"] : ["-f", "%e %U %S %M", "-o", metrics]),
          process.execPath,
          "--import",
          "./scripts/tsx.mjs",
          "scripts/build-all.mts",
          "sourcePerformance",
        ],
        { env },
      );
      const timing =
        process.platform === "darwin"
          ? result.stderr
              .match(
                /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys\s+(\d+)\s+maximum resident set size/u,
              )
              ?.slice(1)
              .map(Number)
          : fs.readFileSync(metrics, "utf8").trim().split(/\s+/u).map(Number);
      assert(
        timing && timing.length === 4 && timing.every(Number.isFinite),
        "Missing process timing",
      );
      const [seconds, user, system, rss] = timing;
      const workerRoot = path.join(root, "dist/worker");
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
      if (arm === "candidate") {
        assert.equal(deployedChunks, 0, "Stale deployment chunks survived warm cleanup");
      }
      if (pair === -1) {
        assertRealOutputRoot(path.join(root, "dist"));
        assertRealOutputRoot(uiDist);
        await run(
          process.execPath,
          [vite, "build", "--config", path.join(uiRoot, "vite.config.ts")],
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
          assert.equal(output, expectedOutput, "UI output changed without deployment workers");
        }
      }
      const inputState = await createControlUiBuildInputs(root, env, ["build"]);
      const inputSignature = inputState.inputSignature(consumedInputs);
      expectedInputs ??= inputSignature;
      assert.equal(inputSignature, expectedInputs, "UI build inputs changed between preparations");
      const record = {
        event: "sample",
        arm,
        pair,
        seconds,
        cpuSeconds: user + system,
        maxRssMiB: rss / (process.platform === "darwin" ? 1024 * 1024 : 1024),
        deployedEntries,
        deployedChunks,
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
        median: sorted[Math.floor(sorted.length / 2)],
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
        cpuSeconds: summary("cpuSeconds"),
        maxRssMiB: summary("maxRssMiB"),
        uiOutput: expectedOutput,
        inputSignature: expectedInputs,
      }),
    );
  }
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
