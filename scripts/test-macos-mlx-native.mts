import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { runWithFailedTrailer } from "./lib/failed-trailer.mts";
import { requireHostedCI } from "./lib/macos-mlx-native/platform.mts";
import { detail, NativeRun } from "./lib/macos-mlx-native/run.mts";
import { Scenario } from "./lib/macos-mlx-native/scenario.mts";
import { NativeCiBudget } from "./lib/native-ci-budget.mts";

export function proofDirectory(directory: string, temp: string) {
  const root = fs.realpathSync(temp);
  const info = fs.lstatSync(directory);
  const proof = fs.realpathSync(directory);
  assert(
    info.isDirectory() && proof.startsWith(root + path.sep),
    "proof directory is not owned runner scratch",
  );
  return proof;
}

export async function main(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      "proof-dir": { type: "string" },
      started: { type: "string" },
      extended: { type: "boolean", default: false },
      "foundation-admission-only": { type: "boolean", default: false },
    },
  });
  const {
    extended,
    started,
    "proof-dir": directory,
    "foundation-admission-only": diagnostic,
  } = values;
  assert(started && directory, "--proof-dir and --started are required");
  assert(!diagnostic || extended, "Foundation admission-only requires extended admission");
  const env = process.env;
  assert(
    process.platform === "darwin" &&
      env.GITHUB_ACTIONS === "true" &&
      env.GITHUB_REPOSITORY === "openclaw/openclaw",
    "native MLX proof requires disposable canonical macOS CI",
  );
  if (extended) {
    requireHostedCI();
  }
  assert(env.RUNNER_TEMP, "missing runner scratch");
  const temp = fs.realpathSync(env.RUNNER_TEMP);
  const proof = proofDirectory(directory, temp);
  const budget = new NativeCiBudget(started);
  const controller = new AbortController();
  const checkout = fs.realpathSync(process.cwd());
  const scratch = fs.mkdtempSync(path.join(temp, "openclaw-mlx-native-"));
  let run: NativeRun;
  try {
    run = new NativeRun(checkout, scratch, proof, budget, controller.signal);
  } catch (error) {
    fs.rmSync(scratch, { recursive: true });
    throw error;
  }
  const stop = () => controller.abort(new Error("native proof interrupted"));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    try {
      await new Scenario(run).execute(extended, diagnostic);
      controller.signal.throwIfAborted();
    } catch (error) {
      run.result.failure = { phase: run.phase, detail: detail(error) };
      run.result.complete = false;
      throw error;
    } finally {
      await run.close();
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  // Spawn errors carry the full sandbox arguments, including private platform destinations.
  await runWithFailedTrailer(
    "mlx-native",
    () => main(process.argv.slice(2)),
    (value) => console.error(typeof value === "string" ? value : detail(value)),
  );
}
