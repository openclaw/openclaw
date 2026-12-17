import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const preloadUrl = (name: string) =>
  new URL(name, new URL("../../scripts/perf/", import.meta.url)).href;

function childWithPreload(name: string, source: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(
    resolveTestNodeExecPath(),
    ["--import", preloadUrl(name), "--input-type=module", "-e", source, "gateway"],
    {
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      env: { ...process.env, ...env },
    },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout?.resume();
  const closed = once(child, "close");
  const deadline = setTimeout(() => child.kill("SIGKILL"), 5_000);
  void closed.finally(() => clearTimeout(deadline));
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await closed;
  });
  return { child, closed, stderr: () => stderr };
}

it.each([
  "owned-directory-load-counts-preload.mjs",
  "plugin-access-authority-census.mjs",
  "provider-rate-limit-stress-probe.mjs",
  "sqlite-reply-census-preload.mjs",
  "team-shape-stress-loader.mjs",
])("lets %s exit naturally with the parent still attached", async (name) => {
  const output = tempDirs.make("diagnostic-preload-ipc-");
  await writeFile(
    path.join(output, "team-shape-summary.json"),
    JSON.stringify({ format: "openclaw-team-shape-v1" }),
  );
  const preload = new URL(preloadUrl(name));
  if (name === "owned-directory-load-counts-preload.mjs") {
    preload.searchParams.set("output", path.join(output, "counts.json"));
  }
  const { closed, stderr } = childWithPreload(preload.href, "process.send({ ready: true });", {
    OPENCLAW_STATE_DIR: output,
    OPENCLAW_PLUGIN_BOOT_OUTPUT: output,
    OPENCLAW_DELETE_PHASE_OUTPUT: output,
    OPENCLAW_BENCH_OPERATOR_MODEL_POLICY_COUNTS: "1",
  });
  expect(await closed, stderr()).toEqual([0, null]);
});
