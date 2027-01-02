import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, vi } from "vitest";
import { NativeRun } from "../../scripts/lib/macos-mlx-native/run.mts";
import { createNodeEvalArgs, resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temps = useAutoCleanupTempDirTracker(afterEach);
const runs: NativeRun[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const run of runs.splice(0)) {
    for (const child of run.children) {
      if (!child.joined()) {
        await child.retire(performance.now() + 4000);
      }
    }
  }
});

export function nativeRun() {
  const root = fs.realpathSync(temps.make("mlx-run-"));
  const scratch = path.join(root, "scratch");
  const proof = path.join(root, "evidence");
  fs.mkdirSync(scratch);
  fs.mkdirSync(proof);
  const workEnd = performance.now() + 8000;
  const run = new NativeRun(
    root,
    scratch,
    proof,
    { workEnd, cleanupEnd: workEnd + 1500 },
    new AbortController().signal,
  );
  run.env.HOME = path.join(root, "home");
  runs.push(run);
  return run;
}

export function nodeCommand(source: string) {
  return [resolveTestNodeExecPath(), ...createNodeEvalArgs(source)];
}
