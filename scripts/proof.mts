import { globSync } from "node:fs";
import { join } from "node:path";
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
  const missing = new Set(["chat/reconnect-continuity", scenario]);
  for (const pnpmArgs of [
    ["test", handoff, "--maxWorkers=1"],
    ["test:ui:e2e", file, "--reporter=verbose"],
  ]) {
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
        for (const [source, target] of [
          [child.stdout, process.stdout],
          [child.stderr, process.stderr],
        ] as const) {
          if (source) {
            source.pipe(target, { end: false });
            createInterface({ input: source }).on("line", (line) => {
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
  }
  if (missing.size) {
    throw new Error(
      `Missing proof for ${[...missing].join(", ")}. Check test selection and Chromium availability.`,
    );
  }
  if (dir) {
    const [receipt] = globSync("*/proof.json", { cwd: dir });
    if (!receipt || !globSync("*/*.webm", { cwd: dir }).length) {
      throw new Error("Missing chat proof receipt or recording.");
    }
    console.info("Proof:", join(dir, receipt));
  }
  console.info("Verified", scenario, "in checkout at", resolveGitHead() ?? "unknown revision");
  return 0;
}

process.exitCode = await main();
