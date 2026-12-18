import { spawnSync } from "node:child_process";
import { globSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { isSecretEgressProxyEnv } from "../src/secrets/egress-proxy/environment.ts";
import { createControlUiE2eArtifactDir } from "../ui/src/test-helpers/control-ui-e2e-artifacts.ts";
import { resolveFsSafePackageManifest } from "./lib/fs-safe-windows-helper-asset.mts";
import { prepareWorkerDarwinNativeAssets } from "./lib/fs-safe-worker-native-assets.mts";
import { resolveGitHead } from "./lib/local-build-metadata.mts";
import { runManagedCommand } from "./lib/managed-child-process.mts";
import { createPnpmRunnerSpawnSpec } from "./pnpm-runner.mts";

const scenario = "chat/stop-reconnect";
const file = "ui/src/e2e/chat-reconnect-continuity.real-gateway.e2e.test.ts";
const handoff = "ui/src/pages/chat/chat-send-settings.test.ts";
const usage = `Usage: pnpm proof ${scenario}\n  Automatic first-turn handoff: ${handoff}\n  Stream recovery and offline Stop → reconnect → Retry one → Resume the rest → reload: ${file}`;

function checkout(artifactDir?: string) {
  const head = resolveGitHead();
  const args = ["status", "--porcelain", "--untracked-files=normal"];
  if (artifactDir) {
    const output = relative(process.cwd(), artifactDir);
    if (output && !isAbsolute(output) && output.split(sep)[0] !== "..") {
      args.push("--", ".", ":(exclude,literal)" + output.split(sep).join("/"));
    }
  }
  const status = spawnSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (!head || status.status !== 0) {
    throw new Error("Cannot verify the Git checkout for chat proof.");
  }
  if (status.stdout) {
    throw new Error(
      "Chat proof requires a clean checkout. Commit local changes before running it.",
    );
  }
  return head;
}

async function main() {
  const [name, ...extra] = process.argv.slice(2);
  if (name !== scenario || extra.length) {
    console.info(usage);
    return !extra.length && (name === "--help" || name === "-h") ? 0 : 2;
  }
  const env = { ...process.env };
  if (
    env.OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY === "1" ||
    env.OPENCLAW_E2E_SKIP_BUILD === "1" ||
    env.OPENCLAW_E2E_USE_PREBUILT_DIST === "1"
  ) {
    console.error(
      "Chat proof requires a current build and real Gateway tests. Remove skip or prebuilt overrides.",
    );
    return 2;
  }
  const source = checkout();
  console.info("Testing", scenario, "on", source);
  const isolated = process.platform === "linux" && isSecretEgressProxyEnv(env, "HTTP_PROXY");
  const dir = isolated ? undefined : createControlUiE2eArtifactDir("stop-reconnect");
  if (dir) {
    env.OPENCLAW_UI_E2E_ARTIFACT_DIR = dir;
    env.OPENCLAW_CAPTURE_UI_PROOF = "1";
  } else {
    console.info(
      "Isolated run: preparing pinned build assets. Run on a keyless host to retain video, screenshots and JSON.",
    );
    await prepareWorkerDarwinNativeAssets(process.cwd(), resolveFsSafePackageManifest());
  }
  for (const { pnpmArgs, receipts } of [
    {
      pnpmArgs: isolated
        ? [
            "exec",
            "node",
            "scripts/run-vitest.mjs",
            "--isolated-image",
            (await import("./lib/vitest-isolated.mts")).isolatedControlUiImage,
            "--isolated-runtime=" +
              (await import("./lib/test-runtime.mts")).resolveTestRuntime(env),
            "run",
            "--config",
            "test/vitest/vitest.ui.config.ts",
            "--configLoader",
            "runner",
            handoff,
            "--maxWorkers=1",
            "--reporter=verbose",
          ]
        : ["test", handoff, "--maxWorkers=1", "--reporter=verbose"],
      receipts: ["handoff/unchanged", "handoff/stopped", "handoff/replaced"],
    },
    {
      pnpmArgs: ["test:ui:e2e", file, "--reporter=verbose"],
      receipts: ["chat/reconnect-continuity", scenario],
    },
  ]) {
    const missing = new Set(receipts);
    const spec = createPnpmRunnerSpawnSpec({
      pnpmArgs,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const code = await runManagedCommand({
      bin: spec.command,
      args: spec.args,
      ...spec.options,
      onReady(child) {
        for (const [stream, target] of [
          [child.stdout, process.stdout],
          [child.stderr, process.stderr],
        ] as const) {
          if (stream) {
            stream.pipe(target, { end: false });
            createInterface({ input: stream }).on("line", (line) => {
              for (const id of missing) {
                if (line.includes(`[proof:${id}]`)) {
                  missing.delete(id);
                }
              }
            });
          }
        }
      },
    });
    if (code !== 0) {
      return code;
    }
    if (missing.size) {
      throw new Error(
        `Missing proof for ${[...missing].join(", ")}. Check test selection and Chromium availability.`,
      );
    }
    if (checkout(dir) !== source) {
      throw new Error("Checkout revision or working-tree status changed during chat proof.");
    }
  }
  if (dir) {
    const [receipt] = globSync("*/proof.json", { cwd: dir });
    const [recording] = globSync("*/*.webm", { cwd: dir });
    if (!receipt || !recording) {
      throw new Error("Missing chat proof receipt or recording.");
    }
    const manifest = join(dir, "manifest.json");
    writeFileSync(
      manifest,
      JSON.stringify({ scenario, source, receipt, recording }, null, 2) + "\n",
      { flag: "wx" },
    );
    console.info("Proof:", manifest);
  }
  console.info("Verified", scenario, "on", source);
  return 0;
}

process.exitCode = await main();
